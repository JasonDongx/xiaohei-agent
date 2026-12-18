// 定时任务的调度器：每隔一会儿看一眼哪些任务到点了，按规则决定跑、补跑还是放弃，再把运行交给外面注入的 run。
// 它不认识 Host、会话、模型：时钟、存储、运行、通知都从外面传进来，所以能用假时钟和假运行器把规则一条条测清楚。
//
// 规则（和 README 的「定时任务」一节对应）：
// - 只在应用开着时跑；回来后错过的只补最近一次（24 小时内），更早的放弃，不会把睡过的几天都补上
// - 同一个任务上一次还没跑完就跳过，不叠加；全局最多同时跑 MAX_CONCURRENT 个，满了顺延到下个 tick，不丢
// - 开跑之前先把下次时间推进并落盘（markStarted），跑到一半崩了也不会重复触发
// - 单次最长 MAX_RUN_MS，到点中止；连续失败到上限自动停用（recordResult 里算）
import { classifyDue, MAX_RUN_MS, type ScheduledRunResult, type ScheduledTask } from '../schedule.ts';
import type { ScheduleStore } from './schedule-store.ts';

export const TICK_MS = 30_000;
/** 定时运行最多同时跑几个：留够名额给用户自己的提问（全局上限 6）。 */
export const MAX_CONCURRENT = 2;

/** 运行器要交回来的结果。error 只在 failed 时有。 */
export type ScheduledRunOutcome = {
  result: ScheduledRunResult;
  sessionId?: string;
  /** 通知里的一句话：有发现时是回复摘要，失败时是原因。 */
  summary?: string;
};

export type ScheduledRunRequest = {
  task: ScheduledTask;
  /** 这一次本来该跑的时刻。 */
  plannedAt: Date;
  /** 比计划时间晚、补跑的。 */
  catchUp: boolean;
  /** 到 MAX_RUN_MS 就触发；运行器要把它接到模型那一层，让卡住的运行真的停下。 */
  signal: AbortSignal;
};

/** 调度器对外说的话：界面据此发通知。无发现不发。 */
export type SchedulerNotice =
  | { kind: 'found' | 'done' | 'failed' | 'interrupted'; task: ScheduledTask; sessionId?: string; summary?: string; catchUp: boolean }
  | { kind: 'stopped'; task: ScheduledTask; sessionId?: string }
  | { kind: 'catch-up-started'; task: ScheduledTask; plannedAt: Date };

export type SchedulerOptions = {
  store: ScheduleStore;
  run(request: ScheduledRunRequest): Promise<ScheduledRunOutcome>;
  notify?(notice: SchedulerNotice): void;
  /** 任务的仓库还在不在；不在就停用它。不传就不查。 */
  workspaceExists?(task: ScheduledTask): Promise<boolean>;
  /**
   * 每一轮看之前先做的小事，比如把被外部改过的任务文件同步进来（stat 一下，没变就走）。
   * 用现有的 30 秒 tick，不额外起定时器；出错只记一笔，不影响这一轮。
   */
  beforeScan?(): Promise<void>;
  now?: () => Date;
  tickMs?: number;
  maxConcurrent?: number;
  maxRunMs?: number;
  onError?(error: unknown): void;
};

export class Scheduler {
  readonly #options: SchedulerOptions;
  readonly #running = new Map<string, AbortController>();
  /** 正在跑的运行（含收尾记账），stop 和测试靠它等全部结束。 */
  readonly #inflight = new Set<Promise<void>>();
  #timer: NodeJS.Timeout | undefined;
  #ticking: Promise<void> | undefined;
  #stopped = false;

  constructor(options: SchedulerOptions) {
    this.#options = options;
  }

  /** 开始定时看。启动时先看一次：应用没开的这段时间里错过的，要马上补。 */
  start(): void {
    if (this.#timer || this.#stopped) return;
    void this.tick();
    this.#timer = setInterval(() => void this.tick(), this.#options.tickMs ?? TICK_MS);
    this.#timer.unref();
  }

  /** 不再触发新的运行，已经在跑的中止；等它们收尾再返回。 */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    for (const controller of this.#running.values()) controller.abort();
    await this.#ticking?.catch(() => undefined);
    await this.settled();
  }

  /** 现在有几个定时运行在跑。 */
  get runningCount(): number {
    return this.#running.size;
  }

  isRunning(taskId: string): boolean {
    return this.#running.has(taskId);
  }

  /** 等当前在跑的都结束，测试用。 */
  async settled(): Promise<void> {
    while (this.#inflight.size > 0) await Promise.allSettled([...this.#inflight]);
  }

  /**
   * 看一遍，把到点的启动起来（不等它们跑完）。同时只会有一次在看：上一次没看完，这一次直接并进去。
   * 返回时到点的任务都已经决定好了去向，被放行的在后台跑。
   */
  tick(): Promise<void> {
    if (this.#ticking) return this.#ticking;
    const current = this.#scan().finally(() => {
      if (this.#ticking === current) this.#ticking = undefined;
    });
    this.#ticking = current;
    return current;
  }

  async #scan(): Promise<void> {
    if (this.#stopped) return;
    try {
      await this.#options.beforeScan?.();
    } catch (error) {
      this.#options.onError?.(error);
    }
    const now = (this.#options.now ?? (() => new Date()))();
    const limit = this.#options.maxConcurrent ?? MAX_CONCURRENT;
    // 先到点的先跑：计划时间早的排前面。
    const due = this.#options.store
      .list()
      .filter((task) => task.enabled && task.nextRunAt)
      .map((task) => ({ task, state: classifyDue(task.nextRunAt, now) }))
      .filter((item) => item.state !== 'not-due')
      .sort((a, b) => Date.parse(a.task.nextRunAt!) - Date.parse(b.task.nextRunAt!));

    for (const { task, state } of due) {
      if (this.#running.has(task.id)) continue; // 上一次还没跑完：不叠加。nextRunAt 不动，它跑完后下个 tick 再来看。
      if (state === 'missed') {
        await this.#giveUp(task, now);
        continue;
      }
      if (this.#running.size >= limit) break; // 名额满了：留着，下个 tick 再来，不丢。
      if (this.#options.workspaceExists && task.workspaceId !== null && !(await this.#options.workspaceExists(task))) {
        const stopped = await this.#options.store.disable(task.id, 'workspace-missing');
        if (stopped) this.#options.notify?.({ kind: 'stopped', task: stopped });
        continue;
      }
      // 先推进再跑；拿不到（被停用、被删了）就不跑。
      const started = await this.#options.store.markStarted(task.id, now);
      if (!started) continue;
      const controller = new AbortController();
      this.#running.set(task.id, controller);
      const job = this.#execute(started, new Date(task.nextRunAt!), state === 'catch-up', controller).finally(() => {
        this.#running.delete(task.id);
        this.#inflight.delete(job);
      });
      this.#inflight.add(job);
    }
  }

  /** 错过太久、过了补跑窗口：记一笔「错过」，把下次时间推到之后，不跑。 */
  async #giveUp(task: ScheduledTask, now: Date): Promise<void> {
    try {
      const started = await this.#options.store.markStarted(task.id, now);
      if (!started) return;
      await this.#options.store.recordResult(task.id, { result: 'missed', at: now });
    } catch (error) {
      this.#options.onError?.(error);
    }
  }

  async #execute(task: ScheduledTask, plannedAt: Date, catchUp: boolean, controller: AbortController): Promise<void> {
    const now = this.#options.now ?? (() => new Date());
    if (catchUp) this.#options.notify?.({ kind: 'catch-up-started', task, plannedAt });
    const timer = setTimeout(() => controller.abort(), this.#options.maxRunMs ?? MAX_RUN_MS);
    timer.unref();
    let outcome: ScheduledRunOutcome;
    try {
      outcome = await this.#options.run({ task, plannedAt, catchUp, signal: controller.signal });
    } catch (error) {
      // 运行器自己出错（建会话失败之类）：按失败算，不能让一个任务的异常带倒调度器。
      this.#options.onError?.(error);
      outcome = { result: 'failed', summary: error instanceof Error ? error.message : String(error) };
    } finally {
      clearTimeout(timer);
    }
    // 应用正在退出时被中止的运行：不算成败。运行器已经把会话标成中断，下次启动用户能在收件箱看到。
    const result = this.#stopped && outcome.result === 'failed' ? 'interrupted' : outcome.result;
    try {
      const recorded = await this.#options.store.recordResult(task.id, {
        result,
        at: now(),
        ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
      });
      this.#announce(recorded?.task ?? task, result, outcome, catchUp, recorded?.stopped ?? false);
    } catch (error) {
      this.#options.onError?.(error);
    }
  }

  #announce(task: ScheduledTask, result: ScheduledRunResult, outcome: ScheduledRunOutcome, catchUp: boolean, stopped: boolean): void {
    const { notify } = this.#options;
    if (!notify) return;
    const detail = {
      task,
      catchUp,
      ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
      ...(outcome.summary ? { summary: outcome.summary } : {}),
    };
    // 「无发现」静默；错过、跳过本来就没跑，也没有可看的。
    if (result === 'found' || result === 'done' || result === 'failed' || result === 'interrupted') notify({ kind: result, ...detail });
    if (stopped) notify({ kind: 'stopped', task, ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}) });
  }
}
