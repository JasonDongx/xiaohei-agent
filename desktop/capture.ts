// 截图：冻结画面 → 浮层里选区 → 自动识别窗口和控件 → 裁剪、分发。
//
// 抓屏用 node-screenshots（实测整屏 4K 约 62ms，Electron 自带的 desktopCapturer 要 570ms），
// 窗口矩形也来自它（1ms 拿到全部窗口和 z 序）；窗口里的控件靠 uia.ts 按需命中。
// 流程：快捷键 → 藏起小黑自己的窗口 → 抓屏 → 每屏一个浮层 → 选区 → 复制 / 保存 / 贴图 / OCR / 发给小黑。
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import {
  BrowserWindow,
  ClipboardItem,
  clipboard,
  globalShortcut,
  ipcMain,
  screen,
  session,
  type Display,
  type IpcMainInvokeEvent,
  type IpcMainEvent,
  type Rectangle,
} from 'electron';
import {
  CAPTURE_MARK_STROKE,
  type CaptureAction,
  type CaptureCandidate,
  type CaptureCommitResult,
  type CaptureFrame,
  type CaptureOcrEngine,
  type CaptureRect,
  type CaptureSettings,
  type CaptureShape,
  type CaptureStatus,
} from '../src/desktop/protocol.ts';
import type { OcrService } from './ocr.ts';
import type { PinManager } from './pin.ts';
import { createUiaHelper, type UiaHelper, type UiaNode } from './uia.ts';

export const CAPTURE_PARTITION = 'persist:xiaohei-capture';

type ScreenshotsModule = typeof import('node-screenshots');
type MonitorHandle = ReturnType<ScreenshotsModule['Monitor']['all']>[number];
type ImageHandle = ReturnType<MonitorHandle['captureImageSync']>;

type ScreenFrame = {
  display: Display;
  monitor: MonitorHandle;
  image: ImageHandle;
  png: Buffer;
  /** 浮层窗口的 CSS 像素大小。 */
  width: number;
  height: number;
  scaleFactor: number;
  /** 窗口矩形（物理像素），按 z 序从最上面往下排。id 是窗口句柄，控件识别要用。 */
  windows: { id: number; rect: Rectangle; label: string }[];
  window?: BrowserWindow;
};

export type CaptureHooks = {
  /** 抓屏前把小黑自己的窗口藏起来，返回恢复函数。 */
  hideOwnWindows(): () => void;
  /** 把一块图发给小黑主窗口。 */
  sendImageToMain(image: { data: string; mimeType: string; name: string }): void;
  /** 把一段文字填进小黑主窗口的输入框。 */
  sendTextToMain(text: string): void;
  onStatus(status: CaptureStatus): void;
};

export type CaptureAssistantOptions = {
  origin: string;
  token: string;
  preload: string;
  settingsFile: string;
  /** 放辅助脚本的目录（用户数据目录）。 */
  helperDir: string;
  /** 截图默认存到哪。 */
  saveDir: string;
  ocr: OcrService;
  pins: PinManager;
  hooks: CaptureHooks;
};

export type CaptureAssistant = {
  getStatus(): CaptureStatus;
  updateSettings(patch: unknown): Promise<CaptureStatus>;
  /** 开始截图（快捷键和设置页的按钮都走这里）。正在截图时再调一次等于取消。 */
  start(): void;
  dispose(): void;
};

const DEFAULT_SETTINGS: CaptureSettings = {
  enabled: true,
  shortcut: 'Alt+A',
  // 默认不藏小黑：截图应该像全局截图软件一样，在哪个页面都能截（包括小黑自己）。
  hideSelf: false,
  snap: true,
  ocrEngine: 'auto',
};
/** 旧版本的默认快捷键：设置文件里还是它的，说明没手动改过，跟着换成新的默认值。 */
const LEGACY_DEFAULT_SHORTCUT = 'CommandOrControl+Shift+A';

/** 窗口藏起来到真正抓屏之间等一小会儿：Windows 上刚 hide 的窗口还可能留在画面里。 */
const HIDE_SETTLE_MS = 70;
const MIN_WINDOW_SIZE = 80;
/** 窗口里只认这么大的块：侧边栏、内容区这类主要区域（占所在窗口的面积比）。 */
const MAIN_AREA_MIN_RATIO = 0.12;
/** 几乎占满整窗的容器不算主要区域：它和窗口本身是同一块。 */
const MAIN_AREA_MAX_RATIO = 0.95;
/** 一个窗口最多给几个主要区域：再多鼠标一动就换框，又变回「太灵敏」了。 */
const MAX_MAIN_AREAS = 3;
/** 一个窗口最多快照多少个控件。Chrome 整棵树约 480 个，够用。 */
const SNAPSHOT_MAX_NODES = 1200;
/** 浮层出现前最多等第一个窗口的快照多久：超时就先出浮层，快照在后台补。 */
const SNAPSHOT_FIRST_WAIT_MS = 800;
const ACTIONS: CaptureAction[] = ['copy', 'save', 'pin', 'ocr', 'send'];
/** 标注红框的颜色：浮层里画的是同一个红。 */
const MARK_COLOR = '#ff4d4f';
/** 一次最多带多少个红框：再多也画得下，只是没必要。 */
const MAX_SHAPES = 200;

export function startCaptureAssistant(options: CaptureAssistantOptions): CaptureAssistant {
  let settings: CaptureSettings = { ...DEFAULT_SETTINGS };
  let state: CaptureStatus['state'] = 'ready';
  let shortcutRegistered = false;
  let shortcutError: string | undefined;
  let lastError: string | undefined;
  let capturing = false;
  let frames: ScreenFrame[] = [];
  let restoreOwnWindows: (() => void) | undefined;
  /** 截图前在最前面的窗口：浮层关掉之后把焦点还给它，免得跳回小黑。 */
  let pendingForeground: Promise<{ hwnd: number; pid: number } | undefined> | undefined;
  /** 「发给小黑」这类动作本来就要把小黑拉到前面：别再把焦点还给原来的窗口。 */
  let keepForeground = false;
  let uia: UiaHelper | undefined;
  let screenshots: ScreenshotsModule | undefined;
  const framesByWebContents = new Map<number, ScreenFrame>();
  /** 窗口句柄 → 这个窗口的控件树快照（物理像素）。截图期间只读这份，不再问系统。 */
  const snapshots = new Map<number, UiaNode[]>();
  /** 已经试过快照的窗口：失败的也别反复问。 */
  const snapshotTried = new Set<number>();

  function loadScreenshots(): ScreenshotsModule {
    if (!screenshots) {
      const require = createRequire(import.meta.url);
      screenshots = require('node-screenshots') as ScreenshotsModule;
    }
    return screenshots;
  }

  function status(): CaptureStatus {
    const error = shortcutError ?? lastError;
    return {
      ...settings,
      state,
      shortcutRegistered,
      ocr: options.ocr.available(),
      ...(error ? { error } : {}),
    };
  }

  function publish(): void {
    options.hooks.onStatus(status());
  }

  function applyShortcut(): void {
    if (shortcutRegistered) {
      globalShortcut.unregister(settings.shortcut);
      shortcutRegistered = false;
    }
    shortcutError = undefined;
    if (!settings.enabled || state === 'unsupported') return;
    try {
      shortcutRegistered = globalShortcut.register(settings.shortcut, () => {
        if (capturing) finish();
        else start();
      });
      if (!shortcutRegistered) shortcutError = '这个快捷键被别的应用占用了，换一个再试';
    } catch (error) {
      shortcutRegistered = false;
      shortcutError = `快捷键注册失败：${errorText(error)}`;
    }
  }

  function cleanup(): void {
    for (const frame of frames) {
      if (frame.window && !frame.window.isDestroyed()) frame.window.destroy();
    }
    frames = [];
    framesByWebContents.clear();
    snapshots.clear();
    snapshotTried.clear();
    restoreOwnWindows?.();
    restoreOwnWindows = undefined;
    // 浮层没了之后把焦点还给截图前那个窗口（贴图是 showInactive，不抢焦点）。
    if (!keepForeground) {
      const pending = pendingForeground;
      void pending
        ?.then((target) => (target ? uia?.focus(target.hwnd) : undefined))
        .catch(() => undefined);
    }
    pendingForeground = undefined;
    keepForeground = false;
    capturing = false;
  }

  function finish(): void {
    cleanup();
    if (state !== 'unsupported') state = settings.enabled ? 'ready' : 'off';
    publish();
  }

  function start(): void {
    if (capturing || state === 'unsupported') return;
    capturing = true;
    state = 'capturing';
    lastError = undefined;
    publish();
    void begin();
  }

  async function begin(): Promise<void> {
    let restore: (() => void) | undefined;
    try {
      // 控件树助手先拉起来：它启动要几百毫秒，和藏窗口、抓屏并行跑。
      uia ??= createUiaHelper({ dir: options.helperDir });
      uia?.warmup();
      // 顺手记下现在在最前面的窗口，截完还回去。
      pendingForeground = uia?.foreground().catch(() => undefined);
      restore = settings.hideSelf ? options.hooks.hideOwnWindows() : () => undefined;
      await sleep(HIDE_SETTLE_MS);
      const captured = captureDisplays();
      if (captured.length === 0) throw new Error('没有找到能截图的屏幕');
      restoreOwnWindows = restore;
      restore = undefined;
      frames = captured;
      // 控件树要在浮层出现之前取：浮层一盖上来，系统就只看得见浮层自己了。
      await prepareSnapshots();
      for (const frame of frames) openOverlay(frame);
      // 其余窗口的控件树在后台慢慢补，鼠标移过去时就能用上。
      void fillSnapshots();
      const cursor = screen.getCursorScreenPoint();
      const nearest = screen.getDisplayNearestPoint(cursor).id;
      (frames.find((frame) => frame.display.id === nearest) ?? frames[0])?.window?.focus();
    } catch (error) {
      // 失败也要把藏起来的窗口放回去，别把小黑弄丢了。
      restore?.();
      cleanup();
      state = 'failed';
      lastError = errorText(error);
      publish();
    }
  }

  function captureDisplays(): ScreenFrame[] {
    const { Monitor, Window } = loadScreenshots();
    const monitors = Monitor.all();
    // 自己的窗口也是可以截的（用户可能就是想截小黑）：只把「藏起来的」排除掉，
    // 也就是截图浮层、隐藏的主窗口这类不会出现在画面里的东西。
    const hiddenOwn = new Set<number>();
    for (const item of BrowserWindow.getAllWindows()) {
      if (item.isDestroyed() || item.isVisible()) continue;
      const handle = item.getNativeWindowHandle();
      hiddenOwn.add(handle.length >= 8 ? Number(handle.readBigUInt64LE(0)) : handle.readUInt32LE(0));
    }
    const windows = Window.all()
      .filter((item) => !item.isMinimized() && !hiddenOwn.has(item.id()))
      .map((item) => ({
        id: item.id(),
        rect: { x: item.x(), y: item.y(), width: item.width(), height: item.height() },
        z: item.z(),
        label: item.title() || item.appName(),
      }))
      .filter((item) => item.rect.width >= MIN_WINDOW_SIZE && item.rect.height >= MIN_WINDOW_SIZE)
      .sort((a, b) => b.z - a.z);

    const captured: ScreenFrame[] = [];
    for (const display of screen.getAllDisplays()) {
      const monitor = matchMonitor(monitors, display);
      if (!monitor) continue;
      const image = monitor.captureImageSync();
      captured.push({
        display,
        monitor,
        image,
        png: image.toPngSync(true),
        width: display.bounds.width,
        height: display.bounds.height,
        scaleFactor: display.scaleFactor || 1,
        windows: windows.map((item) => ({ id: item.id, rect: item.rect, label: item.label })),
      });
    }
    return captured;
  }

  function openOverlay(frame: ScreenFrame): void {
    const { bounds } = frame.display;
    const window = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: true,
      enableLargerThanScreen: true,
      webPreferences: {
        preload: options.preload,
        partition: CAPTURE_PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    window.setAlwaysOnTop(true, 'screen-saver');
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // 浮层上的坐标要一比一对上截图，页面缩放必须锁死。
    void window.webContents.setVisualZoomLevelLimits(1, 1).catch(() => undefined);
    window.once('ready-to-show', () => {
      if (!window.isDestroyed()) window.show();
    });
    frame.window = window;
    // 窗口销毁后 webContents 就不能再碰了（会抛 Object has been destroyed），id 先存下来。
    const webContentsId = window.webContents.id;
    framesByWebContents.set(webContentsId, frame);
    window.on('closed', () => framesByWebContents.delete(webContentsId));
    void session
      .fromPartition(CAPTURE_PARTITION)
      .cookies.set({ url: options.origin, name: 'xiaohei_session', value: options.token, path: '/', httpOnly: true, sameSite: 'strict' })
      .then(() => window.loadURL(`${options.origin}/capture.html`))
      .catch((error: unknown) => {
        lastError = errorText(error);
        finish();
      });
  }

  function frameFor(event: IpcMainEvent | IpcMainInvokeEvent): ScreenFrame | undefined {
    return framesByWebContents.get(event.sender.id);
  }

  function send(frame: ScreenFrame, channel: string, payload: unknown): void {
    if (frame.window && !frame.window.isDestroyed()) frame.window.webContents.send(channel, payload);
  }

  /** 所有屏幕上的窗口，去重后按 z 序从最上面往下排。 */
  function orderedWindows(): { id: number; rect: Rectangle; label: string }[] {
    const seen = new Set<number>();
    const list: { id: number; rect: Rectangle; label: string }[] = [];
    for (const frame of frames) {
      for (const item of frame.windows) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        list.push(item);
      }
    }
    return list;
  }

  /** 光标现在的物理像素坐标（窗口矩形是物理像素，Electron 给的是 CSS 像素）。 */
  function cursorPhysical(): { x: number; y: number } {
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    const frame = frames.find((item) => item.display.id === display.id) ?? frames[0];
    if (!frame) return { x: cursor.x, y: cursor.y };
    const scale = frame.scaleFactor;
    return {
      x: frame.monitor.x() + (cursor.x - frame.display.bounds.x) * scale,
      y: frame.monitor.y() + (cursor.y - frame.display.bounds.y) * scale,
    };
  }

  function snapshotWindow(target: { id: number }): Promise<void> {
    if (!uia || snapshotTried.has(target.id)) return Promise.resolve();
    snapshotTried.add(target.id);
    const exclude = frames.map((frame) => ({
      x: frame.monitor.x(),
      y: frame.monitor.y(),
      width: frame.image.width,
      height: frame.image.height,
    }));
    return uia
      .snapshotWindow(target.id, {
        // 不藏自己的窗口时不过滤 pid：小黑自己的控件也要能框选。
        ...(settings.hideSelf ? { ownPid: process.pid } : {}),
        exclude,
        max: SNAPSHOT_MAX_NODES,
      })
      .then((nodes) => {
        if (nodes.length > 0) snapshots.set(target.id, nodes);
      })
      .catch(() => undefined);
  }

  /** 浮层出现前：先把光标下面那个窗口的控件树拿到手，别让用户等太久。 */
  async function prepareSnapshots(): Promise<void> {
    snapshots.clear();
    snapshotTried.clear();
    if (!settings.snap) return;
    uia ??= createUiaHelper({ dir: options.helperDir });
    if (!uia) return;
    const point = cursorPhysical();
    const ordered = orderedWindows();
    const first = ordered.find((item) => contains(item.rect, point.x, point.y)) ?? ordered[0];
    if (!first) return;
    await Promise.race([snapshotWindow(first), sleep(SNAPSHOT_FIRST_WAIT_MS)]);
  }

  /** 其余窗口的控件树在后台补齐；截图结束就停。 */
  async function fillSnapshots(): Promise<void> {
    for (const item of orderedWindows()) {
      if (!capturing) return;
      await snapshotWindow(item);
    }
  }

  function candidatesFor(frame: ScreenFrame, x: number, y: number): CaptureCandidate[] {
    const scale = frame.scaleFactor;
    const px = frame.monitor.x() + x * scale;
    const py = frame.monitor.y() + y * scale;
    const list: CaptureCandidate[] = [];
    const seen = new Set<string>();
    const add = (rect: Rectangle, kind: CaptureCandidate['kind'], label?: string) => {
      const local = toLocal(frame, rect);
      if (!local) return;
      const key = `${Math.round(local.x)}:${Math.round(local.y)}:${Math.round(local.width)}:${Math.round(local.height)}`;
      if (seen.has(key)) return;
      seen.add(key);
      list.push({ rect: local, kind, ...(label ? { label } : {}) });
    };

    // 窗口：只认最上面那个。
    const top = frame.windows.find((item) => contains(item.rect, px, py));

    // 窗口里的主要区域：只认大块（侧边栏、核心内容、浏览器正文），小控件一律不要。
    // 按面积从小到大排，最具体的那块排第一；最多给 MAX_MAIN_AREAS 个。
    if (settings.snap && top) {
      const nodes = snapshots.get(top.id) ?? [];
      const windowArea = top.rect.width * top.rect.height;
      const hits = nodes
        .filter((node) => {
          if (!contains(node, px, py)) return false;
          const ratio = (node.width * node.height) / windowArea;
          return ratio >= MAIN_AREA_MIN_RATIO && ratio <= MAIN_AREA_MAX_RATIO;
        })
        .sort((a, b) => a.width * a.height - b.width * b.height || (b.depth ?? 0) - (a.depth ?? 0))
        .slice(0, MAX_MAIN_AREAS);
      for (const node of hits) {
        add({ x: node.x, y: node.y, width: node.width, height: node.height }, 'panel', node.name);
      }
    }

    if (top) add(top.rect, 'window', top.label);
    // 兜底：整屏。
    add(
      { x: frame.monitor.x(), y: frame.monitor.y(), width: frame.image.width, height: frame.image.height },
      'screen',
    );
    return list;
  }

  async function commit(
    frame: ScreenFrame,
    action: CaptureAction,
    rect: CaptureRect,
    shapes: CaptureShape[],
  ): Promise<CaptureCommitResult> {
    const scale = frame.scaleFactor;
    const left = clamp(Math.round(rect.x * scale), 0, frame.image.width - 1);
    const top = clamp(Math.round(rect.y * scale), 0, frame.image.height - 1);
    const width = clamp(Math.round(rect.width * scale), 1, frame.image.width - left);
    const height = clamp(Math.round(rect.height * scale), 1, frame.image.height - top);
    const cropped = frame.image.cropSync(left, top, width, height);
    const clean = cropped.toPngSync(true);
    // 带红框的那张给复制 / 保存 / 贴图 / 发给小黑；OCR 认没画过的原图，红框会干扰识别。
    const png = shapes.length > 0 ? await drawShapes(clean, shapes, scale, width, height) : clean;

    switch (action) {
      case 'copy':
        // Electron 45 的剪贴板是 W3C 那套异步接口：writeImage 没了，改成 write([ClipboardItem])。
        await clipboard.write([
          new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) }),
        ]);
        finish();
        return { ok: true, message: '已复制到剪贴板' };
      case 'save': {
        const file = await savePng(png);
        finish();
        return { ok: true, message: '已保存', path: file };
      }
      case 'pin': {
        const bounds: Rectangle = {
          x: Math.round(frame.display.bounds.x + rect.x),
          y: Math.round(frame.display.bounds.y + rect.y),
          width: Math.max(1, Math.round(rect.width)),
          height: Math.max(1, Math.round(rect.height)),
        };
        finish();
        options.pins.createImage(png, bounds, { width, height });
        return { ok: true, message: '已贴到屏幕上' };
      }
      case 'ocr': {
        try {
          const result = await options.ocr.recognize(
            { raw: cropped.toRawSync(true), width, height, png: clean },
            settings.ocrEngine,
          );
          send(frame, 'capture:ocr', { ok: true, result });
          return { ok: true };
        } catch (error) {
          send(frame, 'capture:ocr', { ok: false, error: errorText(error) });
          return { ok: false, message: errorText(error) };
        }
      }
      case 'send': {
        keepForeground = true;
        finish();
        options.hooks.sendImageToMain({ data: png.toString('base64'), mimeType: 'image/png', name: `截图-${stamp()}.png` });
        return { ok: true, message: '已发给小黑' };
      }
    }
  }

  async function savePng(png: Buffer): Promise<string> {
    await mkdir(options.saveDir, { recursive: true });
    const file = path.join(options.saveDir, `小黑截图-${stamp()}.png`);
    await writeFile(file, png);
    return file;
  }

  ipcMain.handle('capture:frame', (event): CaptureFrame => {
    const frame = frameFor(event);
    if (!frame) throw new Error('截图已经结束');
    return {
      displayId: frame.display.id,
      width: frame.width,
      height: frame.height,
      scaleFactor: frame.scaleFactor,
      png: new Uint8Array(frame.png),
    };
  });

  ipcMain.on('capture:hit', (event, payload: unknown) => {
    const frame = frameFor(event);
    if (!frame || !isRecord(payload)) return;
    const x = Number(payload.x);
    const y = Number(payload.y);
    const seq = Number(payload.seq);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(seq)) return;
    send(frame, 'capture:candidates', { seq, list: candidatesFor(frame, x, y) });
  });

  ipcMain.handle('capture:commit', async (event, payload: unknown): Promise<CaptureCommitResult> => {
    const frame = frameFor(event);
    if (!frame) return { ok: false, message: '截图已经结束' };
    if (!isRecord(payload)) return { ok: false, message: '参数不对' };
    const action = payload.action;
    if (typeof action !== 'string' || !ACTIONS.includes(action as CaptureAction)) {
      return { ok: false, message: '不认识的动作' };
    }
    const rect = readRect(payload.rect);
    if (!rect) return { ok: false, message: '选区不对' };
    return await commit(frame, action as CaptureAction, rect, readShapes(payload.shapes));
  });

  ipcMain.on('capture:copy', (_event, text: unknown) => {
    if (typeof text !== 'string') return;
    void clipboard.writeText(text).catch(() => undefined);
  });

  ipcMain.on('capture:pin-text', (event, text: unknown) => {
    if (typeof text !== 'string' || !text.trim()) return;
    const point = screen.getCursorScreenPoint();
    finish();
    options.pins.createNote(text, { x: point.x, y: point.y, width: 0, height: 0 });
  });

  ipcMain.on('capture:send-text', (_event, text: unknown) => {
    if (typeof text !== 'string' || !text.trim()) return;
    keepForeground = true;
    finish();
    options.hooks.sendTextToMain(text);
  });

  ipcMain.on('capture:cancel', () => finish());

  async function readSettings(): Promise<CaptureSettings> {
    try {
      const parsed = JSON.parse(await readFile(options.settingsFile, 'utf8')) as unknown;
      const next = sanitize(isRecord(parsed) ? parsed : {}, DEFAULT_SETTINGS);
      // 默认快捷键换过：设置文件里还是老默认值的，多半是没手动改过，跟着换。
      if (next.shortcut === LEGACY_DEFAULT_SHORTCUT) next.shortcut = DEFAULT_SETTINGS.shortcut;
      return next;
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  async function writeSettings(): Promise<void> {
    await mkdir(path.dirname(options.settingsFile), { recursive: true });
    await writeFile(options.settingsFile, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  }

  void (async () => {
    settings = await readSettings();
    try {
      loadScreenshots();
      state = settings.enabled ? 'ready' : 'off';
    } catch (error) {
      state = 'unsupported';
      lastError = `截图模块没能加载：${errorText(error)}`;
    }
    applyShortcut();
    publish();
  })();

  return {
    getStatus: status,
    async updateSettings(patch) {
      settings = sanitize(isRecord(patch) ? patch : {}, settings);
      await writeSettings();
      if (state !== 'unsupported' && state !== 'capturing') state = settings.enabled ? 'ready' : 'off';
      applyShortcut();
      publish();
      return status();
    },
    start,
    dispose() {
      if (shortcutRegistered) globalShortcut.unregister(settings.shortcut);
      shortcutRegistered = false;
      cleanup();
      uia?.dispose();
      uia = undefined;
    },
  };
}

function matchMonitor(monitors: MonitorHandle[], display: Display): MonitorHandle | undefined {
  const scale = display.scaleFactor || 1;
  const expectedWidth = Math.round(display.bounds.width * scale);
  const expectedHeight = Math.round(display.bounds.height * scale);
  const expectedX = Math.round(display.bounds.x * scale);
  const expectedY = Math.round(display.bounds.y * scale);
  let best: MonitorHandle | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const monitor of monitors) {
    // 尺寸对不上的不是这块屏（混合缩放的多屏会差几个像素，留点余量）。
    if (Math.abs(monitor.width() - expectedWidth) > 2 || Math.abs(monitor.height() - expectedHeight) > 2) continue;
    const distance = Math.abs(monitor.x() - expectedX) + Math.abs(monitor.y() - expectedY);
    if (distance < bestDistance) {
      best = monitor;
      bestDistance = distance;
    }
  }
  return best;
}

/** 物理像素的矩形 → 浮层里的 CSS 像素，并裁到这块屏内。 */
function toLocal(frame: ScreenFrame, rect: Rectangle): CaptureRect | null {
  const scale = frame.scaleFactor;
  const left = Math.max(0, (rect.x - frame.monitor.x()) / scale);
  const top = Math.max(0, (rect.y - frame.monitor.y()) / scale);
  const right = Math.min(frame.width, (rect.x + rect.width - frame.monitor.x()) / scale);
  const bottom = Math.min(frame.height, (rect.y + rect.height - frame.monitor.y()) / scale);
  const width = right - left;
  const height = bottom - top;
  if (width < 2 || height < 2) return null;
  return { x: left, y: top, width, height };
}

function contains(rect: Rectangle, x: number, y: number): boolean {
  return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

function readRect(value: unknown): CaptureRect | null {
  if (!isRecord(value)) return null;
  const x = Number(value.x);
  const y = Number(value.y);
  const width = Number(value.width);
  const height = Number(value.height);
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (width < 1 || height < 1) return null;
  return { x, y, width, height };
}

/** 浮层画的红框：坐标是相对选区左上角的 CSS 像素，合成时再换成物理像素。 */
function readShapes(value: unknown): CaptureShape[] {
  if (!Array.isArray(value)) return [];
  const list: CaptureShape[] = [];
  for (const item of value.slice(0, MAX_SHAPES)) {
    const rect = readRect(item);
    if (rect) list.push(rect);
  }
  return list;
}

/** 把红框叠到裁出来的图上：画成一层 SVG 再合成，描边才有抗锯齿。超出图外的部分自然被裁掉。 */
async function drawShapes(
  png: Buffer,
  shapes: CaptureShape[],
  scale: number,
  width: number,
  height: number,
): Promise<Buffer> {
  const stroke = Math.max(2, Math.round(CAPTURE_MARK_STROKE * scale));
  const rects = shapes
    .map((shape) => {
      const x = round2(shape.x * scale);
      const y = round2(shape.y * scale);
      const w = round2(shape.width * scale);
      const h = round2(shape.height * scale);
      return `<rect x="${x}" y="${y}" width="${w}" height="${h}" />`;
    })
    .join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" fill="none" stroke="${MARK_COLOR}" stroke-width="${stroke}" stroke-linejoin="round">${rects}</svg>`;
  return await sharp(png).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).png().toBuffer();
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function sanitize(patch: Record<string, unknown>, base: CaptureSettings): CaptureSettings {
  const next = { ...base };
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (typeof patch.hideSelf === 'boolean') next.hideSelf = patch.hideSelf;
  if (typeof patch.snap === 'boolean') next.snap = patch.snap;
  if (typeof patch.shortcut === 'string' && patch.shortcut.trim()) next.shortcut = patch.shortcut.trim();
  if (patch.ocrEngine === 'auto' || patch.ocrEngine === 'paddle' || patch.ocrEngine === 'windows') {
    next.ocrEngine = patch.ocrEngine as CaptureOcrEngine;
  }
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stamp(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
