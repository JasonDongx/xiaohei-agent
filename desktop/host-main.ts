import { BoardTracker, DEFAULT_BOARD_PORT, startBoardServer, type RunningBoardServer } from '../src/desktop/board.ts';
import { CatalogStore } from '../src/desktop/catalog.ts';
import { noticeText } from '../src/desktop/schedule-notice.ts';
import { startDesktopServer, type RunningDesktopServer } from '../src/desktop/server.ts';
import type { BrowserBridge } from '../src/browser-tools.ts';
import type { Thumbnail, Thumbnailer } from '../src/desktop/thumbnail.ts';
import { HOST_ENV_KEYS } from '../src/model-config.ts';

type HostStartMessage = {
  type: 'start';
  dataDir: string;
  webRoot: string;
  token: string;
};

type BrowserRequestMessage = {
  type: 'browser-request';
  id: number;
  method: string;
  params: Record<string, unknown>;
  /** 操作哪个会话的浏览器卡片。 */
  sessionId: string;
};

type BrowserResultMessage = {
  type: 'browser-result';
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
};

/** 设置里改了模型配置。env 是完整的 XIAOHEI_* 集合，空字符串表示未配置。 */
type HostConfigMessage = { type: 'config'; env: Record<string, unknown> };

/** 主进程缩好的缩略图；缩不了 data 是 null。 */
type ThumbnailResultMessage = { type: 'thumbnail-result'; id: number; data: Uint8Array | null; mimeType?: string };

type HostMessage = HostStartMessage | BrowserResultMessage | ThumbnailResultMessage | HostConfigMessage | { type: 'shutdown' };

export type HostPort = {
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
};

/** 由引导壳（host.ts）在模块加载完之后交过来。 */
let parentPort: HostPort | undefined;

let server: RunningDesktopServer | undefined;
let boardServer: RunningBoardServer | undefined;
let starting = false;

const BROWSER_TIMEOUT_MS = 45_000;
const pendingBrowserCalls = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
>();
let nextBrowserId = 1;

const browserBridge: BrowserBridge = {
  call(method, params, sessionId) {
    return new Promise((resolve, reject) => {
      const id = nextBrowserId++;
      const timer = setTimeout(() => {
        pendingBrowserCalls.delete(id);
        reject(new Error(`浏览器操作超时：${method}`));
      }, BROWSER_TIMEOUT_MS);
      pendingBrowserCalls.set(id, { resolve, reject, timer });
      const message: BrowserRequestMessage = { type: 'browser-request', id, method, params, sessionId };
      parentPort!.postMessage(message);
    });
  },
};

const THUMBNAIL_TIMEOUT_MS = 10_000;
const pendingThumbnails = new Map<number, { resolve: (thumbnail: Thumbnail | null) => void; timer: ReturnType<typeof setTimeout> }>();
let nextThumbnailId = 1;

/**
 * 让主进程把图缩成缩略图（nativeImage 只在主进程里能用）。永远不抛错：缩不了、超时都回 null，
 * 调用方改发原图，只是多费点流量。
 */
const requestThumbnail: Thumbnailer = (image) =>
  new Promise((resolve) => {
    const id = nextThumbnailId++;
    const timer = setTimeout(() => {
      pendingThumbnails.delete(id);
      resolve(null);
    }, THUMBNAIL_TIMEOUT_MS);
    pendingThumbnails.set(id, { resolve, timer });
    parentPort!.postMessage({ type: 'thumbnail-request', id, data: new Uint8Array(image) });
  });

/**
 * 引导壳把端口交过来：接管消息，并把壳加载期间攒下的消息补处理一遍
 * （主进程收到 starting 会立刻回 start，那条消息到的时候重模块还没加载完）。
 */
export function attachHost(port: HostPort, queued: unknown[]): void {
  parentPort = port;
  port.on('message', (event) => {
    void handleMessage(event.data as HostMessage);
  });
  for (const message of queued) void handleMessage(message as HostMessage);
  port.postMessage({ type: 'timing', label: 'modules-loaded' });
}

async function handleMessage(message: HostMessage): Promise<void> {
  if (message.type === 'thumbnail-result') {
    const pending = pendingThumbnails.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingThumbnails.delete(message.id);
    const mimeType = message.mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
    pending.resolve(message.data ? { data: Buffer.from(message.data), mimeType } : null);
    return;
  }

  if (message.type === 'browser-result') {
    const pending = pendingBrowserCalls.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingBrowserCalls.delete(message.id);
    if (message.ok) pending.resolve(message.result);
    else pending.reject(new Error(message.error ?? '浏览器操作失败'));
    return;
  }

  if (message.type === 'config') {
    applyHostEnv(message.env);
    return;
  }

  if (message.type === 'start') {
    if (starting || server) return;
    starting = true;
    try {
      const board = new BoardTracker(message.dataDir, new CatalogStore(message.dataDir));
      parentPort!.postMessage({ type: 'timing', label: 'server-begin' });
      server = await startDesktopServer({
        host: '127.0.0.1',
        port: 0,
        dataDir: message.dataDir,
        webRoot: message.webRoot,
        token: message.token,
        browser: browserBridge,
        thumbnail: requestThumbnail,
        board,
        // 定时任务有结果：交给主进程发系统通知（窗口关了、不在前台时用户也能看到）。
        onSchedulerNotice: (notice) => parentPort!.postMessage({ type: 'schedule-notice', notice: noticeText(notice) }),
      });
      parentPort!.postMessage({ type: 'ready', port: server.port });
      // 旧账本第一次要补一遍按模型的统计（本机约 0.8 秒），先做完再对外提供接口，
      // 免得看板第一次轮询（超时 0.8 秒）超时、卡片闪成「未运行」。
      await board.snapshot().catch((error: unknown) => console.warn('[board] 预热失败', error));
      parentPort!.postMessage({ type: 'timing', label: 'board-warm' });
      // 看板接口起不来（端口被占）不影响小黑本身。
      boardServer = await startBoardServer({ port: boardPort(), snapshot: () => board.snapshot() });
      if (boardServer) console.log(`Agent Board 只读接口 http://127.0.0.1:${boardServer.port}/api/board`);
      parentPort!.postMessage({ type: 'timing', label: 'board-server' });
    } catch (error) {
      parentPort!.postMessage({ type: 'fatal', error: errorText(error) });
      process.exitCode = 1;
    } finally {
      starting = false;
    }
    return;
  }

  if (message.type === 'shutdown') {
    for (const pending of pendingBrowserCalls.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('应用正在退出'));
    }
    pendingBrowserCalls.clear();
    for (const pending of pendingThumbnails.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    pendingThumbnails.clear();
    try {
      await boardServer?.close();
      await server?.close();
      parentPort!.postMessage({ type: 'shutdown-complete' });
      process.exit(0);
    } catch (error) {
      parentPort!.postMessage({ type: 'fatal', error: errorText(error) });
      process.exit(1);
    }
  }
}

/** 只认主进程注入的这几个键；provider 每次请求都从 process.env 读，改完下一次请求生效。 */
function applyHostEnv(env: Record<string, unknown>): void {
  for (const key of HOST_ENV_KEYS) {
    const value = env[key];
    if (typeof value === 'string' && value.trim()) process.env[key] = value;
    else delete process.env[key];
  }
}

function boardPort(): number {
  const value = Number(process.env.XIAOHEI_BOARD_PORT);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : DEFAULT_BOARD_PORT;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
