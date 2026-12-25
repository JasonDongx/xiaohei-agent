// 划词工具栏（macOS / Windows）：selection-hook 监听全局选词，预建的浮窗显示工具栏和结果卡片。
// 浮窗不抢焦点，只有用户要输入追问时才临时变成可聚焦。
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  screen,
  session,
  shell,
  systemPreferences,
  type IpcMainEvent,
  type Rectangle,
} from 'electron';
import type {
  KeyboardEventData,
  MouseEventData,
  Point,
  SelectionHookConstructor,
  SelectionHookInstance,
  TextSelectionData,
} from 'selection-hook';
import { isHttpUrl } from '../src/desktop/app-links.ts';
import { cleanWindowTitle } from '../src/desktop/window-title.ts';
import type {
  SelectionPayload,
  SelectionSettings,
  SelectionState,
  SelectionStatus,
} from '../src/desktop/protocol.ts';

const IS_MAC = process.platform === 'darwin';
const IS_WINDOWS = process.platform === 'win32';

// 这两个值写成字面量是因为原生模块是懒加载的；类型标注让 TS 在包里的值变了时报错。
/** PositionLevel.SEL_FULL：四个选区角点都有值。 */
const POS_SEL_FULL: SelectionHookConstructor['PositionLevel']['SEL_FULL'] = 3;
const INVALID_COORDINATE: SelectionHookConstructor['INVALID_COORDINATE'] = -99999;
/**
 * clipboardFallback：无障碍接口读不到时 selection-hook 会模拟 ⌘C / Ctrl+C 取词。
 * 自动弹出场景下每次划词都可能触发，所以默认关，用户可以在划词设置页打开。
 */
const DEFAULT_SETTINGS: SelectionSettings = {
  enabled: true,
  clipboardFallback: false,
  hoverTranslate: true,
};
const ACCESSIBILITY_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
const MAX_TEXT = 8000;
/** 浮窗刚展开后忽略外部 mouse-down 的窗口期：选词拖拽起点的 mouse-down 可能经 TSFN 晚到，避免提前把浮窗收掉。 */
const PANEL_SHOW_GRACE_MS = 400;
const GAP = 6;
/** 工具栏首次量出尺寸前用的估计值。 */
const INITIAL_SIZE = { width: 160, height: 56 };
/** 划词浮窗的独立分区；main.ts 装网页权限处理函数时要用它。 */
export const PANEL_PARTITION = 'xiaohei-selection';
/** 渲染进程没及时回报尺寸时，最多等这么久就直接显示。 */
const SHOW_FALLBACK_MS = 120;
const TRUST_POLL_MS = 2000;
/** 拿窗口标题的 osascript 最多等这么久；超时或没授权就当没有。 */
const WINDOW_TITLE_TIMEOUT_MS = 1200;

const run = promisify(execFile);

let selectionLogDir: Promise<string> | undefined;
let selectionLogQueue: Promise<unknown> = Promise.resolve();

/**
 * 划词链路日志落盘到 userData/logs/selection.log。
 * 打包后的 Windows GUI 进程 console.log 看不到，主进程、浮窗渲染进程的关键节点都靠这份文件排查。
 * 写不进去绝不影响划词本身。
 */
function logSelection(message: string): void {
  if (!selectionLogDir) {
    const dir = path.join(app.getPath('userData'), 'logs');
    selectionLogDir = mkdir(dir, { recursive: true }).then(() => dir);
  }
  const line = `${new Date().toISOString()} ${message}\n`;
  // 并发 appendFile 完成顺序不固定，串成队列保证日志按时间先后落盘。
  selectionLogQueue = selectionLogQueue
    .then(() => selectionLogDir)
    .then((dir) => appendFile(path.join(dir as string, 'selection.log'), line, 'utf8'))
    .catch(() => undefined);
}

type Anchor = { x: number; top: number; bottom: number };

export type SelectionAssistantOptions = {
  origin: string;
  /** Agent Host 的会话 token，浮窗在自己的分区里要单独带上。 */
  token: string;
  preload: string;
  /** 开关等设置存在这个 JSON 文件里。 */
  settingsFile: string;
  /** 用户点「转到小黑」。 */
  onHandoff(draft: string): void;
  /** 状态变化时通知主窗口。 */
  onStatus(status: SelectionStatus): void;
  /** 浮窗要出现了。主窗口在这里让位，避免点浮窗时被 macOS 顶到前面。 */
  onPanelShow(): void;
};

export type SelectionAssistant = {
  getStatus(): Promise<SelectionStatus>;
  updateSettings(patch: Partial<SelectionSettings>): Promise<SelectionStatus>;
  openAccessibilitySettings(): Promise<void>;
  revealPermissionApp(): Promise<void>;
  /** 浮窗此刻是否显示。用来区分「点浮窗引起的 app 激活」和「点 Dock 图标」。 */
  isPanelVisible(): boolean;
  /** 鼠标此刻是否就在浮窗上。点浮窗会把小黑激活，那种激活不该把主窗口顶出来。 */
  isPanelUnderCursor(): boolean;
  /** 把浮窗收起来。截图前用：浮窗开着会被拍进画面里。 */
  hidePanel(): void;
  dispose(): void;
};

/** 非 macOS / Windows 上主窗口查询划词状态时的固定回答。 */
export const UNSUPPORTED_SELECTION_STATUS: SelectionStatus = {
  ...DEFAULT_SETTINGS,
  enabled: false,
  state: 'unsupported',
  trusted: false,
  permissionApp: '',
  packaged: app.isPackaged,
};

export function startSelectionAssistant(options: SelectionAssistantOptions): SelectionAssistant | undefined {
  if (!IS_MAC && !IS_WINDOWS) return undefined;

  const panel = createPanel(options);
  let settings = loadSettings(options.settingsFile);
  let state: SelectionState = 'off';
  let lastError: string | undefined;
  let HookClass: SelectionHookConstructor | undefined;
  let hook: SelectionHookInstance | undefined;
  /** 每次重新应用开关都加一，旧的异步流程看到不一致就放弃。 */
  let generation = 0;
  /** 系统授权弹窗每次启动只弹一次，之后靠设置页引导。 */
  let prompted = false;
  let disposed = false;
  let trustTimer: ReturnType<typeof setInterval> | undefined;
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  let anchor: Anchor | undefined;
  let size = { ...INITIAL_SIZE };
  let pendingShow = false;
  let revealedAt = 0;
  let lastSelectionText = '';
  let lastSelectionAnchorKey = '';
  let sequence = 0;

  const fromPanel = (event: IpcMainEvent) => !panel.isDestroyed() && event.sender === panel.webContents;

  const onResize = (event: IpcMainEvent, width: unknown, height: unknown) => {
    if (!fromPanel(event) || typeof width !== 'number' || typeof height !== 'number') return;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) return;
    // 页面量的是 CSS 像素；万一页面被缩放过，换算成窗口像素再设，内容不会被裁。
    const zoom = panel.webContents.getZoomFactor() || 1;
    size = {
      width: Math.min(Math.ceil(width * zoom), 900),
      height: Math.min(Math.ceil(height * zoom), 900),
    };
    if (pendingShow) reveal();
    else if (panel.isVisible()) place();
  };
  const onInteractive = (event: IpcMainEvent, interactive: unknown) => {
    if (!fromPanel(event)) return;
    if (interactive === true) {
      panel.setFocusable(true);
      panel.focus();
    } else if (IS_MAC) {
      panel.setFocusable(false);
    }
  };
  const onHide = (event: IpcMainEvent) => {
    if (!fromPanel(event)) return;
    if (panel.isVisible()) logSelection('hide: renderer requested bridge.hide()');
    hide();
  };
  const onCopy = (event: IpcMainEvent, text: unknown) => {
    if (fromPanel(event) && typeof text === 'string') clipboard.writeText(text);
  };
  const onOpenInMain = (event: IpcMainEvent, draft: unknown) => {
    if (!fromPanel(event) || typeof draft !== 'string') return;
    logSelection('handoff to main window');
    hide();
    options.onHandoff(draft);
  };
  const onLog = (event: IpcMainEvent, message: unknown) => {
    if (fromPanel(event) && typeof message === 'string' && message) {
      logSelection(`ui: ${message.slice(0, 400)}`);
    }
  };

  ipcMain.on('selection:resize', onResize);
  ipcMain.on('selection:interactive', onInteractive);
  ipcMain.on('selection:hide', onHide);
  ipcMain.on('selection:copy', onCopy);
  ipcMain.on('selection:open-in-main', onOpenInMain);
  ipcMain.on('selection:log', onLog);

  void apply();

  /** 按当前开关启动或停止 hook。可以反复调用，后一次会让前一次未完成的流程作废。 */
  async function apply() {
    const run = ++generation;
    stopTrustPolling();

    if (!settings.enabled) {
      stopHook();
      hide();
      setState('off');
      return;
    }
    if (hook?.isRunning()) {
      setState('running');
      return;
    }

    setState('loading');
    try {
      HookClass ??= await loadHookClass();
    } catch (error) {
      // 原生模块加载失败（架构不对、没装）只关掉划词，不影响小黑启动。
      if (run === generation) setState('failed', `加载 selection-hook 失败：${errorText(error)}`);
      return;
    }
    if (run !== generation || disposed) return;

    // macOS 没有辅助功能权限时 hook 能启动但收不到事件；先引导授权，授权后再启动。
    // Windows 上读选区靠 UI Automation，不需要任何授权，直接起。
    if (IS_MAC && !isTrusted()) {
      if (!prompted) {
        prompted = true;
        systemPreferences.isTrustedAccessibilityClient(true);
      }
      setState('waiting-permission');
      const trusted = await waitForTrust(run);
      if (!trusted || run !== generation || disposed) return;
    }

    startHook(HookClass);
  }

  function waitForTrust(run: number): Promise<boolean> {
    return new Promise((resolve) => {
      trustTimer = setInterval(() => {
        if (disposed || run !== generation) {
          stopTrustPolling();
          resolve(false);
        } else if (isTrusted()) {
          stopTrustPolling();
          resolve(true);
        }
      }, TRUST_POLL_MS);
    });
  }

  function stopTrustPolling() {
    clearInterval(trustTimer);
    trustTimer = undefined;
  }

  function startHook(SelectionHook: SelectionHookConstructor) {
    try {
      if (!hook) {
        hook = new SelectionHook();
        hook.on('text-selection', onSelection);
        hook.on('mouse-down', onMouseDown);
        hook.on('key-down', onKeyDown);
        hook.on('error', (error) => {
          console.error(`[selection] ${errorText(error)}`);
          logSelection(`hook error: ${errorText(error)}`);
        });
      }
      if (hook.start({ enableClipboard: settings.clipboardFallback })) setState('running');
      else setState('failed', 'selection-hook 启动失败');
    } catch (error) {
      setState('failed', `启动失败：${errorText(error)}`);
    }
  }

  function stopHook() {
    try {
      if (hook?.isRunning()) hook.stop();
    } catch (error) {
      console.error(`[selection] 停止失败：${errorText(error)}`);
    }
  }

  function setState(next: SelectionState, error?: string) {
    if (state === next && lastError === error) return;
    state = next;
    lastError = error;
    const message = `状态：${next}${error ? `（${error}）` : ''}`;
    console.log(`[selection] ${message}`);
    logSelection(message);
    void getStatus().then(options.onStatus);
  }

  async function getStatus(): Promise<SelectionStatus> {
    return {
      ...settings,
      state,
      trusted: isTrusted(),
      ...(lastError ? { error: lastError } : {}),
      permissionApp: IS_MAC ? (await permissionHolder()).name : '',
      packaged: app.isPackaged,
    };
  }

  async function updateSettings(patch: Partial<SelectionSettings>): Promise<SelectionStatus> {
    const next = { ...settings };
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (typeof patch.clipboardFallback === 'boolean') next.clipboardFallback = patch.clipboardFallback;
    if (typeof patch.hoverTranslate === 'boolean') next.hoverTranslate = patch.hoverTranslate;
    const enabledChanged = next.enabled !== settings.enabled;
    const clipboardChanged = next.clipboardFallback !== settings.clipboardFallback;
    settings = next;
    await saveSettings(options.settingsFile, settings);

    if (clipboardChanged && hook) {
      if (settings.clipboardFallback) hook.enableClipboard();
      else hook.disableClipboard();
    }
    if (enabledChanged) {
      // 重新打开时如果还没授权，允许再弹一次系统授权框。
      if (settings.enabled) prompted = false;
      await apply();
    }
    const status = await getStatus();
    options.onStatus(status);
    return status;
  }

  function onSelection(data: TextSelectionData) {
    const text = typeof data.text === 'string' ? data.text.trim() : '';
    if (!text) return;
    // 在小黑自己的窗口里（包括划词卡片）选词不弹工具栏。
    if (BrowserWindow.getFocusedWindow()) return;
    // Windows 上浮窗不抢焦点，光看「谁有焦点」拦不住在浮窗卡片里划词；
    // hook 给的 programName 是选区所在进程的可执行文件名，认自己的进程名再拦一层。
    if (isOwnProgram(data.programName)) return;
    const next = anchorFor(data);
    if (panel.isVisible() && contains(panel.getBounds(), { x: next.x, y: next.bottom })) return;
    // 在浮窗/卡片上双击或轻微拖动时，hook 会从底层前台窗口重读同一段选区再发一次 text-selection。
    // 光标就在浮窗附近时不当作新划词处理，避免把已展开的卡片重置回工具栏、打断请求。
    if (panel.isVisible()) {
      const cursor = screen.getCursorScreenPoint();
      const b = panel.getBounds();
      const margin = 14;
      if (cursor.x >= b.x - margin && cursor.x <= b.x + b.width + margin && cursor.y >= b.y - margin && cursor.y <= b.y + b.height + margin) {
        logSelection(`text-selection ignored: cursor over panel cursor=${cursor.x},${cursor.y} bounds=${b.x},${b.y},${b.width}x${b.height}`);
        return;
      }
      const anchorKey = `${Math.round(next.x)},${Math.round(next.bottom)}`;
      if (text === lastSelectionText && anchorKey === lastSelectionAnchorKey && Date.now() - revealedAt < 1500) {
        logSelection('text-selection ignored: duplicate selection shortly after show');
        return;
      }
    }

    logSelection(
      `text-selection ${data.programName} len=${text.length} method=${data.method} pos=${data.posLevel} anchor=${next.x},${next.top}-${next.bottom} cursor=${pointText(screen.getCursorScreenPoint())} panelVisible=${panel.isVisible()}`,
    );

    const id = ++sequence;
    const payload: SelectionPayload = {
      id,
      text: text.slice(0, MAX_TEXT),
      source: typeof data.programName === 'string' ? data.programName : '',
      hoverTranslate: settings.hoverTranslate,
    };
    anchor = next;
    lastSelectionText = text;
    lastSelectionAnchorKey = `${Math.round(next.x)},${Math.round(next.bottom)}`;
    // Windows 上保持 focusable: true：WS_EX_NOACTIVATE 窗口的 WM_MOUSEACTIVATE 会返回
    // MA_NOACTIVATEANDEAT 把真实鼠标点击吃掉（按钮点了没反应）；显示统一走 showInactive() 不抢焦点。
    if (IS_MAC) panel.setFocusable(false);
    // 等渲染进程换成新的工具栏并回报尺寸再显示，避免闪一下上一次的卡片。
    pendingShow = true;
    clearTimeout(showTimer);
    showTimer = setTimeout(() => {
      if (pendingShow) {
        logSelection(`reveal by ${SHOW_FALLBACK_MS}ms fallback (no resize yet)`);
        reveal();
      }
    }, SHOW_FALLBACK_MS);
    panel.webContents.send('selection:show', payload);
    // 窗口标题要起一个 osascript 进程，慢一点；拿到了再补发，不拖工具栏显示。
    // Windows 取不到标题也立刻回空串，「解释」不用干等前端的超时兜底。
    void frontWindowTitle().then((windowTitle) => {
      if (id !== sequence || panel.isDestroyed()) return;
      if (windowTitle || IS_WINDOWS) panel.webContents.send('selection:context', { id, windowTitle });
    });
  }

  function onMouseDown(data: MouseEventData) {
    if (!panel.isVisible()) return;
    const point = toDip(data);
    const bounds = panel.getBounds();
    if (contains(bounds, point)) {
      logSelection(`panel mouse-down inside at ${Math.round(point.x)},${Math.round(point.y)} bounds=${bounds.x},${bounds.y},${bounds.width}x${bounds.height}`);
      return;
    }
    const cursor = screen.getCursorScreenPoint();
    if (Math.hypot(point.x - cursor.x, point.y - cursor.y) > 20) {
      logSelection(`outside mouse-down ignored (stale event point) at ${Math.round(point.x)},${Math.round(point.y)} cursor=${Math.round(cursor.x)},${Math.round(cursor.y)} bounds=${bounds.x},${bounds.y},${bounds.width}x${bounds.height}`);
      return;
    }
    if (Date.now() - revealedAt < PANEL_SHOW_GRACE_MS) {
      logSelection(`outside mouse-down ignored (show grace) at ${Math.round(point.x)},${Math.round(point.y)} bounds=${bounds.x},${bounds.y},${bounds.width}x${bounds.height}`);
      return;
    }
    logSelection(`hide: outside mouse-down at ${Math.round(point.x)},${Math.round(point.y)} cursor=${Math.round(cursor.x)},${Math.round(cursor.y)} bounds=${bounds.x},${bounds.y},${bounds.width}x${bounds.height}`);
    hide();
  }

  function onKeyDown(data: KeyboardEventData) {
    // 卡片有焦点时 Esc 由页面自己处理。
    if (data.uniKey === 'Escape' && panel.isVisible() && !panel.isFocused()) hide();
  }

  function reveal() {
    pendingShow = false;
    clearTimeout(showTimer);
    if (!anchor || panel.isDestroyed()) return;
    place();
    // macOS：浮窗出现前先把主窗口让开，否则面板一被点击，激活小黑时会把主窗口顶到最前面。
    // Windows 上点浮窗不会把主窗口带出来，不用让位（藏起来反而让人找不到窗口）。
    if (IS_MAC && !panel.isVisible()) options.onPanelShow();
    panel.showInactive();
    revealedAt = Date.now();
    const bounds = panel.getBounds();
    logSelection(`panel shown bounds=${bounds.x},${bounds.y},${bounds.width}x${bounds.height}`);
  }

  function place() {
    if (!anchor || panel.isDestroyed()) return;
    panel.setBounds(placement(anchor, size));
  }

  function hide() {
    pendingShow = false;
    revealedAt = 0;
    clearTimeout(showTimer);
    if (panel.isDestroyed() || !panel.isVisible()) return;
    if (IS_MAC) panel.setFocusable(false);
    panel.hide();
    panel.webContents.send('selection:hidden');
  }

  return {
    getStatus,
    updateSettings,
    isPanelVisible: () => !panel.isDestroyed() && panel.isVisible(),
    isPanelUnderCursor: () =>
      !panel.isDestroyed() && panel.isVisible() && contains(panel.getBounds(), screen.getCursorScreenPoint()),
    hidePanel: () => hide(),
    async openAccessibilitySettings() {
      // Windows 没有辅助功能授权这一步，设置页也不会给这两个按钮。
      if (!IS_MAC) return;
      await shell.openExternal(ACCESSIBILITY_SETTINGS_URL);
    },
    async revealPermissionApp() {
      if (!IS_MAC) return;
      const holder = await permissionHolder();
      if (holder.bundlePath) shell.showItemInFolder(holder.bundlePath);
    },
    dispose() {
      disposed = true;
      generation++;
      clearInterval(trustTimer);
      clearTimeout(showTimer);
      ipcMain.off('selection:resize', onResize);
      ipcMain.off('selection:interactive', onInteractive);
      ipcMain.off('selection:hide', onHide);
      ipcMain.off('selection:copy', onCopy);
      ipcMain.off('selection:open-in-main', onOpenInMain);
      ipcMain.off('selection:log', onLog);
      try {
        hook?.stop();
        hook?.cleanup();
      } catch (error) {
        console.error(`[selection] 停止失败：${errorText(error)}`);
      }
      hook = undefined;
      if (!panel.isDestroyed()) panel.destroy();
    },
  };
}

async function loadHookClass(): Promise<SelectionHookConstructor> {
  // 包是 CommonJS（module.exports = SelectionHook），但 d.ts 写的是 export default，
  // NodeNext 下 TS 把 .default 当成整个模块。实测运行时 .default 就是类本身。
  return (await import('selection-hook')).default as unknown as SelectionHookConstructor;
}

/**
 * 前台窗口的标题（文档名、网页标题），给划词解释补一点语境。
 * 目前只在 macOS 取（osascript 走 System Events）：优先取主窗口（AXMain），
 * 像飞书的 WatermarkWidget 这种辅助窗口排在前面，不能直接拿第一个。
 * 需要「自动化」权限；Windows、没授权、超时或没有窗口都返回空串，静默降级。
 */
async function frontWindowTitle(): Promise<string> {
  if (!IS_MAC) return '';
  try {
    const { stdout } = await run(
      '/usr/bin/osascript',
      [
        '-e',
        'tell application "System Events"',
        '-e',
        'set frontApp to first application process whose frontmost is true',
        '-e',
        'try',
        '-e',
        'return name of (first window of frontApp whose value of attribute "AXMain" is true)',
        '-e',
        'on error',
        '-e',
        'try',
        '-e',
        'return name of first window of frontApp',
        '-e',
        'on error',
        '-e',
        'return ""',
        '-e',
        'end try',
        '-e',
        'end try',
        '-e',
        'end tell',
      ],
      { timeout: WINDOW_TITLE_TIMEOUT_MS },
    );
    return cleanWindowTitle(stdout);
  } catch {
    return '';
  }
}

function loadSettings(file: string): SelectionSettings {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as Partial<Record<keyof SelectionSettings, unknown>>;
    return {
      enabled: typeof value.enabled === 'boolean' ? value.enabled : DEFAULT_SETTINGS.enabled,
      clipboardFallback:
        typeof value.clipboardFallback === 'boolean' ? value.clipboardFallback : DEFAULT_SETTINGS.clipboardFallback,
      hoverTranslate:
        typeof value.hoverTranslate === 'boolean' ? value.hoverTranslate : DEFAULT_SETTINGS.hoverTranslate,
    };
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code !== 'ENOENT') console.warn(`[selection] 读取划词设置失败，使用默认值：${errorText(error)}`);
    return { ...DEFAULT_SETTINGS };
  }
}

async function saveSettings(file: string, settings: SelectionSettings): Promise<void> {
  await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}

type PermissionHolder = { name: string; bundlePath: string };
let permissionHolderCache: Promise<PermissionHolder> | undefined;

/**
 * 辅助功能权限记在哪个应用上。打包后是小黑自己；开发模式下由启动它的应用负责，
 * 取进程链上最外层的 .app（例如 Claude → zsh → npm → Electron 取 Claude）。
 * 一路找不到 .app（比如用 open 直接启动）就是 Electron 自己。
 */
function permissionHolder(): Promise<PermissionHolder> {
  permissionHolderCache ??= findPermissionHolder();
  return permissionHolderCache;
}

async function findPermissionHolder(): Promise<PermissionHolder> {
  const own = bundleOf(process.execPath);
  const fallback = { name: app.isPackaged ? app.getName() : path.basename(own ?? 'Electron', '.app'), bundlePath: own ?? '' };
  if (app.isPackaged) return fallback;

  let outermost: string | undefined;
  let pid = process.pid;
  try {
    for (let depth = 0; depth < 24 && pid > 1; depth++) {
      const { stdout } = await run('/bin/ps', ['-o', 'ppid=,comm=', '-p', String(pid)]);
      const match = stdout.trim().match(/^(\d+)\s+(.+)$/);
      if (!match) break;
      outermost = bundleOf(match[2]) ?? outermost;
      pid = Number(match[1]);
    }
  } catch (error) {
    console.warn(`[selection] 查找启动小黑的应用失败：${errorText(error)}`);
  }
  return outermost ? { name: path.basename(outermost, '.app'), bundlePath: outermost } : fallback;
}

/** /Applications/Claude.app/Contents/Frameworks/X Helper.app/... 取最外层的 /Applications/Claude.app。 */
function bundleOf(executable: string): string | undefined {
  return executable.match(/^(.*?\.app)\//)?.[1];
}

function createPanel(options: SelectionAssistantOptions): BrowserWindow {
  const panel = new BrowserWindow({
    ...INITIAL_SIZE,
    show: false,
    // panel 类型是 macOS 的东西（不抢焦点、跨 Space）；Windows 上无边框 + 置顶 + 不可聚焦就够。
    ...(IS_MAC ? { type: 'panel' as const } : {}),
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
    // Windows 必须可聚焦（配合 showInactive() 不主动抢焦点）：focusable: false 会带 WS_EX_NOACTIVATE，
    // 导致真实点击被 WM_MOUSEACTIVATE -> MA_NOACTIVATEANDEAT 吞掉，按钮完全点不动。
    focusable: IS_MAC ? false : true,
    alwaysOnTop: true,
    webPreferences: {
      preload: options.preload,
      // 独立分区：Chromium 的缩放按主机记，和主窗口同在 127.0.0.1 时，主窗口 ⌘+ 放大会连带放大浮窗，
      // 内容比量出来的尺寸大，右边和底部就被裁掉。分区隔开后缩放互不影响。
      partition: PANEL_PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // 窗口大部分时间是隐藏的，不节流才能及时响应下一次选词。
      backgroundThrottling: false,
    },
  });
  if (IS_MAC) {
    panel.setAlwaysOnTop(true, 'pop-up-menu');
    // 不传 skipTransformProcessType 的话，这个调用会把整个进程切成 UIElement（accessory），
    // Cmd+Tab 就再也看不到小黑了，而且它排在 whenReady 里那次 setActivationPolicy 之后，
    // 会把 regular 又盖回去。窗口自己会带上 collectionBehavior，跳过进程类型变换不影响浮窗跨 Space 显示。
    panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  } else {
    // Windows 上层级参数不起作用，但置顶要压过全屏应用和别的置顶窗口。
    panel.setAlwaysOnTop(true, 'screen-saver');
  }
  panel.webContents.on('will-navigate', (event) => event.preventDefault());
  panel.webContents.on('did-fail-load', (_event, code, description) => {
    logSelection(`page did-fail-load code=${code} ${description}`);
  });
  panel.webContents.on('render-process-gone', (_event, details) => {
    logSelection(`panel render-process-gone reason=${details.reason} exitCode=${details.exitCode}`);
  });
  // 浮窗里回答的链接：浮窗放不下浏览器页，一律交给系统默认浏览器，只放行 http(s)。
  panel.webContents.setWindowOpenHandler(({ url: target }) => {
    if (isHttpUrl(target)) void shell.openExternal(target);
    return { action: 'deny' };
  });
  void panel.webContents.setVisualZoomLevelLimits(1, 1).catch(() => undefined);

  // 新分区里没有主窗口的登录 cookie，补一份再加载。
  void session
    .fromPartition(PANEL_PARTITION)
    .cookies.set({
      url: options.origin,
      name: 'xiaohei_session',
      value: options.token,
      path: '/',
      httpOnly: true,
      sameSite: 'strict',
    })
    .then(() => panel.loadURL(`${options.origin}/selection.html`))
    .then(() => {
      logSelection('panel page loaded');
    })
    .catch((error: unknown) => {
      console.error(`[selection] 浮窗页面加载失败：${errorText(error)}`);
      logSelection(`浮窗页面加载失败：${errorText(error)}`);
    });
  return panel;
}

function anchorFor(data: TextSelectionData): Anchor {
  if (data.posLevel >= POS_SEL_FULL && isValid(data.endBottom) && isValid(data.startTop)) {
    const endBottom = toDip(data.endBottom);
    const endTop = toDip(data.endTop);
    const startTop = toDip(data.startTop);
    const startBottom = toDip(data.startBottom);
    return {
      x: endBottom.x,
      top: Math.min(startTop.y, endTop.y),
      bottom: Math.max(startBottom.y, endBottom.y),
    };
  }
  const point = isValid(data.mousePosEnd) ? toDip(data.mousePosEnd) : screen.getCursorScreenPoint();
  return { x: point.x, top: point.y - 10, bottom: point.y + 10 };
}

/**
 * hook 给的是屏幕原始坐标：macOS 上它本身就是逻辑坐标，Windows 上是物理像素。
 * 窗口的位置和 getBounds() 都按逻辑坐标（DIP）算，缩放不是 100% 时两边对不上，
 * 所以 Windows 上定位和「点没点在外面」的判断都要先换算一遍。
 */
function toDip(point: Point): Point {
  if (!IS_WINDOWS) return point;
  try {
    return screen.screenToDipPoint(point);
  } catch {
    return point;
  }
}

/** 选区是不是发生在小黑自己的进程里（Windows 的 programName 是选区所在进程的可执行文件名）。 */
function isOwnProgram(programName: unknown): boolean {
  if (!IS_WINDOWS || typeof programName !== 'string' || !programName) return false;
  return programName.toLowerCase() === path.basename(process.execPath).toLowerCase();
}

/** macOS 才有辅助功能授权这一说；Windows 读选区靠 UI Automation，不需要授权。 */
function isTrusted(): boolean {
  return IS_MAC ? systemPreferences.isTrustedAccessibilityClient(false) : true;
}

/** 默认放在选区下方；下方放不下就翻到上方；最后夹在屏幕可用区域内。 */
function placement(anchor: Anchor, size: { width: number; height: number }): Rectangle {
  const area = screen.getDisplayNearestPoint({ x: Math.round(anchor.x), y: Math.round(anchor.bottom) }).workArea;
  // 窗口左边留了 10px 阴影位，减 12 让工具栏的左边缘正好落在选区末尾下方。
  let x = Math.round(anchor.x) - 12;
  let y = Math.round(anchor.bottom) + GAP;
  if (y + size.height > area.y + area.height) y = Math.round(anchor.top) - GAP - size.height;
  x = clamp(x, area.x, area.x + area.width - size.width);
  y = clamp(y, area.y, area.y + area.height - size.height);
  return { x, y, width: size.width, height: size.height };
}

function isValid(point: Point | undefined): point is Point {
  return (
    Boolean(point) &&
    Number.isFinite(point!.x) &&
    Number.isFinite(point!.y) &&
    point!.x !== INVALID_COORDINATE &&
    point!.y !== INVALID_COORDINATE
  );
}

function contains(bounds: Rectangle, point: Point): boolean {
  return (
    point.x >= bounds.x &&
    point.x <= bounds.x + bounds.width &&
    point.y >= bounds.y &&
    point.y <= bounds.y + bounds.height
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, Math.max(min, max)));
}

function pointText(point: Point): string {
  return `${Math.round(point.x)},${Math.round(point.y)}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
