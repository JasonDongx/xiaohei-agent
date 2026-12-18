// 给 Agent Board 看的只读状态：GET http://127.0.0.1:8787/api/board（契约 version 1，见 AgentBoard README「自定义 Agent」）。
// 只有会话标题、状态、当前动作和用量计数，不含对话正文、工具输入输出。
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { currentModelId } from '../model-runtime.ts';
import type { CatalogStore } from './catalog.ts';
import { legacySessionsDir, piSessionsDir } from './chat-sessions.ts';
import { hasSafeHost, sendJson } from './http-utils.ts';

export const DEFAULT_BOARD_PORT = 8787;

/** 小黑.app 的 bundle identifier，看板用它在本机找图标。要和 scripts/pack-mac.ts 的 BUNDLE_ID 一致。 */
const APP_BUNDLE_ID = 'local.xiaohei.desktop';

/** 看板只要最近的会话：7 天内有活动、最多 20 个。正在跑的不受限制。 */
const MAX_SESSIONS = 20;
const RECENT_MS = 7 * 86_400_000;
/** 按天用量最多给多少天：看板的历史统计最长看 90 天（含今天），多给没用，看板每秒轮询也不该越传越大。 */
const HISTORY_DAYS = 90;

/** waiting = 工具调用卡在用户确认上；看板按「等待你」展示，不算执行中。 */
type Phase = 'idle' | 'running' | 'waiting' | 'failed';
type Counters = { day: Record<string, number>; month: Record<string, number> };
/** 一个模型在某一天的用量：token 和带用量的响应次数（和 tokens 计数同一口径，0 token 的失败调用不计）。 */
type ModelCount = { tokens: number; responses: number };
/** 日期（yyyy-MM-dd）→ 模型名 → 用量。 */
type ModelCounters = Record<string, Record<string, ModelCount>>;
/**
 * seen：每个会话文件已计入统计的字节数。删会话、清会话都不回退已累计的数字。
 * since：pi 会话文件头的创建时间。从旧格式导入的消息比它早，在旧文件里已经算过，不再重复计。
 * models：按天按模型的用量，和 tokens 同一份累计。加这一项之前的账本没有它，第一次启动时用现存的会话文件补一次（见 backfillModels）。
 */
type Ledger = {
  version: 1;
  prompts: Counters;
  tokens: Counters;
  models: ModelCounters;
  seen: Record<string, number>;
  since: Record<string, number>;
};
/**
 * 新旧两种会话格式统一成这个样子。
 * 旧格式一行是 { type: 'user' | 'assistant' | 'tool', message }；pi 是 { type: 'message', message: { role } }，第一行是文件头。
 */
type RecordView = {
  role: 'user' | 'assistant' | 'toolResult';
  timestamp: number;
  stopReason: string | null;
  usage: unknown;
  /** 这次回复实际用的模型：优先 responseModel（配成 auto 之类的路由名时，它才是真正应答的模型），没有再用 model。 */
  model: string | null;
};
/** 会话文件最后一条记录的摘要，用来判断上一轮怎么结束的。offset 是已读到的字节数。 */
type Tail = { offset: number; lastType: RecordView['role'] | null; lastStopReason: string | null };
type Status = { phase: Phase; action: string; at: number };

export type BoardSession = {
  id: string;
  project: string;
  title: string;
  phase: Phase;
  action: string;
  updatedAt: string;
};

/** 某一天某个模型的 token 和响应次数；响应次数是带用量记录的模型调用次数（一次回复里多轮工具调用记多次）。 */
export type BoardModel = { model: string; tokens: number; responses: number };

/**
 * 某一天（本地日历，yyyy-MM-dd）的提问数和 token；看板的历史统计用。
 * models 是当天按模型的拆分，缺省表示这一天没有按模型的记录（加这项之前的日子，且会话文件已删）。
 */
export type BoardDay = { day: string; prompts: number; tokens: number; models?: BoardModel[] };

export type BoardPayload = {
  version: 1;
  name: string;
  bundleId: string;
  model: string;
  todayPrompts: number;
  monthPrompts: number;
  todayTokens: number;
  monthTokens: number;
  sessions: BoardSession[];
  /** 最近 HISTORY_DAYS 天里有记录的日子，从早到晚；删会话不回退，和今日 / 本月数字同一份账本。 */
  days: BoardDay[];
};

export class BoardTracker {
  readonly #sessionDirs: string[];
  readonly #ledgerFile: string;
  #ledger: Ledger | undefined;
  /** 账本是加按模型统计之前的旧文件：第一次同步前要对现存的会话文件补一次。 */
  #needsModelBackfill = false;
  readonly #tails = new Map<string, Tail>();
  /** 正在跑的会话。 */
  readonly #live = new Map<string, Status>();
  /** 本进程里跑完的会话最后怎么结束的；比读文件准（例如开跑前就失败的轮次不会写文件）。 */
  readonly #finished = new Map<string, Status>();
  #busy: Promise<void> = Promise.resolve();

  constructor(
    dataDir: string,
    private readonly catalog: CatalogStore,
  ) {
    this.#sessionDirs = [piSessionsDir(dataDir), legacySessionsDir(dataDir)];
    this.#ledgerFile = path.join(dataDir, 'board-usage.json');
  }

  runStarted(sessionId: string): void {
    this.#finished.delete(sessionId);
    this.#live.set(sessionId, { phase: 'running', action: '正在处理新任务', at: Date.now() });
  }

  /** 等用户点确认。看板靠这个信号显示「等待你」，不能只改动作文字。 */
  runWaiting(sessionId: string, title: string): void {
    const live = this.#live.get(sessionId);
    if (!live) return;
    live.phase = 'waiting';
    live.action = `等待确认：${title}`;
    live.at = Date.now();
  }

  /** 确认（允许或拒绝）已经回到模型，本轮继续。 */
  runResumed(sessionId: string): void {
    const live = this.#live.get(sessionId);
    if (!live) return;
    live.phase = 'running';
    live.action = '已确认，继续处理';
    live.at = Date.now();
  }

  runAction(sessionId: string, action: string): void {
    const live = this.#live.get(sessionId);
    if (!live) return;
    // 有新的动作就说明不在等人了；确认回来后未必马上有工具事件，这里一并兜住。
    live.phase = 'running';
    live.action = action;
    live.at = Date.now();
  }

  runFinished(sessionId: string, outcome: 'completed' | 'cancelled' | 'failed', error?: string): void {
    this.#live.delete(sessionId);
    const action =
      outcome === 'completed' ? '本轮回复已结束' : outcome === 'cancelled' ? '本轮已停止' : `执行失败：${compact(error ?? '', 80)}`;
    this.#finished.set(sessionId, { phase: outcome === 'failed' ? 'failed' : 'idle', action, at: Date.now() });
  }

  /** 串行执行：两次轮询同时到达时，不会重复累计同一段字节。 */
  snapshot(): Promise<BoardPayload> {
    const run = this.#busy.then(() => this.#snapshot());
    this.#busy = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #snapshot(): Promise<BoardPayload> {
    const ledger = await this.#syncLedger();
    const now = Date.now();
    const sessions: BoardSession[] = [];
    const workspaces = new Map((await this.catalog.listWorkspaces()).map((item) => [item.id, item.path]));

    for (const session of await this.catalog.listSessions()) {
      if (sessions.length >= MAX_SESSIONS) break;
      // 归档的会话不上看板：用户已经把它从侧栏收起来了。
      if (session.archivedAt) continue;
      const live = this.#live.get(session.id);
      const updated = Date.parse(session.updatedAt);
      if (!live && !(now - updated <= RECENT_MS)) continue;

      let status = live ?? this.#finished.get(session.id);
      if (!status) {
        const tail = await this.#tail(session.id);
        // 建了但一句没问过的会话不上看板。
        if (!tail.lastType) continue;
        status = tailStatus(tail, updated);
      }
      sessions.push({
        id: session.id,
        project: session.workspaceId ? (workspaces.get(session.workspaceId) ?? '') : '自由对话',
        title: session.title,
        phase: status.phase,
        action: status.action,
        updatedAt: new Date(Math.max(updated, live?.at ?? 0)).toISOString(),
      });
    }

    const today = dayKey(now);
    const month = monthKey(now);
    return {
      version: 1,
      name: '小黑',
      bundleId: APP_BUNDLE_ID,
      model: currentModelId(),
      todayPrompts: ledger.prompts.day[today] ?? 0,
      monthPrompts: ledger.prompts.month[month] ?? 0,
      todayTokens: ledger.tokens.day[today] ?? 0,
      monthTokens: ledger.tokens.month[month] ?? 0,
      sessions,
      days: ledgerDays(ledger, now),
    };
  }

  /** 把各会话文件里还没计入的整行累进 board-usage.json；半行留到下次。 */
  async #syncLedger(): Promise<Ledger> {
    if (!this.#ledger) {
      const loaded = await readLedger(this.#ledgerFile);
      this.#ledger = loaded.ledger;
      this.#needsModelBackfill = loaded.legacy;
    }
    const ledger = this.#ledger;
    let moved = false;
    const files = (await Promise.all(this.#sessionDirs.map(jsonlFiles))).flat();
    const present = new Set(files);
    if (this.#needsModelBackfill) {
      // 必须在下面的增量累计之前：补的是游标 seen 之前那一段，游标之后的由增量累计一并带上模型。
      await backfillModels(ledger, files);
      this.#needsModelBackfill = false;
      moved = true;
    }
    for (const file of Object.keys(ledger.seen)) {
      if (!present.has(file)) {
        delete ledger.seen[file];
        delete ledger.since[file];
        moved = true;
      }
    }

    for (const file of files) {
      const offset = ledger.seen[file] ?? 0;
      const chunk = await readCompleteLines(file, offset);
      if (!chunk || (!chunk.reset && chunk.end === offset)) continue;
      if (chunk.reset) {
        // 文件被清空或重写：已累计的数字不回退，只把游标退到新长度。
        ledger.seen[file] = chunk.size;
        moved = true;
        continue;
      }
      if (chunk.createdAt !== undefined) ledger.since[file] = chunk.createdAt;
      const since = ledger.since[file] ?? 0;
      for (const record of chunk.records) {
        if (record.timestamp >= since) countRecord(ledger, record);
      }
      ledger.seen[file] = chunk.end;
      moved = true;
    }

    if (moved) {
      try {
        await writeJson(this.#ledgerFile, ledger);
      } catch (error) {
        console.warn('[board] 使用量统计写入失败', error);
      }
    }
    return ledger;
  }

  async #tail(sessionId: string): Promise<Tail> {
    // pi 格式的文件有就用它（旧记录第一次打开时已导入进去），没有再看旧格式。
    const [current, legacy] = this.#sessionDirs.map((dir) => path.join(dir, `${sessionId}.jsonl`));
    const file = (await stat(current).catch(() => undefined)) ? current : legacy;
    let tail = this.#tails.get(file);
    if (!tail) {
      tail = { offset: 0, lastType: null, lastStopReason: null };
      this.#tails.set(file, tail);
    }
    const chunk = await readCompleteLines(file, tail.offset);
    if (!chunk) {
      // 文件不存在：会话还没有记录。
      if (tail.offset > 0) Object.assign(tail, { offset: 0, lastType: null, lastStopReason: null });
      return tail;
    }
    if (chunk.reset) {
      Object.assign(tail, { offset: 0, lastType: null, lastStopReason: null });
      return this.#tail(sessionId);
    }
    for (const record of chunk.records) {
      tail.lastType = record.role;
      tail.lastStopReason = record.stopReason;
    }
    tail.offset = chunk.end;
    return tail;
  }
}

function tailStatus(tail: Tail, updated: number): Status {
  if (tail.lastType === 'assistant' && tail.lastStopReason === 'error') {
    return { phase: 'failed', action: '本轮执行失败', at: updated };
  }
  if (tail.lastType === 'assistant' && tail.lastStopReason === 'stop') {
    return { phase: 'idle', action: '本轮回复已结束', at: updated };
  }
  // 最后一条是提问或工具结果：上一轮被停止或进程退出了。
  return { phase: 'idle', action: '上轮未正常结束，等待新提问', at: updated };
}

type Chunk =
  | { reset: true; size: number }
  /** createdAt：这一段里有 pi 文件头时，头里的创建时间。 */
  | { reset: false; records: RecordView[]; end: number; size: number; createdAt?: number };

/**
 * 从 offset 读到文件末尾最后一个换行。文件不存在返回 undefined；文件变短返回 reset；
 * 没有新的整行时 records 为空、end 等于 offset。until 不为空时只读到这个字节为止（不含）。
 */
async function readCompleteLines(file: string, offset: number, until?: number): Promise<Chunk | undefined> {
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch {
    return undefined;
  }
  if (until !== undefined) size = Math.min(size, until);
  if (size < offset) return { reset: true, size };
  const nothing: Chunk = { reset: false, records: [], end: offset, size };
  if (size === offset) return nothing;

  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(size - offset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    const end = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (end < 0) return nothing;
    const records: RecordView[] = [];
    let createdAt: number | undefined;
    for (const line of buffer.subarray(0, end).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue; // 坏行跳过，不影响其余记录。
      }
      if (isRecord(value) && value.type === 'session' && typeof value.timestamp === 'string') {
        createdAt = Date.parse(value.timestamp) || undefined;
        continue;
      }
      const record = recordView(value);
      if (record) records.push(record);
    }
    return { reset: false, records, end: offset + end + 1, size, ...(createdAt === undefined ? {} : { createdAt }) };
  } finally {
    await handle.close();
  }
}

async function jsonlFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((name) => name.endsWith('.jsonl')).map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

/** 新旧格式的一行 → 统一视图。system、压缩摘要等其它条目返回 undefined。 */
export function recordView(value: unknown): RecordView | undefined {
  if (!isRecord(value) || !isRecord(value.message)) return undefined;
  const message = value.message;
  if (typeof message.timestamp !== 'number') return undefined;
  const role =
    value.type === 'message'
      ? message.role
      : value.type === 'user'
        ? 'user'
        : value.type === 'assistant'
          ? 'assistant'
          : value.type === 'tool'
            ? 'toolResult'
            : undefined;
  if (role !== 'user' && role !== 'assistant' && role !== 'toolResult') return undefined;
  return {
    role,
    timestamp: message.timestamp,
    stopReason: role === 'assistant' && typeof message.stopReason === 'string' ? message.stopReason : null,
    usage: message.usage,
    model: role === 'assistant' ? (modelName(message.responseModel) ?? modelName(message.model)) : null,
  };
}

function modelName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name ? name : null;
}

/** 一条 user 记录算一次提问；assistant 记录累计 token，同时记到它用的模型名下。 */
function countRecord(ledger: Ledger, record: RecordView): void {
  if (record.role === 'user') {
    bump(ledger.prompts, record.timestamp, 1);
  } else if (record.role === 'assistant') {
    const amount = usageTotal(record.usage);
    if (amount <= 0) return;
    bump(ledger.tokens, record.timestamp, amount);
    countModel(ledger.models, record, amount);
  }
}

/** 只记模型，不动提问和 token：账本已经累计过的那一段补模型时用。 */
function countModel(models: ModelCounters, record: RecordView, amount: number): void {
  if (!record.model) return;
  const day = (models[dayKey(record.timestamp)] ??= {});
  const entry = (day[record.model] ??= { tokens: 0, responses: 0 });
  entry.tokens += amount;
  entry.responses += 1;
}

/**
 * 旧账本（没有 models）补按模型的统计：把每个会话文件游标 seen 之前的整行再读一遍，只记模型，
 * 口径和增量累计一致（同样跳过比文件头创建时间早的导入消息）。已经删掉的会话文件无从补起，那几天只有合计、没有模型。
 */
async function backfillModels(ledger: Ledger, files: string[]): Promise<void> {
  for (const file of files) {
    const until = ledger.seen[file] ?? 0;
    if (until <= 0) continue;
    // 文件比游标还短说明被重写过，游标之前的内容已经对不上，不补。
    const info = await stat(file).catch(() => undefined);
    if (!info || info.size < until) continue;
    const chunk = await readCompleteLines(file, 0, until);
    if (!chunk || chunk.reset) continue;
    const since = chunk.createdAt ?? ledger.since[file] ?? 0;
    for (const record of chunk.records) {
      if (record.role !== 'assistant' || record.timestamp < since) continue;
      const amount = usageTotal(record.usage);
      if (amount > 0) countModel(ledger.models, record, amount);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function usageTotal(usage: unknown): number {
  if (!usage || typeof usage !== 'object') return 0;
  const record = usage as Record<string, unknown>;
  if (typeof record.totalTokens === 'number') return record.totalTokens;
  return ['input', 'output', 'cacheRead', 'cacheWrite'].reduce(
    (sum, key) => sum + (typeof record[key] === 'number' ? (record[key] as number) : 0),
    0,
  );
}

function bump(counters: Counters, ms: number, amount: number): void {
  const day = dayKey(ms);
  const month = monthKey(ms);
  counters.day[day] = (counters.day[day] ?? 0) + amount;
  counters.month[month] = (counters.month[month] ?? 0) + amount;
}

/** legacy 为 true：账本是加按模型统计之前写的，需要补一次（见 backfillModels）。 */
async function readLedger(file: string): Promise<{ ledger: Ledger; legacy: boolean }> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as Partial<Ledger>;
    return {
      ledger: {
        version: 1,
        prompts: { day: { ...value.prompts?.day }, month: { ...value.prompts?.month } },
        tokens: { day: { ...value.tokens?.day }, month: { ...value.tokens?.month } },
        models: cloneModels(value.models),
        seen: { ...value.seen },
        since: { ...value.since },
      },
      legacy: !isRecord(value.models),
    };
  } catch {
    // 不存在或损坏：从头回填。会话文件还在，数字能重新算出来（游标是空的，增量累计会把模型一起记上）。
    return {
      ledger: { version: 1, prompts: { day: {}, month: {} }, tokens: { day: {}, month: {} }, models: {}, seen: {}, since: {} },
      legacy: false,
    };
  }
}

/** 读盘时只留形状对的条目，坏条目丢掉，不让一条脏数据拖垮整个账本。 */
function cloneModels(value: unknown): ModelCounters {
  const result: ModelCounters = {};
  if (!isRecord(value)) return result;
  for (const [day, models] of Object.entries(value)) {
    if (!isRecord(models)) continue;
    const kept: Record<string, ModelCount> = {};
    for (const [model, count] of Object.entries(models)) {
      if (!isRecord(count) || typeof count.tokens !== 'number' || typeof count.responses !== 'number') continue;
      kept[model] = { tokens: count.tokens, responses: count.responses };
    }
    result[day] = kept;
  }
  return result;
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(value));
  await rename(temporary, file);
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function dayKey(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 账本里最近 HISTORY_DAYS 天（含今天）有记录的日子，按日期从早到晚；有按模型记录的日子带上 models（token 从多到少）。 */
export function ledgerDays(
  ledger: Pick<Ledger, 'prompts' | 'tokens'> & { models?: ModelCounters },
  now: number,
): BoardDay[] {
  const start = new Date(now);
  start.setDate(start.getDate() - (HISTORY_DAYS - 1));
  const first = dayKey(start.getTime());
  const keys = new Set([...Object.keys(ledger.prompts.day), ...Object.keys(ledger.tokens.day)]);
  return [...keys]
    .filter((key) => key >= first)
    .sort()
    .map((key) => {
      const models = Object.entries(ledger.models?.[key] ?? {})
        .map(([model, count]) => ({ model, tokens: count.tokens, responses: count.responses }))
        .sort((a, b) => b.tokens - a.tokens || b.responses - a.responses || a.model.localeCompare(b.model));
      return {
        day: key,
        prompts: ledger.prompts.day[key] ?? 0,
        tokens: ledger.tokens.day[key] ?? 0,
        ...(models.length > 0 ? { models } : {}),
      };
    });
}

function monthKey(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
}

function compact(text: string, max: number): string {
  const value = text.replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export type RunningBoardServer = { port: number; close(): Promise<void> };

/**
 * 只读接口单独占一个固定端口，不走桌面页面的 token：Agent Board 是另一个进程，拿不到 cookie。
 * 只绑 127.0.0.1，并校验 Host 头，防止网页借 DNS rebinding 读到会话标题。
 * 端口被占用（例如开着 npm run web）时不影响小黑本身，返回 undefined。
 */
export async function startBoardServer(options: {
  port: number;
  snapshot: () => Promise<BoardPayload>;
}): Promise<RunningBoardServer | undefined> {
  const server = createServer((req, res) => {
    void handle(req, res, options.snapshot).catch((error: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      else res.end();
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    console.warn(`[board] 看板接口没能监听 127.0.0.1:${options.port}，Agent Board 将显示「未运行」`, error);
    return undefined;
  }

  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  snapshot: () => Promise<BoardPayload>,
): Promise<void> {
  if (!hasSafeHost(req)) {
    sendJson(res, 403, { error: '拒绝未知来源' });
    return;
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname !== '/api/board') {
    sendJson(res, 404, { error: '找不到这个地址' });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: '只支持 GET' });
    return;
  }
  sendJson(res, 200, await snapshot());
}
