import type { HostEvent } from '../../../src/desktop/protocol.ts';

/** 事件到达时带的附加信息。 */
export type RunEventMeta = {
  /**
   * 这条是接管一个已经在跑的任务时补发的积压，不是刚发生的。
   * 调用方据此别再弹通知、别再让 Dock 跳：那些确认和结果用户早就该看到了。
   */
  backlog: boolean;
};

/**
 * 跟完一个运行：finished 是看到了它的结局（做完、失败、被停）；
 * lost 是事件流接不回去了（Host 里已经没有这个运行），不知道结局，调用方该去读 Host 落盘的会话。
 */
export type RunFollow = 'finished' | 'lost';

/** follow 收尾时能不能清 runs 表里这个会话的占位：只清这次 follow 自己占的那一格，不动中途接回来的运行。 */
export function ownsRunSlot(current: { runId: string | null } | undefined, followedRunId: string | null): boolean {
  return current !== undefined && current.runId === followedRunId;
}

/** 响应不是 2xx 时抛这个。status 用来区分「运行已经结束」（404）和别的错误。 */
export class RunHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'RunHttpError';
  }
}

export type FollowOptions = {
  signal?: AbortSignal;
  /** 接管已经在跑的任务：第一次连上时补发的积压带 backlog 标记。断线重连补的是用户没看过的，不带。 */
  quiet?: boolean;
  /** 断线后最长重连多久，超过就报错。 */
  reconnectWithinMs?: number;
  /** 多久没收到任何字节（含服务端 15 秒一次的心跳）就当连接已死，主动断开重连。 */
  idleTimeoutMs?: number;
  /** 第几次重连前等多久。默认从 0.5 秒起倍增，最多 3 秒。 */
  backoffMs?: (attempt: number) => number;
};

const DEFAULT_RECONNECT_MS = 90_000;
/** 服务端每 15 秒发一次心跳；三次都没来就认为连接断了。手机切网络常常连 RST 都不给，read 会一直挂着。 */
const DEFAULT_IDLE_MS = 45_000;

const TERMINAL: ReadonlySet<HostEvent['type']> = new Set(['run.completed', 'run.failed', 'run.cancelled']);

/**
 * 跟一个运行的事件流，断线按序号接回。
 *
 * first 开第一条连接（提问的 POST，或者接管时的 GET）；它失败就直接抛，不替调用方重发提问。
 * resume 在断线后按上次看到的序号重新接入。事件按序号去重，补发重复了也只处理一次。
 */
export async function followRunEvents(
  first: () => Promise<Response>,
  resume: (runId: string, after: number) => Promise<Response>,
  onEvent: (event: HostEvent, meta: RunEventMeta) => void,
  options: FollowOptions = {},
): Promise<RunFollow> {
  const { signal, reconnectWithinMs = DEFAULT_RECONNECT_MS, idleTimeoutMs = DEFAULT_IDLE_MS } = options;
  const backoff = options.backoffMs ?? defaultBackoff;
  const cursor: Cursor = { after: 0, runId: '', finished: false };

  let response = await first();
  let quiet = options.quiet ?? false;
  for (;;) {
    await readEvents(response, cursor, onEvent, quiet, idleTimeoutMs);
    quiet = false;
    if (signal?.aborted) throw signal.reason ?? new DOMException('已取消', 'AbortError');
    if (cursor.finished) return 'finished';
    // 连接断了、或者被对端关了，可结局还没看到：运行大概率还在跑，按序号接回去。
    if (!cursor.runId) throw new Error('和小黑的连接断开了');

    const deadline = Date.now() + reconnectWithinMs;
    for (let attempt = 0; ; attempt++) {
      await sleep(backoff(attempt), signal);
      try {
        response = await resume(cursor.runId, cursor.after);
        break;
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof RunHttpError) {
          // Host 里已经没有这个运行了（收尾太久、或者 Host 重启过）。
          if (error.status === 404) return 'lost';
          // 反向代理暂时连不上后端之类的，和断网一样等一等。别的错误重试也没用。
          if (error.status < 500) throw error;
        }
        if (Date.now() >= deadline) throw new Error('和小黑的连接断了，任务可能还在电脑上继续跑');
      }
    }
  }
}

type Cursor = {
  /** 已经处理到的最大序号。 */
  after: number;
  runId: string;
  finished: boolean;
};

/** 读一条连接直到它结束或断掉。正常结束和异常断开对调用方没区别：看游标和 finished 决定要不要重连。 */
async function readEvents(
  response: Response,
  cursor: Cursor,
  onEvent: (event: HostEvent, meta: RunEventMeta) => void,
  quiet: boolean,
  idleTimeoutMs: number,
): Promise<void> {
  if (!response.body) throw new Error('浏览器没有返回流式响应');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let idle: ReturnType<typeof setTimeout> | undefined;
  try {
    for (;;) {
      clearTimeout(idle);
      // cancel 会让挂着的 read 以 done 返回，下面按「连接结束」处理。
      idle = setTimeout(() => void reader.cancel().catch(() => undefined), idleTimeoutMs);
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        return;
      }
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) handleFrame(frame, cursor, onEvent, quiet);
    }
  } finally {
    clearTimeout(idle);
  }
}

function handleFrame(
  frame: string,
  cursor: Cursor,
  onEvent: (event: HostEvent, meta: RunEventMeta) => void,
  quiet: boolean,
): void {
  let name = '';
  let id = Number.NaN;
  const data: string[] = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    else if (line.startsWith('id:')) id = Number(line.slice(3).trim());
    else if (line.startsWith('event:')) name = line.slice(6).trim();
  }
  // 心跳是纯注释帧，没有 data。
  if (data.length === 0) return;
  if (Number.isFinite(id)) {
    if (id <= cursor.after) return;
    cursor.after = id;
  }
  const event = JSON.parse(data.join('\n')) as HostEvent;
  if (event.type === 'run.started') cursor.runId = event.runId;
  if (TERMINAL.has(event.type)) cursor.finished = true;
  onEvent(event, { backlog: quiet && name === 'backlog' });
}

function defaultBackoff(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 3000);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('已取消', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('已取消', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
