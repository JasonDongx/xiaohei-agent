// 贴图 / 便签：把一块截图（或一段 OCR 文字）钉在屏幕上。
//
// 每张贴图是一个独立的 frameless + transparent + alwaysOnTop 窗口，自己拖、自己缩放，
// 不参与主窗口的布局。窗口大小和位置都由渲染层通过增量告诉主进程，避免透明窗口在 Windows 上
// 用系统边框缩放时闪黑边。
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import {
  BrowserWindow,
  ClipboardItem,
  clipboard,
  ipcMain,
  screen,
  session,
  type Rectangle,
  type WebContents,
} from 'electron';
import type { CaptureOcrEngine, PinInit } from '../src/desktop/protocol.ts';
import type { OcrService } from './ocr.ts';

export const PIN_PARTITION = 'persist:xiaohei-pin';

const MIN_WIDTH = 120;
const MIN_HEIGHT = 90;
/** 便签的默认大小：选区太小时用这个。 */
const NOTE_WIDTH = 340;
const NOTE_HEIGHT = 240;

/**
 * 移动 / 缩放都只写「记录里的逻辑大小」，**不从系统读回大小再写回去**：
 * 175% 这类缩放下，Electron 每次把读回来的 DIP 大小换算成物理像素都会向上取整一点点，
 * 拖动时一帧写一次，贴图就会越拖越大（实测每帧涨 1px，拖 100px 能涨 10px）。
 * 位置照旧读系统的（位置没有这个问题），大小一律用记录里的。
 */
function place(record: PinRecord, next: { x?: number; y?: number; width?: number; height?: number }): void {
  const current = record.window.getBounds();
  const width = next.width ?? record.size.width;
  const height = next.height ?? record.size.height;
  record.size = { width, height };
  record.window.setBounds({
    x: Math.round(next.x ?? current.x),
    y: Math.round(next.y ?? current.y),
    width,
    height,
  });
}

type PinRecord = {
  id: number;
  kind: 'image' | 'note';
  window: BrowserWindow;
  png?: Buffer;
  /** 图片的原始物理像素大小：滚轮放大到 1:1 就停在这。 */
  natural?: { width: number; height: number };
  text?: string;
  onTop: boolean;
  opacity: number;
  /** 当前内容区的逻辑大小（DIP）。拖动、缩放都以它为准，见 place()。 */
  size: { width: number; height: number };
  /** 初始大小（DIP）：拖右下角最多放大到它的 4 倍。 */
  baseSize: { width: number; height: number };
  /** 滚轮放大的上限（DIP）：图片是 1:1 原始像素，再大就糊了；便签和初始大小一样。 */
  zoomMax: { width: number; height: number };
};

export type PinManager = {
  /** 把一块截图贴到屏幕上，返回贴图 id。 */
  createImage(png: Buffer, bounds: Rectangle, natural: { width: number; height: number }): number;
  /** 把一段文字贴成可编辑的便签。 */
  createNote(text: string, bounds: Rectangle): number;
  /** 所有贴图窗口（截图前要把它们一起藏起来）。 */
  windows(): BrowserWindow[];
  dispose(): void;
};

export type PinManagerOptions = {
  origin: string;
  token: string;
  preload: string;
  /** 存图 / 存文字的目录。 */
  saveDir: string;
  ocr: OcrService;
  /** 贴图上点 OCR 时用哪个引擎。 */
  ocrEngine: () => CaptureOcrEngine;
};

export function createPinManager(options: PinManagerOptions): PinManager {
  const pins = new Map<number, PinRecord>();
  let nextId = 1;

  /** on 和 handle 两种事件都要能用，所以只要求有 sender。 */
  function recordFor(event: { sender: WebContents }): PinRecord | undefined {
    for (const record of pins.values()) {
      if (!record.window.isDestroyed() && record.window.webContents.id === event.sender.id) return record;
    }
    return undefined;
  }

  function create(kind: PinRecord['kind'], bounds: Rectangle, payload: Partial<PinRecord>): number {
    const id = nextId++;
    const window = new BrowserWindow({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(MIN_WIDTH, Math.round(bounds.width)),
      height: Math.max(MIN_HEIGHT, Math.round(bounds.height)),
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      // 拖动和缩放都自己来：系统的边框在透明窗口上会闪。
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      webPreferences: {
        preload: options.preload,
        partition: PIN_PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    window.setAlwaysOnTop(true, 'floating');
    // 内容区要正好是选区大小：Windows 给无边框窗口留了一圈隐形边框，窗口矩形会比内容区大一圈。
    window.setContentSize(Math.max(MIN_WIDTH, Math.round(bounds.width)), Math.max(MIN_HEIGHT, Math.round(bounds.height)));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    void window.webContents.setVisualZoomLevelLimits(1, 1).catch(() => undefined);
    window.once('ready-to-show', () => {
      if (!window.isDestroyed()) window.showInactive();
    });

    const record: PinRecord = {
      id,
      kind,
      window,
      onTop: false,
      opacity: 1,
      size: { width: 0, height: 0 },
      baseSize: { width: 0, height: 0 },
      zoomMax: { width: 0, height: 0 },
      ...payload,
    };
    const initial = window.getBounds();
    record.size = { width: initial.width, height: initial.height };
    record.baseSize = { width: initial.width, height: initial.height };
    // natural 是物理像素，这里换算成 DIP 才能和窗口大小比。
    const scale = screen.getDisplayMatching(initial).scaleFactor || 1;
    record.zoomMax = record.natural
      ? { width: record.natural.width / scale, height: record.natural.height / scale }
      : { width: initial.width, height: initial.height };
    pins.set(id, record);
    window.on('closed', () => {
      if (pins.get(id) === record) pins.delete(id);
    });
    void session
      .fromPartition(PIN_PARTITION)
      .cookies.set({ url: options.origin, name: 'xiaohei_session', value: options.token, path: '/', httpOnly: true, sameSite: 'strict' })
      .then(() => window.loadURL(`${options.origin}/pin.html`))
      .catch(() => window.destroy());
    return id;
  }

  ipcMain.handle('pin:init', (event): PinInit => {
    const record = recordFor(event);
    if (!record) throw new Error('贴图已经关掉了');
    return {
      id: record.id,
      kind: record.kind,
      ...(record.png ? { png: new Uint8Array(record.png) } : {}),
      ...(record.kind === 'note' ? { text: record.text ?? '' } : {}),
      ...(record.natural ? { naturalWidth: record.natural.width, naturalHeight: record.natural.height } : {}),
      opacity: record.opacity,
      onTop: record.onTop,
    };
  });

  ipcMain.on('pin:move-by', (event, payload: unknown) => {
    const record = recordFor(event);
    const dx = numberOf(payload, 'dx');
    const dy = numberOf(payload, 'dy');
    if (!record || dx === null || dy === null) return;
    const current = record.window.getBounds();
    place(record, { x: current.x + dx, y: current.y + dy });
  });

  ipcMain.on('pin:resize-by', (event, payload: unknown) => {
    const record = recordFor(event);
    const dx = numberOf(payload, 'dx');
    const dy = numberOf(payload, 'dy');
    if (!record || dx === null || dy === null) return;
    const maxWidth = Math.max(record.baseSize.width * 4, record.size.width);
    const maxHeight = Math.max(record.baseSize.height * 4, record.size.height);
    let width = clamp(Math.round(record.size.width + dx), MIN_WIDTH, maxWidth);
    let height = clamp(Math.round(record.size.height + dy), MIN_HEIGHT, maxHeight);
    // 图片贴图保持原始比例：哪边拖得多就按哪边算，另一边跟着走，免得把图拉变形。
    if (record.natural) {
      const ratio = record.natural.width / record.natural.height;
      if (Math.abs(dx) >= Math.abs(dy)) height = clamp(Math.round(width / ratio), MIN_HEIGHT, maxHeight);
      else width = clamp(Math.round(height * ratio), MIN_WIDTH, maxWidth);
    }
    place(record, { width, height });
  });

  ipcMain.on('pin:zoom', (event, payload: unknown) => {
    const record = recordFor(event);
    const factor = numberOf(payload, 'factor');
    if (!record || factor === null || factor <= 0) return;
    // 图片最多放大到原始物理像素（1:1），再大就糊了。
    const maxWidth = Math.max(record.zoomMax.width, record.size.width);
    const maxHeight = Math.max(record.zoomMax.height, record.size.height);
    const width = clamp(Math.round(record.size.width * factor), MIN_WIDTH, maxWidth);
    const height = clamp(Math.round(record.size.height * factor), MIN_HEIGHT, maxHeight);
    // 以窗口中心为锚点缩放。
    const current = record.window.getBounds();
    const centerX = current.x + current.width / 2;
    const centerY = current.y + current.height / 2;
    place(record, { x: centerX - width / 2, y: centerY - height / 2, width, height });
  });

  ipcMain.on('pin:set-top', (event, payload: unknown) => {
    const record = recordFor(event);
    if (!record || !isRecord(payload)) return;
    record.onTop = Boolean(payload.onTop);
    // 普通置顶压在别的窗口上面；「最前」连全屏应用也盖住。
    record.window.setAlwaysOnTop(true, record.onTop ? 'screen-saver' : 'floating');
  });

  ipcMain.on('pin:set-opacity', (event, payload: unknown) => {
    const record = recordFor(event);
    const opacity = numberOf(payload, 'opacity');
    if (!record || opacity === null) return;
    record.opacity = clamp(opacity, 0.3, 1);
    record.window.setOpacity(record.opacity);
  });

  ipcMain.handle('pin:copy', async (event) => {
    const record = recordFor(event);
    if (!record) return false;
    if (record.kind === 'image' && record.png) {
      // Electron 45 的剪贴板是 W3C 那套异步接口：writeImage 没了，改成 write([ClipboardItem])。
      await clipboard.write([
        new ClipboardItem({ 'image/png': new Blob([new Uint8Array(record.png)], { type: 'image/png' }) }),
      ]);
      return true;
    }
    await clipboard.writeText(record.text ?? '');
    return true;
  });

  ipcMain.handle('pin:save', async (event) => {
    const record = recordFor(event);
    if (!record) return null;
    await mkdir(options.saveDir, { recursive: true });
    if (record.kind === 'image') {
      if (!record.png) return null;
      const file = path.join(options.saveDir, `小黑截图-${stamp()}.png`);
      await writeFile(file, record.png);
      return file;
    }
    const file = path.join(options.saveDir, `小黑便签-${stamp()}.txt`);
    await writeFile(file, record.text ?? '', 'utf8');
    return file;
  });

  ipcMain.on('pin:ocr', (event) => {
    const record = recordFor(event);
    const png = record?.png;
    if (!record || !png) return;
    void (async () => {
      try {
        // OCR 认原始像素：解成 RGBA 直接给，省掉一次 PNG 编解码。
        const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        const result = await options.ocr.recognize(
          { raw: data, width: info.width, height: info.height, png },
          options.ocrEngine(),
        );
        if (!record.window.isDestroyed()) record.window.webContents.send('pin:ocr-result', { ok: true, text: result.text });
      } catch (error) {
        if (!record.window.isDestroyed()) {
          record.window.webContents.send('pin:ocr-result', { ok: false, error: errorText(error) });
        }
      }
    })();
  });

  ipcMain.on('pin:set-text', (event, payload: unknown) => {
    const record = recordFor(event);
    if (!record || record.kind !== 'note' || !isRecord(payload)) return;
    if (typeof payload.text === 'string') record.text = payload.text;
  });

  ipcMain.on('pin:close', (event) => {
    const record = recordFor(event);
    if (record && !record.window.isDestroyed()) record.window.destroy();
  });

  return {
    createImage(png, bounds, natural) {
      return create('image', bounds, { png, natural });
    },
    createNote(text, bounds) {
      const size = {
        x: bounds.x,
        y: bounds.y,
        width: Math.max(bounds.width, NOTE_WIDTH),
        height: Math.max(bounds.height, NOTE_HEIGHT),
      };
      return create('note', size, { text });
    },
    windows() {
      return [...pins.values()].map((record) => record.window).filter((window) => !window.isDestroyed());
    },
    dispose() {
      for (const record of pins.values()) {
        if (!record.window.isDestroyed()) record.window.destroy();
      }
      pins.clear();
    },
  };
}

function numberOf(payload: unknown, key: string): number | null {
  if (!isRecord(payload)) return null;
  const value = Number(payload[key]);
  return Number.isFinite(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function stamp(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
