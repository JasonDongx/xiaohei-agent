// 定时任务的存储：<数据目录>/schedules.json。读写方式照命令白名单（approval-rules.ts）：
// 内存里的为准，改动先写盘，写成功了才换到内存里，所以写不进去时不会出现「现在有、重启后没了」；
// 启动时读一次文件，之后由 reloadExternal 发现外部改动（手工编辑、同步工具、别的进程写入）再换内存。
// 文件坏了（不是合法 JSON）改名留着，当空的用，不覆盖用户的东西。
// 调度器要的两个状态转换（markStarted、recordResult）也放在这里：它们决定重启后会不会重复跑、会不会悄悄烧额度，要能单测。
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  cleanTasks,
  draftProblem,
  MAX_FAIL_STREAK,
  MAX_SCHEDULED_TASKS,
  nextRunAfter,
  type DisabledReason,
  type ScheduleDraft,
  type ScheduledRunResult,
  type ScheduledTask,
} from '../schedule.ts';

/** 存不下（内容不合格、满了、时间已过）时抛这个，消息可以直接给用户看。写盘失败原样抛。 */
export class ScheduleError extends Error {}

/** 文件的状态标记：修改时间加大小。外部改动靠它发现，自己写完也靠它免得读回自己的东西。 */
type FileStamp = { mtimeMs: number; size: number };

async function stampOf(file: string): Promise<FileStamp | undefined> {
  try {
    const info = await stat(file);
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameTasks(a: readonly ScheduledTask[], b: readonly ScheduledTask[]): boolean {
  if (a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * 外部改动重载时按现在的时钟重算下次时间：文件里的 nextRunAt 可能是几小时前写下的，
 * 照它跑会立刻补跑一次，那不是「改配置」该有的效果。一次性任务的时间已经过了就停用。
 */
function rebase(task: ScheduledTask, now: Date): ScheduledTask {
  if (!task.enabled || task.when.kind === 'manual') return task;
  const nextRunAt = nextRunAfter(task.when, now);
  return nextRunAt ? { ...task, nextRunAt: nextRunAt.toISOString() } : withState(task, { enabled: false, disabledReason: 'once-done', nextRunAt: null });
}

function newId(taken: ReadonlySet<string>): string {
  let id = `sched-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  while (taken.has(id)) id = `sched-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  return id;
}

/** 去掉可选字段后再放回去：停用的任务不留 nextRunAt，启用的不留 disabledReason。 */
function withState(
  task: ScheduledTask,
  patch: { enabled?: boolean; disabledReason?: DisabledReason | null; nextRunAt?: string | null } & Partial<
    Pick<ScheduledTask, 'failStreak' | 'lastRun'>
  >,
): ScheduledTask {
  const { disabledReason: _reason, nextRunAt: _next, ...rest } = task;
  const next: ScheduledTask = { ...rest, ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }) };
  if (patch.failStreak !== undefined) next.failStreak = patch.failStreak;
  if (patch.lastRun !== undefined) next.lastRun = patch.lastRun;
  const reason = patch.disabledReason === undefined ? task.disabledReason : (patch.disabledReason ?? undefined);
  const nextRunAt = patch.nextRunAt === undefined ? task.nextRunAt : (patch.nextRunAt ?? undefined);
  if (!next.enabled) {
    next.disabledReason = reason ?? 'manual';
    return next;
  }
  if (nextRunAt) next.nextRunAt = nextRunAt;
  return next;
}

export class ScheduleStore {
  #tasks: readonly ScheduledTask[];
  #chain: Promise<unknown> = Promise.resolve();
  /** 上一次读到或写到文件时的状态。自己写盘后也会更新，所以读回自己的东西不会当成外部改动。 */
  #stamp: FileStamp | undefined;

  private constructor(
    private readonly file: string,
    tasks: ScheduledTask[],
  ) {
    this.#tasks = tasks;
  }

  /** 读文件。没有文件就是空的；文件坏了改名成 schedules.bad.json 留着，当空的用。 */
  static async open(dataDir: string, now: Date = new Date()): Promise<ScheduleStore> {
    const file = path.join(dataDir, 'schedules.json');
    let tasks: ScheduledTask[] = [];
    let stamp: FileStamp | undefined;
    try {
      const raw = await readFile(file, 'utf8');
      stamp = await stampOf(file);
      try {
        tasks = cleanTasks(JSON.parse(raw), now, newId);
      } catch {
        await rename(file, path.join(dataDir, 'schedules.bad.json')).catch(() => undefined);
        stamp = undefined;
      }
    } catch {
      // 没有文件：一个任务都没有。
    }
    const store = new ScheduleStore(file, tasks);
    store.#stamp = stamp;
    return store;
  }

  list(): ScheduledTask[] {
    return this.#tasks.map((task) => structuredClone(task));
  }

  /**
   * 看一眼文件有没有被外部改过，有就换掉内存里的。外部改动不用重启应用，调度器下一次看列表就是新的。
   * 只在内容站得住时才换：读不到、不是合法 JSON、结构不对、写了条目却一条都不合格，都保留内存里的，
   * 免得一次手误把任务全清掉。返回有没有换。
   */
  async reloadExternal(now: Date = new Date()): Promise<boolean> {
    const before = await stampOf(this.file);
    // 文件被删了不算「把任务全删了」：多半是误删，保留内存里的，下次自己写盘会重建。
    if (!before) return false;
    if (this.#stamp && before.mtimeMs === this.#stamp.mtimeMs && before.size === this.#stamp.size) return false;

    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch {
      return false;
    }
    const after = await stampOf(this.file);
    // 读的时候文件还在变（外部工具正写到一半）：这次不算，下一轮再说，不能拿半截内容去换内存。
    if (!after || after.mtimeMs !== before.mtimeMs || after.size !== before.size) return false;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // 坏文件（写到一半、手抖删了括号）不反复读，也不清空内存：等它改好。
      this.#stamp = after;
      return false;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.tasks)) {
      this.#stamp = after;
      return false;
    }
    const items = parsed.tasks as unknown[];
    const loaded = cleanTasks(parsed, now, newId).map((task) => rebase(task, now));
    if (items.length > 0 && loaded.length === 0) {
      this.#stamp = after;
      return false;
    }

    const run = this.#chain.then(async () => {
      // 排队期间自己可能写过盘：文件已经不是读到的那个了，这次作废，免得把旧内容盖回来（刚做的改动反而丢）。
      const current = await stampOf(this.file);
      if (!current || current.mtimeMs !== after.mtimeMs || current.size !== after.size) return false;
      this.#stamp = after;
      if (sameTasks(loaded, this.#tasks)) return false;
      this.#tasks = loaded;
      return true;
    });
    this.#chain = run.catch(() => undefined);
    return run;
  }

  get(id: string): ScheduledTask | undefined {
    const task = this.#tasks.find((item) => item.id === id);
    return task ? structuredClone(task) : undefined;
  }

  /** 新建，默认启用。内容不合格、满了、一次性的时间已过会抛 ScheduleError。 */
  create(draft: ScheduleDraft, now: Date = new Date()): Promise<ScheduledTask> {
    const problem = draftProblem(draft, now);
    if (problem) return Promise.reject(new ScheduleError(problem));
    return this.#change((tasks) => {
      if (tasks.length >= MAX_SCHEDULED_TASKS) {
        throw new ScheduleError(`定时任务已经有 ${MAX_SCHEDULED_TASKS} 个了，先删掉不用的再建`);
      }
      const nextRunAt = nextRunAfter(draft.when, now)?.toISOString();
      const task: ScheduledTask = {
        ...structuredClone(draft),
        id: newId(new Set(tasks.map((item) => item.id))),
        enabled: true,
        failStreak: 0,
        ...(nextRunAt ? { nextRunAt } : {}),
        createdAt: now.toISOString(),
      };
      return { tasks: [...tasks, task], result: structuredClone(task) };
    });
  }

  /** 改内容，不改启用状态。启用着的任务按新规则从现在重算下次时间。没有这个任务返回 undefined。 */
  update(id: string, draft: ScheduleDraft, now: Date = new Date()): Promise<ScheduledTask | undefined> {
    const problem = draftProblem(draft, now);
    if (problem) return Promise.reject(new ScheduleError(problem));
    return this.#change((tasks) => {
      const found = tasks.find((item) => item.id === id);
      if (!found) return { tasks, result: undefined };
      const nextRunAt = found.enabled ? nextRunAfter(draft.when, now)?.toISOString() : undefined;
      const { workspaceId, modelId, ...content } = structuredClone(draft);
      const base: ScheduledTask = { ...found, ...content, workspaceId };
      if (modelId) base.modelId = modelId;
      else delete base.modelId;
      const updated = withState(base, { nextRunAt: nextRunAt ?? null });
      return { tasks: tasks.map((item) => (item === found ? updated : item)), result: structuredClone(updated) };
    });
  }

  /**
   * 启用或停用。重新启用会清掉连续失败次数，下次时间从现在重算；
   * 一次性任务的时间已经过了就启用不了，要先改时间（抛 ScheduleError）。
   */
  setEnabled(id: string, enabled: boolean, now: Date = new Date()): Promise<ScheduledTask | undefined> {
    return this.#change((tasks) => {
      const found = tasks.find((item) => item.id === id);
      if (!found) return { tasks, result: undefined };
      let updated: ScheduledTask;
      if (enabled) {
        const nextRunAt = nextRunAfter(found.when, now)?.toISOString();
        if (found.when.kind === 'once' && !nextRunAt) {
          throw new ScheduleError('这个一次性任务的时间已经过了，先改一个之后的时间再启用');
        }
        updated = withState(found, { enabled: true, disabledReason: null, nextRunAt: nextRunAt ?? null, failStreak: 0 });
      } else {
        updated = withState(found, { enabled: false, disabledReason: 'manual', nextRunAt: null });
      }
      return { tasks: tasks.map((item) => (item === found ? updated : item)), result: structuredClone(updated) };
    });
  }

  /** 因为别的原因停用（仓库没了之类），给用户看的原因记在 disabledReason 上。 */
  disable(id: string, reason: DisabledReason): Promise<ScheduledTask | undefined> {
    return this.#change((tasks) => {
      const found = tasks.find((item) => item.id === id);
      if (!found || !found.enabled) return { tasks, result: found ? structuredClone(found) : undefined };
      const updated = withState(found, { enabled: false, disabledReason: reason, nextRunAt: null });
      return { tasks: tasks.map((item) => (item === found ? updated : item)), result: structuredClone(updated) };
    });
  }

  remove(id: string): Promise<boolean> {
    return this.#change((tasks) => {
      const next = tasks.filter((item) => item.id !== id);
      return { tasks: next, result: next.length !== tasks.length };
    });
  }

  /**
   * 调度器决定要跑这个任务时，在真正开跑之前先调：把下次时间往后推（一次性的直接用掉并停用），写盘成功才返回。
   * 这样跑到一半崩了、重启后也不会把同一次再触发一遍。任务不存在或已停用返回 undefined，调度器就不跑。
   * 「立即运行」是用户在场的普通会话，不走这里，不影响计划。
   */
  markStarted(id: string, now: Date = new Date()): Promise<ScheduledTask | undefined> {
    return this.#change((tasks) => {
      const found = tasks.find((item) => item.id === id);
      if (!found || !found.enabled) return { tasks, result: undefined };
      let updated: ScheduledTask;
      if (found.when.kind === 'once') {
        updated = withState(found, { enabled: false, disabledReason: 'once-done', nextRunAt: null });
      } else if (found.when.kind === 'manual') {
        updated = found;
      } else {
        updated = withState(found, { nextRunAt: nextRunAfter(found.when, now)?.toISOString() ?? null });
      }
      // 返回的是「开跑前」就要用的状态；一次性任务停用后调用方仍拿得到它的内容，所以结果里 enabled 以调用时为准。
      return { tasks: tasks.map((item) => (item === found ? updated : item)), result: structuredClone(found) };
    });
  }

  /**
   * 记一次运行的结果。failed 连续到 MAX_FAIL_STREAK 次就自动停用（stopped 为真，调用方发通知）；
   * found / none / done 把连续失败清零；interrupted、missed、skipped 不算成败，次数不动。
   */
  recordResult(
    id: string,
    run: { result: ScheduledRunResult; at: Date; sessionId?: string },
  ): Promise<{ task: ScheduledTask; stopped: boolean } | undefined> {
    return this.#change((tasks) => {
      const found = tasks.find((item) => item.id === id);
      if (!found) return { tasks, result: undefined };
      const failStreak =
        run.result === 'failed' ? found.failStreak + 1 : ['found', 'none', 'done'].includes(run.result) ? 0 : found.failStreak;
      const lastRun = {
        at: run.at.toISOString(),
        result: run.result,
        ...(run.sessionId ? { sessionId: run.sessionId } : {}),
      };
      const stopped = found.enabled && failStreak >= MAX_FAIL_STREAK;
      const updated = stopped
        ? withState(found, { enabled: false, disabledReason: 'failures', nextRunAt: null, failStreak, lastRun })
        : withState(found, { failStreak, lastRun });
      return { tasks: tasks.map((item) => (item === found ? updated : item)), result: { task: structuredClone(updated), stopped } };
    });
  }

  /**
   * 串行改：算出新列表，写盘成功了才换到内存里。
   * fn 回传原来的列表（同一个对象，或每一项都没变）表示没改，不写盘。
   */
  #change<T>(fn: (tasks: readonly ScheduledTask[]) => { tasks: readonly ScheduledTask[]; result: T }): Promise<T> {
    const run = this.#chain.then(async () => {
      const { tasks, result } = fn(this.#tasks);
      if (tasks === this.#tasks || (tasks.length === this.#tasks.length && tasks.every((task, index) => task === this.#tasks[index]))) {
        return result;
      }
      await mkdir(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`, 'utf8');
      await rename(temporary, this.file);
      this.#tasks = tasks;
      // 记下自己写出来的样子：reloadExternal 看到这个 stamp 就知道不是外部改的。
      this.#stamp = await stampOf(this.file);
      return result;
    });
    this.#chain = run.catch(() => undefined);
    return run;
  }
}
