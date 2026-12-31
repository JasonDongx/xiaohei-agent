// 会话时间线缓存：切会话时同一份 JSONL 会被「读对话」和「右栏上下文」各打开一次，
// 文件没变就直接复用上次解析出来的结果，不用每次切换都重读整份记录。
// 正在跑的会话会不停追加，按修改时间 + 文件大小判断变了没有，变了就重新解析。
import { stat } from 'node:fs/promises';
import { chatSessionFile, openChatSession } from './chat-sessions.ts';
import { contextBreakdown } from './context-breakdown.ts';
import type { ContextBreakdownView, TimelineItem } from './protocol.ts';
import { entriesToTimeline } from './views.ts';

/** 最多留这么多个会话的解析结果：切会话有缓存，但一直开着应用也不能把内存撑大。 */
const CACHE_LIMIT = 4;

type CachedTimeline = {
  /** 修改时间 + 文件大小：变一个就重读。 */
  key: string;
  items: TimelineItem[];
  /** 右栏上下文分项：只留算好的两个版本，原始分支条目算完就丢（记录里可能有大图和大输出）。 */
  breakdown: {
    workspace: ContextBreakdownView | null;
    general: ContextBreakdownView | null;
  };
};

type PendingRead = {
  key: string;
  promise: Promise<CachedTimeline>;
};

export class SessionTimelineCache {
  readonly #cache = new Map<string, CachedTimeline>();
  /** 同一个文件正在解析时，并发的请求（对话 + 右栏上下文）共用一次解析。 */
  readonly #pending = new Map<string, PendingRead>();

  constructor(
    private readonly dataDir: string,
    private readonly limit = CACHE_LIMIT,
  ) {}

  /**
   * 会话的时间线条目。记录文件没变就复用上次解析的结果；
   * 还没落盘的新会话（或旧格式待导入）照常打开，这次不缓存。
   */
  async read(sessionId: string, cwd: string): Promise<TimelineItem[]> {
    return (await this.#snapshot(sessionId, cwd)).items;
  }

  /** 右栏上下文分项。和 read 共用同一次解析。 */
  async breakdown(sessionId: string, cwd: string, hasWorkspace: boolean): Promise<ContextBreakdownView | null> {
    const snapshot = await this.#snapshot(sessionId, cwd);
    return hasWorkspace ? snapshot.breakdown.workspace : snapshot.breakdown.general;
  }

  /** 会话删了，缓存也跟着清掉。 */
  forget(sessionId: string): void {
    this.#cache.delete(sessionId);
  }

  async #snapshot(sessionId: string, cwd: string): Promise<CachedTimeline> {
    const key = await fileKey(this.dataDir, sessionId);
    const cached = this.#cache.get(sessionId);
    if (key !== undefined && cached?.key === key) {
      // 刚用过就挪到最新：超上限时淘汰的是最久没打开的那个会话。
      this.#cache.delete(sessionId);
      this.#cache.set(sessionId, cached);
      return cached;
    }
    const pending = this.#pending.get(sessionId);
    if (key !== undefined && pending?.key === key) return pending.promise;
    const promise = this.#load(sessionId, cwd, key);
    if (key === undefined) return promise;
    this.#pending.set(sessionId, { key, promise });
    try {
      return await promise;
    } finally {
      if (this.#pending.get(sessionId)?.promise === promise) this.#pending.delete(sessionId);
    }
  }

  async #load(sessionId: string, cwd: string, key: string | undefined): Promise<CachedTimeline> {
    const manager = await openChatSession(this.dataDir, sessionId, cwd);
    const branch = manager.getBranch();
    const snapshot: CachedTimeline = {
      key: key ?? '',
      items: entriesToTimeline(branch),
      breakdown: {
        workspace: contextBreakdown(branch, true),
        general: contextBreakdown(branch, false),
      },
    };
    if (key !== undefined) this.#remember(sessionId, snapshot);
    return snapshot;
  }

  #remember(sessionId: string, snapshot: CachedTimeline): void {
    this.#cache.delete(sessionId);
    this.#cache.set(sessionId, snapshot);
    while (this.#cache.size > this.limit) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
  }
}

/** 记录文件的修改时间 + 大小；还没落盘时返回 undefined。 */
async function fileKey(dataDir: string, sessionId: string): Promise<string | undefined> {
  try {
    const info = await stat(chatSessionFile(dataDir, sessionId));
    return `${info.mtimeMs}:${info.size}`;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
