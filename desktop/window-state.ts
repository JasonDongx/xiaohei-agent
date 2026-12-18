// 窗口大小和位置的记忆：存在 userData/window-state.json，重启后回到上次的样子。
// 用同步 IO：文件只有几百字节，启动读一次、拖动停手后写一次，为它搭异步队列不划算，
// 而且关窗那一刻必须写完，同步写不会留半截文件。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { screen, type BrowserWindow, type Display, type Rectangle } from 'electron';

export type WindowKey = 'main' | 'browser';

/** 恢复出来的窗口状态。 */
export type RestoredWindow = {
  width: number;
  height: number;
  maximized: boolean;
  /** 上次的位置；记录缺失或已经不在任何屏幕上时没有，交给 Electron 居中。 */
  position?: { x: number; y: number };
};

export type WindowStates = {
  /** 上次的尺寸位置；没有记录、记录损坏或已经跑到屏幕外时返回 undefined。 */
  restore(key: WindowKey, minimum: { width: number; height: number }): RestoredWindow | undefined;
  /** 跟着窗口的 resize / move / close 自动记录。 */
  track(key: WindowKey, window: BrowserWindow): void;
};

type StoredWindow = Rectangle & { maximized?: boolean };
type StoredFile = Partial<Record<WindowKey, StoredWindow>>;

/** 至少要露出这么多宽和高，位置才算还能用——拔掉外接屏后窗口不至于跑到看不见的地方。 */
const MIN_VISIBLE = 120;
/** 拖动窗口会连着发 move/resize，停下来再写盘。 */
const WRITE_DELAY_MS = 400;

export function loadWindowStates(file: string): WindowStates {
  const stored = readStored(file);

  const write = (): void => {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      const data = { version: 1, ...stored };
      writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, file);
    } catch (error) {
      // 记不住尺寸不该影响用，写失败就当没记。
      console.warn('[window-state] 窗口尺寸保存失败', error);
    }
  };

  const remember = (key: WindowKey, window: BrowserWindow): void => {
    if (window.isDestroyed()) return;
    // 最大化/最小化时 getBounds 是当前状态的尺寸，正常尺寸要问 getNormalBounds。
    const bounds = window.isMaximized() || window.isMinimized() ? window.getNormalBounds() : window.getBounds();
    stored[key] = { ...bounds, maximized: window.isMaximized() };
    write();
  };

  return {
    restore: (key, minimum) => {
      const state = stored[key];
      if (!state) return undefined;
      const width = Math.max(Math.round(state.width), minimum.width);
      const height = Math.max(Math.round(state.height), minimum.height);
      if (!Number.isFinite(width) || !Number.isFinite(height)) return undefined;
      const maximized = state.maximized === true;
      const x = Math.round(state.x);
      const y = Math.round(state.y);
      const visible = Number.isFinite(x) && Number.isFinite(y) && onScreen({ x, y, width, height });
      return visible ? { width, height, maximized, position: { x, y } } : { width, height, maximized };
    },

    track: (key, window) => {
      let timer: NodeJS.Timeout | undefined;
      const save = (): void => {
        if (timer) clearTimeout(timer);
        timer = undefined;
        remember(key, window);
      };
      const schedule = (): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(save, WRITE_DELAY_MS);
        // 不因为等这一次写盘而拖住退出。
        timer.unref();
      };
      window.on('resize', schedule);
      window.on('move', schedule);
      window.on('maximize', schedule);
      window.on('unmaximize', schedule);
      // 关窗时补最后一次：拖到一半就关掉也不会丢掉最新的位置。
      window.on('close', save);
    },
  };
}

function onScreen(bounds: Rectangle): boolean {
  let displays: Display[];
  try {
    displays = screen.getAllDisplays();
  } catch {
    // ready 之前拿不到 screen，这时就当位置不可用，只恢复尺寸。
    return false;
  }
  return displays.some(({ workArea }) => {
    const overlapX = Math.min(bounds.x + bounds.width, workArea.x + workArea.width) - Math.max(bounds.x, workArea.x);
    const overlapY = Math.min(bounds.y + bounds.height, workArea.y + workArea.height) - Math.max(bounds.y, workArea.y);
    return overlapX >= MIN_VISIBLE && overlapY >= MIN_VISIBLE;
  });
}

function readStored(file: string): StoredFile {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return {};
  }

  const result: StoredFile = {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // 文件坏了就当没记录，不让启动失败。
    return result;
  }
  if (!isRecord(value)) return result;

  // 文件是自己写的，仍按字段校验：坏掉的项丢掉。
  for (const key of ['main', 'browser'] as const) {
    const raw = value[key];
    if (!isRecord(raw)) continue;
    const { x, y, width, height } = raw;
    if (!isSize(width) || !isSize(height) || !isFiniteNumber(x) || !isFiniteNumber(y)) continue;
    result[key] = { x, y, width, height, maximized: raw.maximized === true };
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isSize(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}
