// 定时任务的纯逻辑：类型、校验、「下次什么时候跑」、到点了算准时还是补跑。
// 不依赖 node: 模块，渲染进程的表单预览也用同一套算法，免得两边各写一遍对不上。
// 时间规则一律按本机时区算；每次从「现在」重算，不在上一次的时间上累加，所以休眠、改时钟之后不会漂。

export const MAX_SCHEDULED_TASKS = 20;
/** 每次运行都要花额度，间隔再短没有意义。 */
export const MIN_INTERVAL_MINUTES = 15;
export const MAX_INTERVAL_MINUTES = 7 * 24 * 60;
export const MAX_NAME_LENGTH = 40;
/** 和输入框一问的上限一致。 */
export const MAX_PROMPT_LENGTH = 12_000;
/** 连续失败这么多次就自动停用，免得悄悄烧额度。 */
export const MAX_FAIL_STREAK = 3;
/** 晚到不超过这么久，当作准时（调度器每 30 秒看一次，忙的时候会晚一点）。 */
export const ON_TIME_GRACE_MS = 5 * 60_000;
/** 错过的运行，回来后在这个窗口内补跑最近一次；更早的丢掉。 */
export const CATCH_UP_WINDOW_MS = 24 * 3600_000;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const WEEKDAY_NAMES = ['日', '一', '二', '三', '四', '五', '六'] as const;

/** 什么时候跑。weekly 的 days 是 0（周日）到 6（周六），time 是本地时间 HH:mm；once 的 at 是 ISO 时刻。 */
export type ScheduleWhen =
  | { kind: 'manual' }
  | { kind: 'once'; at: string }
  | { kind: 'interval'; everyMinutes: number }
  | { kind: 'weekly'; days: number[]; time: string };

/** 无人值守时能做什么：readonly 只读；workspace 还能改仓库里的文件。其余要确认的操作一律被拒。 */
export type ScheduledPermission = 'readonly' | 'workspace';

/** 用户在表单里填的那部分。 */
export type ScheduleDraft = {
  name: string;
  prompt: string;
  /** null 是自由对话。 */
  workspaceId: string | null;
  /** 没有就用 Host 的默认模型。 */
  modelId?: string;
  when: ScheduleWhen;
  permission: ScheduledPermission;
  /** 最后只回复「无发现」时自动归档、不通知。 */
  quiet: boolean;
};

/** found 有发现，none 无发现，done 做完了（不是巡检类），failed 失败，interrupted 被打断，missed 错过没补，skipped 上一次没跑完所以跳过。 */
export type ScheduledRunResult = 'found' | 'none' | 'done' | 'failed' | 'interrupted' | 'missed' | 'skipped';

export type DisabledReason = 'failures' | 'once-done' | 'workspace-missing' | 'manual';

export type ScheduledTask = ScheduleDraft & {
  id: string;
  enabled: boolean;
  /** 只有停用的任务才有。 */
  disabledReason?: DisabledReason;
  /** 下一次计划时刻（ISO）。停用、手动、一次性已用掉的没有。 */
  nextRunAt?: string;
  /** 连续失败次数，成功一次清零。 */
  failStreak: number;
  lastRun?: { at: string; result: ScheduledRunResult; sessionId?: string };
  createdAt: string;
};

/** 界面要的任务视图：存储里的字段加上「现在是不是正在跑」。 */
export type ScheduledTaskView = ScheduledTask & { running: boolean };

/** 「用一句话描述」解析出来、用来填表单的字段。只有合法的才会出现；仓库按目录名匹配成已绑定仓库的 id。 */
export type ScheduleFormFields = {
  name?: string;
  prompt?: string;
  when?: ScheduleWhen;
  workspaceId?: string;
};

const RESULTS: readonly ScheduledRunResult[] = ['found', 'none', 'done', 'failed', 'interrupted', 'missed', 'skipped'];
const DISABLED_REASONS: readonly DisabledReason[] = ['failures', 'once-done', 'workspace-missing', 'manual'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validIso(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

/** 只看形状：形状对就整理成干净的对象（多余的字段丢掉），不对返回 undefined。数值范围由 whenProblem 管。 */
export function normalizeWhen(value: unknown): ScheduleWhen | undefined {
  if (!isRecord(value)) return undefined;
  switch (value.kind) {
    case 'manual':
      return { kind: 'manual' };
    case 'once':
      return validIso(value.at) ? { kind: 'once', at: new Date(value.at).toISOString() } : undefined;
    case 'interval':
      return typeof value.everyMinutes === 'number' ? { kind: 'interval', everyMinutes: value.everyMinutes } : undefined;
    case 'weekly': {
      if (!Array.isArray(value.days) || typeof value.time !== 'string') return undefined;
      if (!value.days.every((day) => typeof day === 'number')) return undefined;
      return { kind: 'weekly', days: [...(value.days as number[])], time: value.time };
    }
    default:
      return undefined;
  }
}

/** 规则本身站不站得住。给了 now 才检查「一次性」的时间是不是已经过了（新建、修改时要查，读文件时不查）。 */
export function whenProblem(when: ScheduleWhen, now?: Date): string | undefined {
  switch (when.kind) {
    case 'manual':
      return undefined;
    case 'once': {
      const at = Date.parse(when.at);
      if (Number.isNaN(at)) return '请选择运行时间';
      if (now && at <= now.getTime()) return '这个时间已经过了，请选一个之后的时间';
      return undefined;
    }
    case 'interval': {
      const minutes = when.everyMinutes;
      if (!Number.isInteger(minutes) || minutes <= 0) return '请填写间隔';
      if (minutes < MIN_INTERVAL_MINUTES) return `最小间隔 ${MIN_INTERVAL_MINUTES} 分钟`;
      if (minutes > MAX_INTERVAL_MINUTES) return '最长间隔 7 天，再长请用「每周几」';
      return undefined;
    }
    case 'weekly': {
      if (when.days.length === 0) return '请至少选一天';
      if (!when.days.every((day) => Number.isInteger(day) && day >= 0 && day <= 6) || new Set(when.days).size !== when.days.length) {
        return '星期不合法';
      }
      if (!TIME_PATTERN.test(when.time)) return '时间要写成 09:30 这样';
      return undefined;
    }
  }
}

/** 只看形状：整理成 ScheduleDraft，名称、提示词去掉首尾空白。形状不对返回 undefined。 */
export function readDraft(value: unknown): ScheduleDraft | undefined {
  if (!isRecord(value)) return undefined;
  const { name, prompt, workspaceId, modelId, when, permission, quiet } = value;
  if (typeof name !== 'string' || typeof prompt !== 'string') return undefined;
  if (workspaceId !== undefined && workspaceId !== null && typeof workspaceId !== 'string') return undefined;
  if (modelId !== undefined && modelId !== null && typeof modelId !== 'string') return undefined;
  if (permission !== 'readonly' && permission !== 'workspace') return undefined;
  if (quiet !== undefined && typeof quiet !== 'boolean') return undefined;
  const normalized = normalizeWhen(when);
  if (!normalized) return undefined;
  const model = typeof modelId === 'string' ? modelId.trim() : '';
  return {
    name: name.trim(),
    prompt: prompt.trim(),
    workspaceId: workspaceId ?? null,
    ...(model ? { modelId: model } : {}),
    when: normalized,
    permission,
    quiet: quiet ?? true,
  };
}

/** 内容站不站得住，返回给用户看的第一条问题；没有问题返回 undefined。 */
export function draftProblem(draft: ScheduleDraft, now?: Date): string | undefined {
  if (!draft.name) return '给任务起个名字，收件箱里靠它认';
  if (draft.name.length > MAX_NAME_LENGTH) return `名称最多 ${MAX_NAME_LENGTH} 个字`;
  if (!draft.prompt) return '提示词不能为空';
  if (draft.prompt.length > MAX_PROMPT_LENGTH) return `提示词超过 ${MAX_PROMPT_LENGTH} 字`;
  if (draft.workspaceId !== null && !ID_PATTERN.test(draft.workspaceId)) return '仓库不存在，请重新选择';
  if (draft.modelId !== undefined && draft.modelId.length > 200) return '模型名太长';
  return whenProblem(draft.when, now);
}

/**
 * 严格晚于 after 的下一次运行时刻。手动、已经过了的一次性返回 undefined。
 * weekly 逐天按本地日历找，每次都用日期和时间构造，不加 24 小时，换季或改时区后不会差一小时。
 */
export function nextRunAfter(when: ScheduleWhen, after: Date): Date | undefined {
  switch (when.kind) {
    case 'manual':
      return undefined;
    case 'once': {
      const at = Date.parse(when.at);
      return at > after.getTime() ? new Date(at) : undefined;
    }
    case 'interval':
      return new Date(after.getTime() + when.everyMinutes * 60_000);
    case 'weekly': {
      const [hours, minutes] = when.time.split(':').map(Number);
      // 8 天：今天已经过点、而且只选了今天这个星期几时，要找到下周同一天。
      for (let offset = 0; offset < 8; offset += 1) {
        const candidate = new Date(after.getFullYear(), after.getMonth(), after.getDate() + offset, hours, minutes, 0, 0);
        if (candidate.getTime() > after.getTime() && when.days.includes(candidate.getDay())) return candidate;
      }
      return undefined;
    }
  }
}

export type DueState = 'not-due' | 'on-time' | 'catch-up' | 'missed';

/**
 * 计划时刻和现在比：还没到；准时（晚到不超过 ON_TIME_GRACE_MS）；晚了但在补跑窗口内；晚得太久直接放弃。
 * 一个任务只存一个 nextRunAt，所以错过很多次也只会看到最早那一次，补一次之后从现在重算，更早的自然丢掉。
 */
export function classifyDue(nextRunAt: string | undefined, now: Date): DueState {
  if (!nextRunAt) return 'not-due';
  const planned = Date.parse(nextRunAt);
  if (Number.isNaN(planned)) return 'not-due';
  const late = now.getTime() - planned;
  if (late < 0) return 'not-due';
  if (late <= ON_TIME_GRACE_MS) return 'on-time';
  return late <= CATCH_UP_WINDOW_MS ? 'catch-up' : 'missed';
}

/** 「工作日 09:00」「每隔 2 小时」这样的一句话，通知和列表里用。 */
export function describeWhen(when: ScheduleWhen): string {
  switch (when.kind) {
    case 'manual':
      return '仅手动';
    case 'once':
      return `只一次 ${formatMonthDayTime(new Date(when.at))}`;
    case 'interval':
      return when.everyMinutes % 60 === 0 ? `每隔 ${when.everyMinutes / 60} 小时` : `每隔 ${when.everyMinutes} 分钟`;
    case 'weekly': {
      const days = new Set(when.days);
      let label: string;
      if (days.size === 7) label = '每天';
      else if (days.size === 5 && [1, 2, 3, 4, 5].every((day) => days.has(day))) label = '工作日';
      else {
        // 周一排最前，周日排最后，和日历习惯一致。
        const ordered = [...days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
        label = `每周${ordered.map((day) => WEEKDAY_NAMES[day]).join('、')}`;
      }
      return `${label} ${when.time}`;
    }
  }
}

/** 12-10 09:00（本地时间）。 */
export function formatMonthDayTime(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 读文件时整理：结构坏的任务丢掉，id 缺了或重了补新的，限量。
 * 启用着的任务 nextRunAt 缺了或坏了就从 now 重算；停用的不留 nextRunAt。
 * 一次性任务已经过了点又没有 nextRunAt 的，当作用掉了，停用。
 */
export function cleanTasks(value: unknown, now: Date, makeId: (taken: ReadonlySet<string>) => string): ScheduledTask[] {
  const list = isRecord(value) ? value.tasks : undefined;
  if (!Array.isArray(list)) return [];
  const ids = new Set<string>();
  const tasks: ScheduledTask[] = [];
  for (const item of list) {
    const draft = readDraft(item);
    if (!draft || draftProblem(draft) !== undefined) continue;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === 'string' && ID_PATTERN.test(record.id) && !ids.has(record.id) ? record.id : makeId(ids);
    ids.add(id);

    const failStreak =
      typeof record.failStreak === 'number' && Number.isFinite(record.failStreak) ? Math.max(0, Math.floor(record.failStreak)) : 0;
    let enabled = record.enabled !== false;
    let disabledReason: DisabledReason | undefined;
    if (!enabled) {
      disabledReason = DISABLED_REASONS.includes(record.disabledReason as DisabledReason)
        ? (record.disabledReason as DisabledReason)
        : 'manual';
    }
    let nextRunAt: string | undefined;
    if (enabled && draft.when.kind !== 'manual') {
      nextRunAt = validIso(record.nextRunAt) ? new Date(record.nextRunAt).toISOString() : nextRunAfter(draft.when, now)?.toISOString();
      if (!nextRunAt) {
        enabled = false;
        disabledReason = 'once-done';
      }
    }

    const last = isRecord(record.lastRun) ? record.lastRun : undefined;
    const lastRun =
      last && validIso(last.at) && RESULTS.includes(last.result as ScheduledRunResult)
        ? {
            at: new Date(last.at).toISOString(),
            result: last.result as ScheduledRunResult,
            ...(typeof last.sessionId === 'string' && ID_PATTERN.test(last.sessionId) ? { sessionId: last.sessionId } : {}),
          }
        : undefined;

    tasks.push({
      ...draft,
      id,
      enabled,
      ...(disabledReason ? { disabledReason } : {}),
      ...(nextRunAt ? { nextRunAt } : {}),
      failStreak,
      ...(lastRun ? { lastRun } : {}),
      createdAt: validIso(record.createdAt) ? new Date(record.createdAt).toISOString() : now.toISOString(),
    });
    if (tasks.length >= MAX_SCHEDULED_TASKS) break;
  }
  return tasks;
}

/** 单次定时运行最长这么久，到点停掉：卡住的任务不能一直占着名额、一直花额度。 */
export const MAX_RUN_MS = 30 * 60_000;
/** 每个任务在「定时」页里保留最近这么多次运行，更早的自动归档（不删）。 */
export const KEEP_RUNS_PER_TASK = 30;

const NO_FINDINGS = '无发现';

/**
 * 定时运行时发给模型的那条消息：先说明这次没人在看，再接任务自己的提示词。
 * 放在用户消息里，不动 system prompt，前缀缓存不受影响。
 */
export function scheduledPrompt(
  task: Pick<ScheduleDraft, 'name' | 'prompt' | 'quiet'>,
  plannedAt: Date,
  now: Date,
  catchUp: boolean,
): string {
  const lines = [
    `【定时任务「${task.name}」】计划 ${formatMonthDayTime(plannedAt)}，现在 ${formatMonthDayTime(now)}${catchUp ? '（补跑，比计划时间晚）' : ''}。`,
    '这次没有人在看：需要确认的操作会被直接拒绝，不要等待。换个办法，或者在结论里说明哪一步被拒了。',
  ];
  if (task.quiet) lines.push(`如果没有需要用户关注的发现，整条回复只写「${NO_FINDINGS}」。`);
  return `${lines.join('')}\n\n${task.prompt}`;
}

/** 回复是不是只有「无发现」：允许引号、书名号和句末标点，多一个字别的都不算（宁可多打扰，不吞结果）。 */
export function isNoFindings(reply: string): boolean {
  return /^[\s「"'“]*无发现[\s」"'”。.！!]*$/.test(reply);
}

/** 这次运行算什么结果：要静默的任务按「无发现」二分，其余的当作做完了。 */
export function resultForReply(quiet: boolean, reply: string): 'found' | 'none' | 'done' {
  if (!quiet) return 'done';
  return isNoFindings(reply) ? 'none' : 'found';
}

/** 收件箱里的一句话结果：取回复的第一行有字的内容，去掉 markdown 记号，压成一行再截断。 */
export function summarizeReply(reply: string, limit = 60): string {
  const line =
    reply
      .split(/\r?\n/)
      .map((item) => item.replace(/^[\s#>*`\-\d.、）)]+/, '').replace(/[*`]+/g, '').trim())
      .find((item) => item.length > 0) ?? '';
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

/** 定时运行开出来的会话标题：日期在前，后面是任务名，例如「12-21 早安·工作梳理与趣闻」。 */
export function scheduledTitle(name: string, plannedAt: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(plannedAt.getMonth() + 1)}-${pad(plannedAt.getDate())} ${name}`;
}

/** 今天 09:00 / 明天 09:00 / 周五 09:00（本地时间）。 */
export function dayLabel(date: Date, now: Date): string {
  const dayStart = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const diff = Math.round((dayStart(date) - dayStart(now)) / 86_400_000);
  const day = diff === 0 ? '今天' : diff === 1 ? '明天' : `周${WEEKDAY_NAMES[date.getDay()]}`;
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 「35 分钟后」「14 小时后」「3 天后」，至少 1 分钟。 */
export function relativeFromNow(date: Date, now: Date): string {
  const minutes = Math.max(1, Math.round((date.getTime() - now.getTime()) / 60_000));
  if (minutes < 60) return `${minutes} 分钟后`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} 小时后`;
  return `${Math.round(minutes / 1440)} 天后`;
}
