// 指挥官的今日用量（token 数）统计：按本地日期 0:00 起算，跨天归零。
//
// 三个来源：
// - 指挥官会话：读 <数据目录>/pi-sessions/commander.jsonl 里 assistant 回复的 usage；
// - 小黑任务会话：读任务对应会话的 pi 会话文件，按消息时间只取今天的；
// - 外部 CLI 任务：用任务收尾时从 CLI 输出解析到、挂在任务上的 usage（没解析到标不可用）。
// 会话文件是只增的 JSONL，扫描按文件游标增量读，重复调用很便宜。
import { open, stat } from 'node:fs/promises';
import { chatSessionFile } from './chat-sessions.ts';
import type {
  CommanderAgentId,
  CommanderTaskUsageView,
  CommanderTaskView,
  CommanderTodayUsageView,
  CommanderUsageView,
} from './protocol.ts';

/** 三个 Agent 的显示名（界面工具提示里也用）。和 Host 的 COMMANDER_AGENTS 一致。 */
const AGENT_LABELS: Record<CommanderAgentId, string> = {
  xiaohei: '小黑',
  claude: 'Claude Code',
  codex: 'Codex',
};

/** 今日用量：全是 0，可用（没有记录不代表拿不到数据）。 */
export function emptyUsage(): CommanderUsageView {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    tokens: 0,
    costUsd: 0,
    responses: 0,
    available: true,
  };
}

/** 本地日期 yyyy-MM-dd（不是 UTC 日期）。 */
export function localDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 本地当天 0:00。 */
export function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/** 本地次日 0:00。 */
export function startOfNextLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
}

/**
 * 两份用量相加：token 和响应次数直接加；费用只要有一边缺（有记录但没单价）就缺省，
 * 不拿部分费用冒充总费用。note 由调用方按场景写。
 */
export function combineUsage(a: CommanderUsageView, b: CommanderUsageView): CommanderUsageView {
  const aHas = a.responses > 0 || a.tokens > 0;
  const bHas = b.responses > 0 || b.tokens > 0;
  const aCost = aHas ? a.costUsd : 0;
  const bCost = bHas ? b.costUsd : 0;
  const costUsd = aCost === undefined || bCost === undefined ? undefined : aCost + bCost;
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    tokens: a.tokens + b.tokens,
    ...(costUsd !== undefined ? { costUsd } : {}),
    responses: a.responses + b.responses,
    available: a.available && b.available,
  };
}

/** 一开始的今日用量（还没扫过任何会话）。 */
export function emptyTodayUsage(agents: readonly CommanderAgentId[], now = new Date()): CommanderTodayUsageView {
  const map = {} as Record<CommanderAgentId, CommanderUsageView>;
  for (const id of agents) map[id] = emptyUsage();
  return { date: localDateKey(now), commander: emptyUsage(), agents: map, total: emptyUsage() };
}

/** 一条会话记录里 assistant 回复的 usage；不是今天的、没有用量的都返回 undefined。 */
export function sessionLineUsage(line: string, dayStartMs: number): CommanderUsageView | undefined {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isObject(record) || record.type !== 'message') return undefined;
  const message = record.message;
  if (!isObject(message) || message.role !== 'assistant' || !isObject(message.usage)) return undefined;
  const stamp =
    typeof message.timestamp === 'number'
      ? message.timestamp
      : Date.parse(typeof record.timestamp === 'string' ? record.timestamp : '');
  if (!Number.isFinite(stamp) || stamp < dayStartMs) return undefined;
  const raw = message.usage;
  const input = tokenCount(raw.input);
  const output = tokenCount(raw.output);
  const cacheRead = tokenCount(raw.cacheRead);
  const cacheWrite = tokenCount(raw.cacheWrite);
  const tokens = input + output + cacheRead + cacheWrite;
  if (tokens <= 0) return undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    tokens,
    responses: 1,
    available: true,
  };
}

/** 外部 CLI 输出里解析到的一份用量（input 不含缓存读 / 写，和应用里 UsageView 同口径）。 */
export type CliUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** 外部 CLI 自报的费用（美元）；没有就没有。 */
  costUsd?: number;
  /** 这次回复用的模型名。 */
  model?: string;
};

/** 外部 CLI 一行输出里的用量说明。 */
export type CliUsageEvent = {
  /** total：整次运行的合计（后来的覆盖前面的）；delta：这一轮的增量（累加）；response：一次模型响应（相同 id 去重累加）。 */
  kind: 'total' | 'delta' | 'response';
  /** response 的去重键：Claude Code 同一个响应的多个分片 id 相同。 */
  id?: string;
  usage: CliUsage;
};

/** 同一轮 CLI 运行里多段用量相加；费用只有两边都有时才相加。 */
export function addCliUsage(a: CliUsage | undefined, b: CliUsage): CliUsage {
  if (!a) return { ...b };
  const costUsd = a.costUsd !== undefined && b.costUsd !== undefined ? a.costUsd + b.costUsd : undefined;
  const model = a.model ?? b.model;
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(model ? { model } : {}),
  };
}

/** 把一次外部 CLI 运行累计到的用量收成任务上的 usage；没解析到有效用量就记 unavailable。 */
export function finalizeTaskUsage(usage: CliUsage | undefined, at: string): CommanderTaskUsageView {
  const zero: CommanderTaskUsageView = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, at, unavailable: true };
  if (!usage) return zero;
  const tokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  if (tokens <= 0) return zero;
  const costUsd = usage.costUsd;
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    tokens,
    ...(costUsd !== undefined ? { costUsd } : {}),
    at,
  };
}

type SessionScan = {
  /** 已经读到的字节位置（只停在完整行之后）。 */
  offset: number;
  dayKey: string;
  usage: CommanderUsageView;
};

export type CommanderUsageInput = {
  tasks: readonly CommanderTaskView[];
  /** 指挥官对话的会话 id（可以有多个指挥官子对话，挨个扫了合计）。 */
  commanderSessionIds: readonly string[];
  /** 要统计的四个 Agent id。 */
  agents: readonly CommanderAgentId[];
  /** 当前时间（测试注入）。 */
  now?: Date;
};

/** 今日用量收集器：记住每个会话文件读到哪、今天已经累计了多少。 */
export class CommanderUsageTracker {
  readonly #dataDir: string;
  readonly #scans = new Map<string, SessionScan>();

  constructor(dataDir: string) {
    this.#dataDir = dataDir;
  }

  async collect(input: CommanderUsageInput): Promise<CommanderTodayUsageView> {
    const now = input.now ?? new Date();
    const dayKey = localDateKey(now);
    const dayStart = startOfLocalDay(now).getTime();
    const dayEnd = startOfNextLocalDay(now).getTime();

    let commander = emptyUsage();
    for (const sessionId of new Set(input.commanderSessionIds)) {
      const part = await this.#scanSession(chatSessionFile(this.#dataDir, sessionId), dayKey, dayStart);
      commander = combineUsage(commander, part);
    }

    // 小黑任务：只扫今天有动静或还在跑的任务会话；续聊会复用同一个会话，去重后只扫一次。
    const sessions = new Set<string>();
    for (const task of input.tasks) {
      if (task.agent !== 'xiaohei' || !task.sessionId) continue;
      if (isActiveTask(task) || overlapsDay(task, dayStart, dayEnd)) sessions.add(task.sessionId);
    }
    let xiaohei = emptyUsage();
    for (const sessionId of sessions) {
      const usage = await this.#scanSession(chatSessionFile(this.#dataDir, sessionId), dayKey, dayStart);
      xiaohei = combineUsage(xiaohei, usage);
    }

    const agents = {} as Record<CommanderAgentId, CommanderUsageView>;
    for (const id of input.agents) agents[id] = id === 'xiaohei' ? xiaohei : emptyUsage();

    // 外部 CLI：任务收尾时解析到的 usage 挂在任务上，按解析时刻的本地日期归到今天。
    const missing = new Map<CommanderAgentId, number>();
    for (const task of input.tasks) {
      if (task.agent === 'xiaohei' || !task.usage) continue;
      const stamp = Date.parse(task.usage.at);
      if (!Number.isFinite(stamp) || localDateKey(new Date(stamp)) !== dayKey) continue;
      if (task.usage.unavailable) {
        missing.set(task.agent, (missing.get(task.agent) ?? 0) + 1);
        continue;
      }
      if (!agents[task.agent]) continue;
      const part: CommanderUsageView = {
        input: task.usage.input,
        output: task.usage.output,
        cacheRead: task.usage.cacheRead,
        cacheWrite: task.usage.cacheWrite,
        tokens: task.usage.tokens,
        ...(task.usage.costUsd !== undefined ? { costUsd: task.usage.costUsd } : {}),
        responses: 1,
        available: true,
      };
      agents[task.agent] = combineUsage(agents[task.agent]!, part);
    }
    for (const [agent, count] of missing) {
      const base = agents[agent] ?? emptyUsage();
      const note = `${count} 个 CLI 任务没解析到用量`;
      if (base.responses > 0) {
        agents[agent] = { ...base, available: false, note };
      } else {
        // 今天这个 Agent 只有解析不到用量的任务：费用不给 0，标成缺省让界面显示「不可用」。
        const { costUsd: _drop, ...rest } = base;
        agents[agent] = { ...rest, available: false, note };
      }
    }

    let total = commander;
    const unavailable: string[] = [];
    if (!commander.available) unavailable.push('指挥官');
    for (const id of input.agents) {
      const usage = agents[id]!;
      total = combineUsage(total, usage);
      if (!usage.available) unavailable.push(AGENT_LABELS[id] ?? id);
    }
    if (unavailable.length > 0) {
      total = { ...total, available: false, note: `部分用量不可用：${unavailable.join('、')}` };
    }
    return { date: dayKey, commander, agents, total };
  }

  /** 增量扫一个会话文件：只读上次游标之后新增的完整行，只计今天的 assistant 用量。 */
  async #scanSession(file: string, dayKey: string, dayStartMs: number): Promise<CommanderUsageView> {
    let scan = this.#scans.get(file);
    if (!scan) {
      scan = { offset: 0, dayKey, usage: emptyUsage() };
      this.#scans.set(file, scan);
    }
    if (scan.dayKey !== dayKey) {
      // 跨天：把累计清零，游标留着接着读新追加的行（新行按时间过滤，不会把昨天的算进来）。
      scan.dayKey = dayKey;
      scan.usage = emptyUsage();
    }
    let size: number;
    try {
      size = (await stat(file)).size;
    } catch {
      return { ...scan.usage };
    }
    if (size < scan.offset) {
      // 文件被清空或重写：从头重扫。
      scan.offset = 0;
      scan.usage = emptyUsage();
    }
    if (size === scan.offset) return { ...scan.usage };
    const handle = await open(file, 'r');
    try {
      const length = size - scan.offset;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, scan.offset);
      const end = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
      // 最后一行还没写完（没有换行）：留到下次再读。
      if (end < 0) return { ...scan.usage };
      const chunk = buffer.subarray(0, end).toString('utf8');
      scan.offset += end + 1;
      for (const line of chunk.split('\n')) {
        if (!line.trim()) continue;
        const usage = sessionLineUsage(line, dayStartMs);
        if (usage) scan.usage = combineUsage(scan.usage, usage);
      }
    } finally {
      await handle.close();
    }
    return { ...scan.usage };
  }
}

function isActiveTask(task: CommanderTaskView): boolean {
  return task.status === 'queued' || task.status === 'running' || task.status === 'gate';
}

function overlapsDay(task: CommanderTaskView, dayStart: number, dayEnd: number): boolean {
  for (const value of [task.createdAt, task.startedAt, task.updatedAt, task.endedAt]) {
    if (!value) continue;
    const stamp = Date.parse(value);
    if (Number.isFinite(stamp) && stamp >= dayStart && stamp < dayEnd) return true;
  }
  return false;
}

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
