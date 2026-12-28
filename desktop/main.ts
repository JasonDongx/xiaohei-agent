import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  session,
  shell,
  utilityProcess,
  webContents,
  type ContextMenuParams,
  type MenuItemConstructorOptions,
  type UtilityProcess,
  type WebContents,
} from 'electron';
import { PAGE_TEXT_SCRIPT, SNAPSHOT_SCRIPT, clickScript, typeScript } from './browser-scripts.ts';
import { CAPTURE_PARTITION, startCaptureAssistant, type CaptureAssistant } from './capture.ts';
import { AppUpdateService } from './app-update.ts';
import { loadModelSettings, type ModelSettingsStore } from './model-settings.ts';
import { createOcrService, type OcrService } from './ocr.ts';
import { createPinManager, PIN_PARTITION, type PinManager } from './pin.ts';
import { PANEL_PARTITION, startSelectionAssistant, UNSUPPORTED_SELECTION_STATUS, type SelectionAssistant } from './selection.ts';
import { markStartup, openStartupLog } from './startup-log.ts';
import { loadWindowStates, type WindowStates } from './window-state.ts';
import {
  BROWSER_ATTACH_TIMEOUT_MS,
  BROWSER_HOME_URL,
  BROWSER_PARTITION,
  PAGE_TEXT_LIMIT,
  sessionFromBrowserSrc,
} from '../src/desktop/browser-pane.ts';
import { isHttpUrl } from '../src/desktop/app-links.ts';
import { DEFAULT_BROWSER_PAGE_ZOOM, DEFAULT_BROWSER_ZOOM, cleanBrowserZoom } from '../src/desktop/browser-zoom.ts';
import { pagePermissionAllowed } from '../src/desktop/permissions.ts';
import type { BrowserTabEvent, CaptureStatus, DarkStyle, ImageAttachment, LaunchAtLoginStatus, SelectionSettings, StartupStateView, ThemeMode } from '../src/desktop/protocol.ts';
import { THUMBNAIL_EDGE, THUMBNAIL_QUALITY } from '../src/desktop/thumbnail.ts';
import { cleanPageZoom, manualPageZoom, pageZoom, steppedZoom, uiZoom } from '../src/desktop/typography.ts';
import { UiPrefsStore } from '../src/desktop/ui-prefs.ts';

markStartup('main:entry');

// 开发模式原来靠 npm 脚本里的 NODE_OPTIONS=--use-system-ca，Windows 的 cmd 不认那种写法，
// 主进程自己补上：系统证书库里的根证书（公司内网、代理）同样可信。
tls.setDefaultCACertificates([...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])]);

const distDir = path.dirname(fileURLToPath(import.meta.url));
const hostEntry = path.join(distDir, 'host.js');
const preloadEntry = path.join(distDir, 'preload.cjs');
const selectionPreloadEntry = path.join(distDir, 'selection-preload.cjs');
const capturePreloadEntry = path.join(distDir, 'capture-preload.cjs');
const pinPreloadEntry = path.join(distDir, 'pin-preload.cjs');
const ocrHostEntry = path.join(distDir, 'ocr-host.js');

const BROWSER_COMMAND_TIMEOUT_MS = 40_000;
/** Host 启动超时：引导壳报 starting 之后才开始计时，加载重模块和起服务一共给 45 秒。 */
const HOST_START_TIMEOUT_MS = 45_000;
/** Host 输出留一份尾部给启动失败页看，最多这么多行。 */
const HOST_LOG_TAIL_LIMIT = 200;
const hostLogTail: string[] = [];
/** Host 没起来（启动失败 / 运行中退出）时给失败页看的状态。 */
let hostFailure: { phase: string; message: string } | undefined;
let assistantsStarted = false;
/** 浮窗出现后多久内的「应用被激活」算成点浮窗，而不是用户想回主窗口。 */
const PANEL_ACTIVATION_WINDOW_MS = 600;
/** 截图模块还没起来（或没装上）时设置页拿到的固定回答。 */
const UNSUPPORTED_CAPTURE_STATUS: CaptureStatus = {
  enabled: false,
  shortcut: 'Alt+A',
  hideSelf: false,
  snap: true,
  ocrEngine: 'auto',
  state: 'unsupported',
  shortcutRegistered: false,
  ocr: 'none',
  error: '截图模块还没准备好',
};

let host: UtilityProcess | undefined;
let hostOrigin = '';
let hostToken = '';
let mainWindow: BrowserWindow | undefined;
/** 当前选的暗色风格：窗口底色要跟着它换（页面自己写 data-dark-style）。 */
let activeDarkStyle: DarkStyle = 'gray';
let selectionAssistant: SelectionAssistant | undefined;
let captureAssistant: CaptureAssistant | undefined;
let pinManager: PinManager | undefined;
let ocrService: OcrService | undefined;
let modelSettings: ModelSettingsStore | undefined;
/** 应用内更新：检查仓库、构建打包、退出后由独立进程替换 小黑.app。 */
let appUpdate: AppUpdateService | undefined;
let windowStates: WindowStates | undefined;
/** 界面偏好：缩放记在这里，和设置页共用一份 ui-prefs.json。 */
let uiPrefs: UiPrefsStore | undefined;

/** 主窗口的缩放：字号算出来的基准值、当前值、已经写进 prefs 的值。 */
type ZoomState = {
  /** 应用字号算出来的缩放；页面和它一样就说明没手动调过。 */
  uiZoom: number;
  /** 当前页面缩放。 */
  current: number;
  /** 已经写进 ui-prefs 的 zoom 字段：null 表示跟字号走。 */
  saved: number | null;
};
let mainZoom: ZoomState | undefined;
/** 「转到小黑」「追问」时主窗口还没建好，先存着，等主窗口页面来取。 */
let pendingHandoff: string | undefined;
/** 截图工具条点「发给小黑」时主窗口还没建好，先存着，等主窗口页面来取。 */
let pendingCaptureImage: ImageAttachment | undefined;
/** 点了定时任务的通知、但主窗口已经关了：先存着要打开的会话，新窗口的页面来取。 */
let pendingOpenSession: string | undefined;
let shuttingDown = false;
let shutdownComplete = false;

/**
 * 对话里那张浏览器卡片：会话 id → 卡片的 webContents。
 * 卡片是渲染进程里的一个 <webview>，这里只记 webContents，工具调用全在主进程做。
 */
const browserContents = new Map<string, WebContents>();
/** 工具已经开跑、卡片还没挂上时，在这里等它。 */
const browserWaiters = new Map<string, Set<() => void>>();
/** 「浏览器」页里已经接管过的标签（webContents id）：只接管一次，销毁时移除。 */
const webTabContents = new Set<number>();
/** 对话里浏览器卡片的网页显示比例：启动时从 ui-prefs 读，界面调了之后由 app:set-browser-zoom 更新。 */
let browserZoom = DEFAULT_BROWSER_ZOOM;
/** 侧栏「浏览器」页的网页显示比例：和卡片分开记，默认 100%，由 app:set-browser-page-zoom 更新。 */
let browserPageZoom = DEFAULT_BROWSER_PAGE_ZOOM;

app.setName('小黑');
// Windows 的 Toast 通知要靠 AppUserModelId 认应用，不设的话通知不显示。
app.setAppUserModelId('local.xiaohei.desktop');

/**
 * 渲染进程到本机 Agent Host 的请求同样受 Chromium「同一主机最多 6 条 HTTP/1.1 连接」的限制。
 * 多个会话并行跑时，每条运行占住一条流式连接，占满后确认、插话、停止都发不出去。
 * 这里对本机地址解除上限，并发上限由渲染进程的 MAX_PARALLEL_RUNS 决定。
 */
app.commandLine.appendSwitch('ignore-connections-limit', '127.0.0.1');

/**
 * 只允许一个实例。两个实例会各自建一个划词浮窗、各自监听全局选词，
 * 选一次词就并排弹出好几个工具栏。
 */
if (!app.requestSingleInstanceLock()) {
  console.log('[app] 已经有一个小黑在运行，这个实例退出');
  app.quit();
  process.exit(0);
}

// 用户又点了一次图标：把已经在跑的那个带到前面。
app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    // Host 没起来时也开窗口：开出来的是启动失败页，用户能直接重试。
    if (hostOrigin || hostFailure) void createWindow();
    return;
  }
  focusMainWindow();
});

app.on('activate', (_event, hasVisibleWindows) => {
  console.log(
    `[window] activate visible=${hasVisibleWindows} stoodAside=${stoodAside} panel=${selectionAssistant?.isPanelVisible() ?? false} pending=${approvalPending} main=${mainWindow?.isVisible() ?? false}`,
  );
  reclaimMainWindow();
});

/**
 * Cmd+Tab 不触发 activate：Electron 的 activate 只在点 Dock 图标、重新打开应用时才发，
 * 从 App 切换器切回来的那一下走 did-become-active。少了这条，主窗口被浮窗藏起来、
 * 被最小化或被关掉之后，Cmd+Tab 切到小黑就是一个空屏幕（只偶尔能靠 activate 撞上）。
 */
if (process.platform === 'darwin') {
  app.on('did-become-active', () => {
    console.log(
      `[window] did-become-active stoodAside=${stoodAside} panel=${selectionAssistant?.isPanelVisible() ?? false} main=${mainWindow?.isVisible() ?? false}`,
    );
    reclaimMainWindow();
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', (event) => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (shuttingDown) return;
  shuttingDown = true;
  disposeAssistants();
  void stopHost().finally(() => {
    shutdownComplete = true;
    app.quit();
  });
});

void app
  .whenReady()
  .then(async () => {
    openStartupLog(
      path.join(app.getPath('userData'), 'logs', 'startup.log'),
      `启动 packaged=${app.isPackaged} electron=${process.versions.electron} ${process.platform}`,
    );
    markStartup('app:ready');
    if (process.platform === 'darwin') app.dock?.setIcon(applicationIcon());
    // Windows / Linux 上界面全是自绘的，不要原生菜单栏（macOS 的 ⌘C / ⌘V 靠默认菜单，保留）。
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
    // 在前面就钉住：下面先建划词浮窗时没有普通窗口，晚设会让小黑从切换器里掉出去。
    ensureRegularActivationPolicy();
    // 跟随系统时，系统切了深浅：窗口底色跟着换（页面自己会收到 matchMedia 的通知）。
    nativeTheme.on('updated', syncWindowBackground);
    registerIpc();
    installPermissionGuards();
    const builtInfo = await readBuildInfo();
    appUpdate = new AppUpdateService({
      userDataDir: app.getPath('userData'),
      packaged: app.isPackaged,
      ...(builtInfo.commit ? { runningCommit: builtInfo.commit } : {}),
      ...(builtInfo.version ? { runningVersion: builtInfo.version } : {}),
      ...(builtInfo.dirty !== undefined ? { runningDirty: builtInfo.dirty } : {}),
      ...(builtInfo.worktreeHash ? { runningWorktreeHash: builtInfo.worktreeHash } : {}),
      // 开发模式下仓库就是启动服务的当前目录；打包版默认留空，由用户在设置里手动选。
      ...(app.isPackaged ? {} : { defaultRepoPath: process.cwd() }),
    });
    windowStates = loadWindowStates(path.join(app.getPath('userData'), 'window-state.json'));
    // 开机启动默认打开：每次启动按偏好重写一遍系统启动项，打包目录搬了、或者第一次升级到带这个开关的版本都能对上。
    const startupPrefs = await prefsStore().read();
    applyLaunchAtLogin(startupPrefs.launchAtLogin);
    modelSettings = await loadModelSettings({
      file: path.join(app.getPath('userData'), 'model-settings.json'),
      fallbackEnv: process.env,
      packaged: app.isPackaged,
    });
    markStartup('settings:loaded');
    // Host 起不来不弹窗、不退出：记下原因，主窗口改开启动失败页，按钮里可以重试。
    if (await ensureHost()) {
      startAssistants();
      markStartup('assistants:ready');
    }
    await createWindow();
  })
  .catch(async (error) => {
    // 连主窗口都开不出来才弹框：其它失败都进主页面里的启动失败页。
    recordHostFailure('启动失败', error);
    try {
      await createWindow();
    } catch (windowError) {
      dialog.showErrorBox('小黑启动失败', errorText(windowError));
      shuttingDown = true;
      void stopHost().finally(() => {
        shutdownComplete = true;
        app.quit();
      });
    }
  });

/** Host 起来之后才建划词、截图、贴图、OCR：它们都要 Host 的 origin 和 token。重试成功时会再调一次。 */
function startAssistants(): void {
  if (assistantsStarted) return;
  assistantsStarted = true;
  // 先建划词浮窗：它在启动时会让 dock 闪一下，放在主窗口出现之前。
  selectionAssistant = startSelectionAssistant({
    origin: hostOrigin,
    token: hostToken,
    preload: selectionPreloadEntry,
    settingsFile: path.join(app.getPath('userData'), 'selection-settings.json'),
    onHandoff: (draft) => void handoffToMainWindow(draft),
    onStatus: (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('selection:status', status);
    },
    onPanelShow: standAsideForPanel,
  });
  // 截图、贴图和 OCR 是一组：OCR 服务和贴图先起来，截图浮层要用它们。
  ocrService = createOcrService({
    hostEntry: ocrHostEntry,
    cwd: app.getAppPath(),
    dir: app.getPath('userData'),
  });
  const captureSaveDir = path.join(app.getPath('pictures'), '小黑截图');
  pinManager = createPinManager({
    origin: hostOrigin,
    token: hostToken,
    preload: pinPreloadEntry,
    saveDir: captureSaveDir,
    ocr: ocrService,
    ocrEngine: () => captureAssistant?.getStatus().ocrEngine ?? 'auto',
  });
  captureAssistant = startCaptureAssistant({
    origin: hostOrigin,
    token: hostToken,
    preload: capturePreloadEntry,
    settingsFile: path.join(app.getPath('userData'), 'capture-settings.json'),
    helperDir: app.getPath('userData'),
    saveDir: captureSaveDir,
    ocr: ocrService,
    pins: pinManager,
    hooks: {
      hideOwnWindows: hideOwnWindowsForCapture,
      sendImageToMain: (image) => void handoffImageToMainWindow(image),
      sendTextToMain: (text) => void handoffToMainWindow(text),
      onStatus: (status) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('capture:status', status);
      },
    },
  });
}

function disposeAssistants(): void {
  assistantsStarted = false;
  selectionAssistant?.dispose();
  selectionAssistant = undefined;
  captureAssistant?.dispose();
  captureAssistant = undefined;
  pinManager?.dispose();
  pinManager = undefined;
  ocrService?.dispose();
  ocrService = undefined;
}

/** 起一次 Host：成功才设 hostOrigin。失败会把子进程收掉并把原因抛出去，交给启动失败页。 */
async function startHost(settings: ModelSettingsStore): Promise<void> {
  await stopHost();
  hostToken = randomBytes(32).toString('base64url');
  hostOrigin = '';
  hostFailure = undefined;
  markStartup('host:fork');
  const child = utilityProcess.fork(hostEntry, [], {
    cwd: app.getAppPath(),
    // 模型配置以设置为准；设置里没填的项，hostEnv() 已经回落到环境变量。
    env: { ...definedEnvironment(process.env), ...settings.hostEnv() },
    stdio: 'pipe',
    serviceName: 'Xiaohei Agent Host',
  });
  host = child;

  child.stdout?.on('data', (chunk) => noteHostOutput('out', chunk));
  child.stderr?.on('data', (chunk) => noteHostOutput('err', chunk));

  child.on('message', (message: unknown) => {
    if (!isRecord(message)) return;
    if (message.type === 'browser-request') void handleBrowserRequest(message);
    else if (message.type === 'thumbnail-request') handleThumbnailRequest(message);
    else if (message.type === 'schedule-notice') showScheduleNotice(message.notice);
    // Host 自己记的时间点（引导壳、模块加载完、起服务、预热看板）：也落到同一份启动日志里。
    else if (message.type === 'timing' && typeof message.label === 'string') markStartup(`host:${message.label}`);
  });

  let port: number;
  try {
    port = await new Promise<number>((resolve, reject) => {
      // 引导壳还没起来（连 starting 都没收到）也算超时：壳很轻，正常几十毫秒就到。
      let timer = setTimeout(() => reject(new Error('Agent Host 没有回应')), HOST_START_TIMEOUT_MS);
      const finish = (fn: () => void) => {
        clearTimeout(timer);
        fn();
      };

      child.on('message', (message: unknown) => {
        if (!isRecord(message)) return;
        if (message.type === 'starting') {
          // 引导壳起来了：从这一刻起重新计时，加载重模块和起服务都算在这 45 秒里。
          markStartup('host:shell');
          clearTimeout(timer);
          timer = setTimeout(() => reject(new Error('Agent Host 启动超时')), HOST_START_TIMEOUT_MS);
          child.postMessage({
            type: 'start',
            dataDir: agentDataDir(),
            webRoot: path.join(app.getAppPath(), 'dist', 'renderer'),
            token: hostToken,
          });
        } else if (message.type === 'ready' && typeof message.port === 'number') {
          markStartup('host:ready');
          finish(() => resolve(message.port as number));
        } else if (message.type === 'fatal') {
          finish(() => reject(new Error(typeof message.error === 'string' ? message.error : 'Agent Host 启动失败')));
        }
      });
      child.once('exit', (code) => finish(() => reject(new Error(`Agent Host 提前退出（${code}）`))));
    });
  } catch (error) {
    // 起不来就把子进程收掉：留着只会白占内存，失败原因交给启动失败页。
    if (host === child) host = undefined;
    child.kill();
    throw error;
  }

  hostOrigin = `http://127.0.0.1:${port}`;
  await session.defaultSession.cookies.set({
    url: hostOrigin,
    name: 'xiaohei_session',
    value: hostToken,
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
  });

  child.on('exit', (code) => {
    if (shuttingDown || host !== child) return;
    host = undefined;
    hostOrigin = '';
    disposeAssistants();
    recordHostFailure('运行中退出', `Agent Host 已退出（${code}）`);
    void showStartupPage();
  });
}

/** 起 Host：成功返回 true；失败记下原因返回 false，不弹窗、不退出。 */
async function ensureHost(): Promise<boolean> {
  if (!modelSettings) return false;
  try {
    await startHost(modelSettings);
    return true;
  } catch (error) {
    recordHostFailure('启动 Agent Host', error);
    return false;
  }
}

/** 日志目录：启动计时和 Host 输出都落在这里，「打开日志目录」也用它。 */
function logsDir(): string {
  return path.join(app.getPath('userData'), 'logs');
}

/** Host 的输出：控制台照旧打一份，另外留尾部给启动失败页、落一份到 logs/host.log。 */
function noteHostOutput(stream: 'out' | 'err', chunk: unknown): void {
  const text = String(chunk).trimEnd();
  if (!text) return;
  if (stream === 'out') console.log(`[host] ${text}`);
  else console.error(`[host] ${text}`);
  for (const line of text.split('\n')) {
    hostLogTail.push(line);
    if (hostLogTail.length > HOST_LOG_TAIL_LIMIT) hostLogTail.shift();
  }
  void mkdir(logsDir(), { recursive: true })
    .then(() => appendFile(path.join(logsDir(), 'host.log'), `${text}\n`))
    .catch(() => undefined);
}

function recordHostFailure(phase: string, error: unknown): void {
  hostFailure = { phase, message: errorText(error) };
  markStartup(`host:failed ${phase} ${hostFailure.message}`);
}

function startupState(): StartupStateView {
  return { phase: hostFailure?.phase ?? '', message: hostFailure?.message ?? '', logs: [...hostLogTail] };
}

function startupPageFile(): string {
  return path.join(app.getAppPath(), 'dist', 'renderer', 'startup.html');
}

function startupPageUrl(): string {
  return pathToFileURL(startupPageFile()).href;
}

function isStartupPage(url: string): boolean {
  try {
    return new URL(url).href === startupPageUrl();
  } catch {
    return false;
  }
}

/** Host 没了：把主窗口换成启动失败页（窗口没开就开一个）。 */
async function showStartupPage(): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) {
    await createWindow();
    return;
  }
  await mainWindow.loadFile(startupPageFile());
}

/**
 * 定时任务有结果：发一条系统通知。窗口关了、不在前台时用户也能看到；点通知把窗口带到前台，
 * 并让页面打开对应的会话。Host 发来的内容不信：只认字符串，截断长度，会话 id 只认安全字符。
 */
function showScheduleNotice(value: unknown): void {
  if (!isRecord(value) || typeof value.title !== 'string' || typeof value.body !== 'string') return;
  if (!Notification.isSupported()) return;
  const sessionId = typeof value.sessionId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value.sessionId) ? value.sessionId : undefined;
  const notification = new Notification({ title: value.title.slice(0, 80), body: value.body.slice(0, 200) });
  notification.on('click', () => {
    void (async () => {
      // 窗口被关掉过就重开一个；新页面加载完会通过 schedule:take-open 取走这条。
      if (!mainWindow || mainWindow.isDestroyed()) {
        pendingOpenSession = sessionId;
        if (hostOrigin) await createWindow();
        return;
      }
      restoreAsideWindow();
      focusMainWindow();
      if (sessionId) mainWindow.webContents.send('schedule:open-session', sessionId);
    })();
  });
  notification.show();
}

/** Host 的数据目录：会话、记忆、界面偏好（ui-prefs.json）都在这里。 */
function agentDataDir(): string {
  return path.join(app.getPath('userData'), 'agent-data');
}

/** 读写界面偏好的那个文件；只建一次，主进程和设置页用的是同一份。 */
function prefsStore(): UiPrefsStore {
  return (uiPrefs ??= new UiPrefsStore(agentDataDir()));
}

/** 应用字号靠整页缩放：0.9～1.25 倍，对应 12～16px。 */
const ZOOM_RANGE = { min: 0.9, max: 1.25 } as const;
/** 连按缩放时等停手再落盘。 */
const ZOOM_SAVE_DELAY_MS = 250;

/**
 * 红绿灯跟着缩放挪：顶栏 56px 跟着放大，灯的中心要落在顶栏中线上（原来 y: 22 对应中线 28）。
 * 只在 macOS 有意义。
 */
function trafficLightPosition(zoom: number): { x: number; y: number } {
  return { x: 14, y: Math.round(22 + 28 * (zoom - 1)) };
}

/** 窗口底色：页面加载完之前那一帧就是它，亮暗切换时不会闪一下白。暗色两套配色各一个。 */
const WINDOW_BACKGROUNDS = { light: '#fcfdfc', dark: { gray: '#171717', mint: '#131715' } } as const;

function themeMode(value: unknown): ThemeMode {
  return value === 'light' || value === 'dark' ? value : 'system';
}

function darkStyle(value: unknown): DarkStyle {
  return value === 'mint' ? 'mint' : 'gray';
}

/**
 * 把外观模式落到系统主题上：原生控件（右键菜单、输入框候选字）和页面的 prefers-color-scheme 一起跟着变。
 * 'system' 就是交给系统，系统的深浅变了页面自己会收到 matchMedia 的通知。
 */
function applyNativeTheme(mode: ThemeMode, style: DarkStyle): void {
  nativeTheme.themeSource = mode;
  activeDarkStyle = style;
  syncWindowBackground();
}

/** 窗口底色跟着当前生效的深浅走：页面加载完之前、切换那一帧都不会闪白。 */
function syncWindowBackground(): void {
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  window.setBackgroundColor(
    nativeTheme.shouldUseDarkColors ? WINDOW_BACKGROUNDS.dark[activeDarkStyle] : WINDOW_BACKGROUNDS.light,
  );
}

async function createWindow(): Promise<void> {
  // activate 和 did-become-active 可能挨着来（Dock 双击、切换器回切），别建出两个窗口。
  if (mainWindow && !mainWindow.isDestroyed()) return;
  // 启动时就按存盘的缩放建窗口（cmd +/− 手动调的，没调过就跟应用字号），免得页面加载完再跳一下。
  const prefs = await prefsStore().read();
  const zoom = pageZoom(prefs.typography, prefs.zoom);  // 上次调过的尺寸和位置；第一次启动或记录失效时用默认值。
  browserZoom = cleanBrowserZoom(prefs.browserZoom);
  browserPageZoom = cleanBrowserZoom(prefs.browserPageZoom, DEFAULT_BROWSER_PAGE_ZOOM);
  const remembered = windowStates?.restore('main', { width: 920, height: 620 });
  const mode = themeMode(prefs.theme);
  const style = darkStyle(prefs.darkStyle);
  nativeTheme.themeSource = mode;
  activeDarkStyle = style;
  const window = new BrowserWindow({
    width: remembered?.width ?? 1400,
    height: remembered?.height ?? 900,
    ...(remembered?.position ?? {}),
    minWidth: 920,
    minHeight: 620,
    show: false,
    title: '小黑',
    icon: windowIcon(),
    // macOS 留系统的红绿灯；Windows / Linux 整条顶栏自己画（右上角三个按钮在页面里），不要系统那一条。
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: trafficLightPosition(zoom) }
      : { frame: false }),
    backgroundColor: nativeTheme.shouldUseDarkColors ? WINDOW_BACKGROUNDS.dark[style] : WINDOW_BACKGROUNDS.light,
    webPreferences: {
      preload: preloadEntry,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      // 对话里那张浏览器卡片是个 <webview>。只给它开这个开关，其它页面能力不开。
      webviewTag: true,
      zoomFactor: zoom,
    },
  });
  mainWindow = window;
  markStartup('window:created');
  mainZoom = { uiZoom: clampZoom(uiZoom(prefs.typography)), current: zoom, saved: prefs.zoom };
  windowStates?.track('main', window);
  trackPageZoom(window);
  // 窗口管理器也能改最大化状态（Win+↑、拖到屏幕上沿、双击顶栏）：页面靠这个换「最大化 / 还原」图标。
  window.on('maximize', () => window.webContents.send('window:maximized', true));
  window.on('unmaximize', () => window.webContents.send('window:maximized', false));

  // 卡片是外部网页，挂进来之前把能拿到的宿主能力全收掉；不是我们自己的卡片一律不挂。
  // 归属认两个特征之一：初始 src 里的会话标记，或者卡片专用的分区（Electron 可能把 about:blank 的 hash 抹掉）。
  window.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    const tagged = Boolean(sessionFromBrowserSrc(params.src ?? ''));
    if (!tagged && webPreferences.partition !== BROWSER_PARTITION) event.preventDefault();
  });

  window.webContents.on('will-navigate', (event, target) => {
    // 启动失败页是本地文件，放行它自己；其它一律只许留在 Host 的 origin 上。
    if (isStartupPage(target)) return;
    if (new URL(target).origin !== hostOrigin) event.preventDefault();
  });
  // 页面里想开新窗口的链接（window.open、中键、没被渲染层拦下的 target=_blank）：
  // 交给侧栏「浏览器」页开新标签。普通点击的链接由渲染层按点击规则直接处理，不走这里。
  window.webContents.setWindowOpenHandler(({ url: target }) => {
    if (isHttpUrl(target)) window.webContents.send('browser:open-url', target);
    return { action: 'deny' };
  });
  window.once('ready-to-show', () => {
    markStartup('window:shown');
    // 先最大化再显示，省掉一帧从小窗口跳大的闪烁。
    if (remembered?.maximized) window.maximize();
    window.show();
    if (process.platform === 'darwin') app.focus({ steal: true });
    window.focus();
  });
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = undefined;
    // 划词浮窗、贴图这些窗口一直活着（只是隐藏着），所以关掉主窗口并不会触发 window-all-closed，
    // 应用会带着一堆进程留在后台。Windows / Linux 上主窗口关了就该整个退出。
    if (process.platform !== 'darwin' && !shuttingDown) app.quit();
  });

  // Host 没起来就没有 origin 可加载：改开本地的启动失败页。
  if (hostOrigin) await window.loadURL(hostOrigin);
  else await window.loadFile(startupPageFile());
  markStartup('window:loaded');
}

/**
 * 接管 cmd +/−/0：自己缩放、自己记住，下次启动按它打开。
 * 键盘快捷键不走 zoom-changed（那个事件只给滚轮），所以在这里拦；
 * 桌面端每次启动 Host 换一个随机端口，Chromium 按 origin 存的 zoom 本来也留不住。
 */
function trackPageZoom(window: BrowserWindow): void {
  const contents = window.webContents;
  let timer: NodeJS.Timeout | undefined;

  const remember = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const state = mainZoom;
    if (!state || window.isDestroyed()) return;
    // 以页面上实际的值收尾：菜单里点 Zoom In、滚轮这类不走键盘的改动也能记下。
    const actual = cleanPageZoom(contents.getZoomFactor());
    if (actual !== null) state.current = actual;
    // 和字号算出来的一样就是没手动调过，存 null 让它继续跟字号走。
    const manual = manualPageZoom(state.current, state.uiZoom);
    if (manual === state.saved) return;
    state.saved = manual;
    void prefsStore()
      .write({ zoom: manual })
      .catch((error: unknown) => console.warn('[zoom] 缩放记忆保存失败', error));
  };

  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.alt) return;
    // macOS 用 command，其他平台用 control；按住不放连发，正好一档一档放大。
    if (!(process.platform === 'darwin' ? input.meta : input.control)) return;
    const state = mainZoom;
    if (!state) return;
    // 先和页面上的实际值对齐：菜单、滚轮改过的缩放也算数。
    const actual = cleanPageZoom(contents.getZoomFactor());
    if (actual !== null) state.current = actual;
    const current = state.current;
    const zoom = steppedZoom(current, input.key);
    if (zoom === null) return;
    // 拦下来：不然菜单里的 Zoom In/Out 还会再缩一次，一次按键跳两档。
    event.preventDefault();
    if (Math.abs(zoom - current) < 0.001) return;
    state.current = zoom;
    contents.setZoomFactor(zoom);
    if (process.platform === 'darwin') window.setWindowButtonPosition(trafficLightPosition(zoom));
    // 连按几下：等停手再写一次文件。
    if (timer) clearTimeout(timer);
    timer = setTimeout(remember, ZOOM_SAVE_DELAY_MS);
    timer.unref();
  });

  // 调完缩放常常就去干别的：失焦时落盘；关窗前补最后一档，别留在内存里。
  window.on('blur', remember);
  window.on('close', remember);
}

/**
 * 显式装网页权限处理函数：Electron 不设时会自动批准所有权限请求，外部网页要摄像头、麦克风、定位都会被直接放行。
 * 应用自己的页面（主窗口和划词浮窗，都是 hostOrigin）只放行 permissions.ts 白名单里的三个权限，
 * 浏览器卡片和「浏览器」页里的外部网站（persist:browser 分区）一律拒绝。请求和同步检查两个口径一起设。
 */
function installPermissionGuards(): void {
  const decide = (contents: WebContents | null, permission: string, url: string | undefined): boolean => {
    if (!contents) return false;
    return pagePermissionAllowed(permission, url, hostOrigin, contents.getType() === 'webview');
  };
  for (const own of [
    session.defaultSession,
    session.fromPartition(PANEL_PARTITION),
    session.fromPartition(CAPTURE_PARTITION),
    session.fromPartition(PIN_PARTITION),
  ]) {
    own.setPermissionRequestHandler((contents, permission, callback, details) => {
      callback(decide(contents, permission, details.requestingUrl || contents.getURL()));
    });
    own.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
      return decide(contents, permission, details.requestingUrl || requestingOrigin);
    });
  }
  const web = session.fromPartition(BROWSER_PARTITION);
  web.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  web.setPermissionCheckHandler(() => false);
}

function registerIpc(): void {
  // 渲染进程报启动时间点（脚本开始执行、首次渲染、首批数据到齐）：只认主窗口自己。
  ipcMain.on('startup:mark', (event, label: unknown) => {
    if (typeof label !== 'string' || !hostOrigin || event.sender !== mainWindow?.webContents) return;
    markStartup(`renderer:${label.replace(/[^\w.-]/g, '').slice(0, 40)}`);
  });

  // 启动失败页：只有它自己能调这四个，别的页面一律拒绝。
  ipcMain.handle('startup:state', (event) => {
    assertStartupPage(event);
    return startupState();
  });

  ipcMain.handle('startup:retry', async (event) => {
    assertStartupPage(event);
    if (await ensureHost()) {
      startAssistants();
      if (mainWindow && !mainWindow.isDestroyed()) await mainWindow.loadURL(hostOrigin);
    }
    return startupState();
  });

  ipcMain.handle('startup:relaunch', (event) => {
    assertStartupPage(event);
    app.relaunch();
    app.quit();
  });

  ipcMain.handle('startup:open-logs', async (event) => {
    assertStartupPage(event);
    await shell.openPath(logsDir());
  });

  ipcMain.handle('workspace:pick', async (event) => {
    const senderFrame = event.senderFrame;
    if (!senderFrame || !mainWindow) throw new Error('桌面窗口尚未准备好');
    assertOwnedRenderer(senderFrame.url);
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择一个项目目录',
      buttonLabel: '绑定仓库',
      properties: ['openDirectory'],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  ipcMain.handle('workspace:reveal', async (event, dir: unknown) => {
    assertOwnedEvent(event);
    // 只开目录、只用 showItemInFolder：它只在访达里选中，不会运行任何东西。
    // openPath 碰上 .app 这类「看起来是目录」的包会直接启动它，这里不用。
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('路径不对');
    const info = await stat(dir).catch(() => undefined);
    if (!info?.isDirectory()) throw new Error('这个目录不存在了');
    shell.showItemInFolder(dir);
  });

  // 卡片的 <webview> 挂上后，渲染进程把它的 webContents id 报过来：工具调用靠这个找页面。
  ipcMain.handle('browser:register', (event, sessionId: unknown, contentsId: unknown) => {
    assertOwnedEvent(event);
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 id 不对');
    if (typeof contentsId !== 'number') throw new Error('webContents id 不对');
    const contents = requireOwnedWebview(contentsId);
    hardenBrowserContents(contents);
    registerBrowserContents(sessionId, contents);
  });

  // 「浏览器」页里的标签：不属于任何会话，不进 browserContents，AI 的浏览器工具碰不到。
  ipcMain.handle('browser:tab-attach', (event, contentsId: unknown) => {
    assertOwnedEvent(event);
    if (typeof contentsId !== 'number') throw new Error('webContents id 不对');
    attachWebTab(requireOwnedWebview(contentsId));
  });

  // 读标签页的可见文字，给「问小黑」当上下文。只读，截断到上限。
  ipcMain.handle('browser:tab-text', async (event, contentsId: unknown) => {
    assertOwnedEvent(event);
    if (typeof contentsId !== 'number') throw new Error('webContents id 不对');
    const contents = requireOwnedWebview(contentsId);
    if (!webTabContents.has(contents.id)) throw new Error('不是浏览器页里的标签');
    const text = (await contents.executeJavaScript(PAGE_TEXT_SCRIPT, true)) as unknown;
    return typeof text === 'string' ? text.slice(0, PAGE_TEXT_LIMIT) : '';
  });

  // 重新打开收起来的卡片：页面由主进程加载，和工具调用走同一条路。
  ipcMain.handle('browser:load', async (event, sessionId: unknown, url: unknown) => {
    assertOwnedEvent(event);
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 id 不对');
    if (typeof url !== 'string') throw new Error('地址不对');
    const contents = await browserContentsFor(sessionId);
    await loadAndWait(contents, requireHttpUrl(url));
  });

  ipcMain.handle('app:is-packaged', (event) => {
    assertOwnedEvent(event);
    return app.isPackaged;
  });

  // 按住 ⌘ / Ctrl 点应用里的链接：交给系统默认浏览器。只放行 http(s)，别让别的协议借道。
  ipcMain.handle('app:open-external-link', async (event, url: unknown) => {
    assertOwnedEvent(event);
    if (typeof url !== 'string' || !isHttpUrl(url)) throw new Error('只能打开 http 或 https 链接');
    await shell.openExternal(url);
  });

  ipcMain.handle('app:get-launch-at-login', async (event) => {
    assertOwnedEvent(event);
    const prefs = await prefsStore().read();
    return launchAtLoginStatus(prefs.launchAtLogin);
  });

  ipcMain.handle('app:set-launch-at-login', async (event, enabled: unknown) => {
    assertOwnedEvent(event);
    if (typeof enabled !== 'boolean') throw new Error('开机启动的开关值不对');
    const prefs = await prefsStore().write({ launchAtLogin: enabled });
    applyLaunchAtLogin(prefs.launchAtLogin);
    return launchAtLoginStatus(prefs.launchAtLogin);
  });
  ipcMain.handle('app:focus-window', (event) => {
    assertOwnedEvent(event);
    focusMainWindow();
  });

  ipcMain.handle('app:request-attention', (event) => {
    assertOwnedEvent(event);
    // 等审批的时候用户可能在别的应用里，让 Dock 图标跳一下，别让任务干等。
    if (process.platform === 'darwin') app.dock?.bounce('informational');
  });

  // 对话里浏览器卡片的网页显示比例：只缩网页内容，卡片和窗口不动。AI 读页面、点按钮不走画面，不受影响。
  ipcMain.handle('app:set-browser-zoom', (event, factor: unknown) => {
    assertOwnedEvent(event);
    if (typeof factor !== 'number' || !Number.isFinite(factor)) throw new Error('缩放倍数不对');
    browserZoom = cleanBrowserZoom(factor);
    applyBrowserZoomToAll('card');
  });

  // 侧栏「浏览器」页的网页显示比例：用户自己调的，和对话里的卡片分开记、各缩各的。
  ipcMain.handle('app:set-browser-page-zoom', (event, factor: unknown) => {
    assertOwnedEvent(event);
    if (typeof factor !== 'number' || !Number.isFinite(factor)) throw new Error('缩放倍数不对');
    browserPageZoom = cleanBrowserZoom(factor, DEFAULT_BROWSER_PAGE_ZOOM);
    applyBrowserZoomToAll('page');
  });

  // 设置里改了应用字号：整页缩放，红绿灯跟着挪。只缩主窗口自己，网页标签和划词窗口不受影响。
  ipcMain.handle('app:set-zoom', (event, factor: unknown) => {
    assertOwnedEvent(event);
    if (typeof factor !== 'number' || !Number.isFinite(factor)) throw new Error('缩放倍数不对');
    const window = mainWindow;
    if (!window || window.isDestroyed()) return;
    const zoom = clampZoom(factor);
    // 改应用字号是显式设置：从这一刻起页面缩放跟字号走，之前 cmd +/− 手动调的值作废。
    if (mainZoom) {
      mainZoom.uiZoom = zoom;
      mainZoom.current = zoom;
      mainZoom.saved = null;
    }
    void prefsStore()
      .write({ zoom: null })
      .catch((error: unknown) => console.warn('[zoom] 缩放记忆保存失败', error));
    if (Math.abs(window.webContents.getZoomFactor() - zoom) < 0.001) return;
    window.webContents.setZoomFactor(zoom);
    if (process.platform === 'darwin') window.setWindowButtonPosition(trafficLightPosition(zoom));
  });

  // 顶栏右上角那三个按钮：最小化 / 最大化还原 / 关闭。macOS 上页面不画它们（用系统的红绿灯），这里也照样不拦。
  ipcMain.handle('window:control', (event, action: unknown) => {
    assertOwnedEvent(event);
    const window = mainWindow;
    if (!window || window.isDestroyed()) return false;
    if (action === 'minimize') window.minimize();
    else if (action === 'toggle-maximize') {
      if (window.isMaximized()) window.unmaximize();
      else window.maximize();
    } else if (action === 'close') window.close();
    else throw new Error('窗口操作不对');
    return window.isMaximized();
  });

  ipcMain.handle('window:maximized', (event) => {
    assertOwnedEvent(event);
    return mainWindow !== undefined && !mainWindow.isDestroyed() && mainWindow.isMaximized();
  });

  // 外观模式：原生控件和窗口底色跟着切。存盘由 Host 的 /api/prefs 负责，这里不写文件。
  ipcMain.handle('app:set-theme', (event, mode: unknown, style: unknown) => {
    assertOwnedEvent(event);
    applyNativeTheme(themeMode(mode), darkStyle(style));
  });

  ipcMain.handle('app:set-approval-pending', (event, pending: unknown) => {
    assertOwnedEvent(event);
    const next = pending === true;
    if (next === approvalPending) return;
    approvalPending = next;
    // 审批来了：之前被浮窗藏起来的主窗口先放回屏幕（不抢焦点），
    // 用户点 Dock 或 Cmd+Tab 时才有东西可切回来。
    if (next) restoreAsideWindow();
  });

  ipcMain.handle('selection:get-status', async (event) => {
    assertOwnedEvent(event);
    return selectionAssistant ? await selectionAssistant.getStatus() : UNSUPPORTED_SELECTION_STATUS;
  });

  ipcMain.handle('selection:update-settings', async (event, patch: unknown) => {
    assertOwnedEvent(event);
    if (!selectionAssistant) return UNSUPPORTED_SELECTION_STATUS;
    return await selectionAssistant.updateSettings(selectionSettingsPatch(patch));
  });

  ipcMain.handle('selection:open-accessibility', async (event) => {
    assertOwnedEvent(event);
    await selectionAssistant?.openAccessibilitySettings();
  });

  ipcMain.handle('selection:reveal-permission-app', async (event) => {
    assertOwnedEvent(event);
    await selectionAssistant?.revealPermissionApp();
  });

  ipcMain.handle('capture:get-status', (event) => {
    assertOwnedEvent(event);
    return captureAssistant ? captureAssistant.getStatus() : UNSUPPORTED_CAPTURE_STATUS;
  });

  ipcMain.handle('capture:update-settings', async (event, patch: unknown) => {
    assertOwnedEvent(event);
    if (!captureAssistant) return UNSUPPORTED_CAPTURE_STATUS;
    return await captureAssistant.updateSettings(patch);
  });

  ipcMain.handle('capture:start', (event) => {
    assertOwnedEvent(event);
    captureAssistant?.start();
  });

  ipcMain.handle('capture:take-image', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return null;
    const image = pendingCaptureImage ?? null;
    pendingCaptureImage = undefined;
    return image;
  });

  ipcMain.handle('model-settings:get', (event) => {
    assertOwnedEvent(event);
    if (!modelSettings) throw new Error('设置还没加载完');
    return modelSettings.view();
  });

  ipcMain.handle('model-settings:update', async (event, patch: unknown) => {
    assertOwnedEvent(event);
    if (!modelSettings) throw new Error('设置还没加载完');
    const view = await modelSettings.update(patch);
    // Host 每次请求都从环境变量取模型配置，推过去即可生效，不用重启。
    host?.postMessage({ type: 'config', env: modelSettings.hostEnv() });
    return view;
  });

  ipcMain.handle('selection:take-handoff', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return null;
    const draft = pendingHandoff ?? null;
    pendingHandoff = undefined;
    return draft;
  });

  ipcMain.handle('schedule:take-open', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return null;
    const sessionId = pendingOpenSession ?? null;
    pendingOpenSession = undefined;
    return sessionId;
  });

  ipcMain.handle('app-update:get', async (event) => {
    assertOwnedEvent(event);
    return await requireAppUpdate().view();
  });

  ipcMain.handle('app-update:pick-repo', async (event) => {
    assertOwnedEvent(event);
    if (!mainWindow) throw new Error('桌面窗口尚未准备好');
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择小黑代码仓库目录',
      buttonLabel: '选择仓库',
      properties: ['openDirectory'],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  ipcMain.handle('app-update:set-repo', async (event, repoPath: unknown) => {
    assertOwnedEvent(event);
    if (typeof repoPath !== 'string') throw new Error('仓库路径不对');
    return await requireAppUpdate().setRepo(repoPath);
  });

  ipcMain.handle('app-update:check', async (event) => {
    assertOwnedEvent(event);
    return await requireAppUpdate().check();
  });

  ipcMain.handle('app-update:check-local', async (event) => {
    assertOwnedEvent(event);
    return await requireAppUpdate().checkLocal();
  });

  ipcMain.handle('app-update:check-daily', async (event) => {
    assertOwnedEvent(event);
    return await requireAppUpdate().checkDaily();
  });

  ipcMain.handle('app-update:dismiss', async (event, signature: unknown) => {
    assertOwnedEvent(event);
    if (typeof signature !== 'string' || !signature.trim()) throw new Error('更新状态不对，先重新检查一次');
    await requireAppUpdate().dismiss(signature);
  });

  // 拉代码、构建、打包：进度按阶段推给设置页。真正替换 .app 在 install 里。
  ipcMain.handle('app-update:prepare', async (event) => {
    assertOwnedEvent(event);
    return await requireAppUpdate().prepare((progress) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app-update:progress', progress);
    });
  });

  ipcMain.handle('app-update:install', async (event) => {
    assertOwnedEvent(event);
    await requireAppUpdate().install();
    // 先让 IPC 回复送到页面，再退出；安装进程会等这个进程结束才替换 .app，然后打开新版本。
    setTimeout(() => app.quit(), 300);
  });
}

function requireAppUpdate(): AppUpdateService {
  if (!appUpdate) throw new Error('更新服务还没准备好');
  return appUpdate;
}

/** 开机启动能用的系统：Electron 只在 Windows 和 macOS 上管登录项，Linux 上设置页把开关灰掉。 */
function launchAtLoginSupported(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

function launchAtLoginStatus(enabled: boolean): LaunchAtLoginStatus {
  return { enabled, supported: launchAtLoginSupported(), packaged: app.isPackaged };
}

/**
 * 把开机启动写进系统登录项。
 * 打包后 process.execPath 就是小黑自己，不用传路径；Windows 开发模式下 process.execPath 是 electron.exe，
 * 光写它开机只会开一个空的 Electron，所以把项目目录当参数带上（等于 electron <项目目录>）。
 */
function applyLaunchAtLogin(enabled: boolean): void {
  if (!launchAtLoginSupported()) return;
  try {
    if (process.platform === 'win32' && !app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath, args: [app.getAppPath()] });
    } else {
      app.setLoginItemSettings({ openAtLogin: enabled });
    }
  } catch (error) {
    // 写不了启动项（权限、系统策略）不挡着应用启动或切换开关，记一条日志。
    console.warn('[app] 开机启动设置失败', error);
  }
}

/** 渲染进程传来的设置补丁只认布尔字段，其他一律丢掉。 */
function selectionSettingsPatch(value: unknown): Partial<SelectionSettings> {
  if (!isRecord(value)) return {};
  const patch: Partial<SelectionSettings> = {};
  if (typeof value.enabled === 'boolean') patch.enabled = value.enabled;
  if (typeof value.clipboardFallback === 'boolean') patch.clipboardFallback = value.clipboardFallback;
  if (typeof value.hoverTranslate === 'boolean') patch.hoverTranslate = value.hoverTranslate;
  return patch;
}

/**
 * 划词浮窗出现时主窗口让位。
 * 点击浮窗会让 macOS 激活小黑，激活时它会把小黑的窗口（以及窗口所在的桌面）切到前面，
 * 于是主窗口莫名其妙冒出来。所以浮窗出现前先把主窗口藏起来。
 *
 * 收起浮窗时不自动放回来：那一下同样会凭空冒出主窗口，用户点「关闭」也会看到它弹出来。
 * 放回来的时机是用户点 Dock 图标（此时已无可见窗口）或点「转到小黑」。
 */
let stoodAside = false;
/** 上一次划词浮窗让主窗口让位的时刻，用来区分「点浮窗引起的激活」和「用户切回小黑」。 */
let lastPanelShowAt = 0;
/** 有审批在等用户确认。这段时间划词浮窗不让位：主窗口藏起来的话，等确认的人反而切不回来。 */
let approvalPending = false;

/**
 * Cmd+Tab 只列「普通」级应用。可见窗口数归零（hide 主窗口、或启动时只有划词浮窗）时，
 * Chromium 会把激活策略降成 accessory，小黑就从 App 切换器里消失；showInactive() 只把窗口
 * 显示出来，不负责把策略升回去。状态一变就显式钉回 regular。
 */
function ensureRegularActivationPolicy(): void {
  if (process.platform === 'darwin') app.setActivationPolicy('regular');
}

function standAsideForPanel(): void {
  if (!mainWindow || mainWindow.isDestroyed() || stoodAside) return;
  // 有审批在等确认时不能让位：主窗口一藏，Cmd+Tab 切回来是空的，等着的审批反而看不见。
  if (approvalPending) return;
  if (!mainWindow.isVisible() || mainWindow.isMinimized() || mainWindow.isFocused()) return;
  stoodAside = true;
  lastPanelShowAt = Date.now();
  mainWindow.hide();
  ensureRegularActivationPolicy();
}

/**
 * 用户把小黑切到前面了（Cmd+Tab、点 Dock、重开应用）：屏幕上得有个主窗口。
 * 主窗口可能被划词浮窗让位藏起来了、被最小化了，或者干脆被关掉了，三种都放回来。
 */
function reclaimMainWindow(): void {
  // 点浮窗引起的激活不算：鼠标就在浮窗上，用户是在操作工具栏，别把主窗口顶出来。
  const panel = selectionAssistant;
  const interactingWithPanel =
    panel?.isPanelVisible() === true &&
    (Date.now() - lastPanelShowAt < PANEL_ACTIVATION_WINDOW_MS || panel.isPanelUnderCursor());
  if (interactingWithPanel) return;

  if (restoreAsideWindow(true)) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (hostOrigin) void createWindow();
    return;
  }
  // 不能用 hasVisibleWindows：浮窗可见时它也是 true，但那是浮窗，不是用户想回的主页面。
  if (!mainWindow.isVisible() || mainWindow.isMinimized()) focusMainWindow();
}

/** 把藏起来的主窗口放回屏幕。activate 为真时连焦点一起拿回来（用户主动切过来）。返回是否真的做了。 */
function restoreAsideWindow(activate = false): boolean {
  if (!stoodAside) return false;
  stoodAside = false;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (activate) {
      mainWindow.show();
      mainWindow.focus();
    } else {
      mainWindow.showInactive();
    }
    ensureRegularActivationPolicy();
  }
  return true;
}

/** 把主窗口摆到最前面并聚焦；被浮窗藏起来过的也一并放回来。 */
function focusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  stoodAside = false;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  ensureRegularActivationPolicy();
  if (process.platform === 'darwin') app.focus({ steal: true });
  mainWindow.focus();
}

/** 划词卡片点「转到小黑」「追问」（或截图 OCR 文字发给小黑）：把主窗口带到前台，把内容带进新的自由对话。 */
async function handoffToMainWindow(draft: string): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) {
    // 新窗口的页面订阅时会通过 selection:take-handoff 取走。
    pendingHandoff = draft;
    if (hostOrigin) await createWindow();
    return;
  }
  // 主窗口可能还躲在浮窗后面藏着。
  restoreAsideWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (process.platform === 'darwin') app.focus({ steal: true });
  mainWindow.webContents.send('selection:handoff', draft);
}

/** 截图工具条点「发给小黑」：把主窗口带到前台，把图挂进输入框。 */
async function handoffImageToMainWindow(image: ImageAttachment): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) {
    // 新窗口的页面订阅时会通过 capture:take-image 取走。
    pendingCaptureImage = image;
    if (hostOrigin) await createWindow();
    return;
  }
  restoreAsideWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (process.platform === 'darwin') app.focus({ steal: true });
  mainWindow.webContents.send('capture:image', image);
}

/**
 * 截图前把小黑自己的窗口藏起来：主窗口、划词浮窗和贴图都会进画面。
 * 返回恢复函数：原来在最前的窗口还它焦点，其余的不抢。
 */
function hideOwnWindowsForCapture(): () => void {
  const hidden: { window: BrowserWindow; focused: boolean }[] = [];
  for (const window of [mainWindow, ...(pinManager?.windows() ?? [])]) {
    if (!window || window.isDestroyed() || !window.isVisible()) continue;
    hidden.push({ window, focused: window.isFocused() });
    window.hide();
  }
  selectionAssistant?.hidePanel();
  return () => {
    for (const item of hidden) {
      if (item.window.isDestroyed()) continue;
      if (item.focused) item.window.show();
      else item.window.showInactive();
    }
  };
}

function assertOwnedEvent(event: { senderFrame: { url: string } | null }): void {
  if (!event.senderFrame) throw new Error('桌面窗口尚未准备好');
  assertOwnedRenderer(event.senderFrame.url);
}

function assertOwnedRenderer(url: string): void {
  if (!hostOrigin || new URL(url).origin !== hostOrigin) throw new Error('拒绝未知页面调用桌面能力');
}

/** 启动失败页的四个能力只认主窗口里的那个本地页面，别的页面（含浏览器卡片）一律拒绝。 */
function assertStartupPage(event: { senderFrame: { url: string } | null; sender: WebContents }): void {
  const url = event.senderFrame?.url ?? '';
  if (!mainWindow || event.sender !== mainWindow.webContents || !isStartupPage(url)) {
    throw new Error('拒绝未知页面调用启动能力');
  }
}

async function stopHost(): Promise<void> {
  if (!host) return;
  const child = host;
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      child.kill();
      resolve();
    }, 2500);
    child.on('message', (message: unknown) => {
      if (isRecord(message) && message.type === 'shutdown-complete') {
        clearTimeout(timeout);
        resolve();
      }
    });
    child.postMessage({ type: 'shutdown' });
  });
  host = undefined;
}

/**
 * Host 要一张图的缩略图。Host 在 utility 进程里用不了 nativeImage，所以交给这里缩成长边 THUMBNAIL_EDGE 的缩略图（不透明 JPEG，带透明 PNG）。
 * 缩不了（图本来就小、解不开）回 null，Host 会改发原图。图来自已认证的会话记录，不是网页内容。
 */
function handleThumbnailRequest(message: Record<string, unknown>): void {
  const id = typeof message.id === 'number' ? message.id : 0;
  const reply = (data: Uint8Array | null, mimeType?: string) =>
    host?.postMessage({ type: 'thumbnail-result', id, data, mimeType });
  try {
    if (!(message.data instanceof Uint8Array)) return reply(null);
    const image = nativeImage.createFromBuffer(Buffer.from(message.data));
    const { width, height } = image.getSize();
    if (image.isEmpty() || Math.max(width, height) <= THUMBNAIL_EDGE) return reply(null);
    const resized = image.resize(
      width >= height ? { width: THUMBNAIL_EDGE, quality: 'good' } : { height: THUMBNAIL_EDGE, quality: 'good' },
    );
    // 带透明就用 PNG：JPEG 没有透明，会把透明区域变成黑色。缩完只有几十万字节，扫一遍很快。
    const pixels = resized.toBitmap();
    let opaque = true;
    for (let index = 3; index < pixels.length; index += 4) {
      if (pixels[index] !== 255) {
        opaque = false;
        break;
      }
    }
    if (opaque) reply(new Uint8Array(resized.toJPEG(THUMBNAIL_QUALITY)), 'image/jpeg');
    else reply(new Uint8Array(resized.toPNG()), 'image/png');
  } catch {
    reply(null);
  }
}

async function handleBrowserRequest(message: Record<string, unknown>): Promise<void> {
  const id = typeof message.id === 'number' ? message.id : 0;
  const method = typeof message.method === 'string' ? message.method : '';
  const params = isRecord(message.params) ? message.params : {};
  const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
  try {
    if (!sessionId) throw new Error('浏览器操作没带会话 id');
    const result = await withTimeout(
      runBrowserCommand(method, params, sessionId),
      BROWSER_COMMAND_TIMEOUT_MS,
      `浏览器操作超时：${method}`,
    );
    host?.postMessage({ type: 'browser-result', id, ok: true, result });
  } catch (error) {
    host?.postMessage({ type: 'browser-result', id, ok: false, error: errorText(error) });
  }
}

async function runBrowserCommand(
  method: string,
  params: Record<string, unknown>,
  sessionId: string,
): Promise<unknown> {
  const contents = await browserContentsFor(sessionId);
  switch (method) {
    case 'open': {
      const url = optionalText(params.url);
      if (url) await loadAndWait(contents, requireHttpUrl(url));
      else await ensureBrowserPage(contents);
      return currentPage(contents);
    }
    case 'navigate': {
      await loadAndWait(contents, requireHttpUrl(requiredText(params.url, 'url')));
      return currentPage(contents);
    }
    case 'snapshot': {
      await ensureBrowserPage(contents);
      return await contents.executeJavaScript(SNAPSHOT_SCRIPT, true);
    }
    case 'click': {
      await ensureBrowserPage(contents);
      const selector = requiredText(params.selector, 'selector');
      const result = (await contents.executeJavaScript(clickScript(selector), true)) as {
        ok?: boolean;
        error?: string;
      };
      if (!result || result.ok !== true) throw new Error(result?.error ?? '点击失败');
      return result;
    }
    case 'type': {
      await ensureBrowserPage(contents);
      const selector = requiredText(params.selector, 'selector');
      const text = requiredText(params.text, 'text');
      const submit = params.submit === true;
      const result = (await contents.executeJavaScript(typeScript(selector, text, submit), true)) as {
        ok?: boolean;
        error?: string;
      };
      if (!result || result.ok !== true) throw new Error(result?.error ?? '输入失败');
      return result;
    }
    case 'wait_for': {
      await ensureBrowserPage(contents);
      return await waitForText(contents, requiredText(params.text, 'text'), clampTimeout(params.timeoutMs));
    }
    default:
      throw new Error(`未知的浏览器操作：${method}`);
  }
}

/** 两类内置浏览器的网页：对话里 AI 用的卡片，和用户自己的「浏览器」页，比例各记各的。 */
type GuestKind = 'card' | 'page';

function guestZoom(kind: GuestKind): number {
  return kind === 'card' ? browserZoom : browserPageZoom;
}

/** 给一个浏览器网页设上对应那一类的当前比例。 */
function applyGuestZoom(contents: WebContents, kind: GuestKind): void {
  if (!contents.isDestroyed()) contents.setZoomFactor(guestZoom(kind));
}

/**
 * 给浏览器网页设上当前比例，并跟着每次导航重设：Chromium 会按站点各记一份缩放，
 * 跳到另一个站点时不重设就会跳回 100%。
 */
function keepGuestZoom(contents: WebContents, kind: GuestKind): void {
  applyGuestZoom(contents, kind);
  const apply = () => applyGuestZoom(contents, kind);
  contents.on('did-navigate', apply);
  contents.on('dom-ready', apply);
  contents.on('did-finish-load', apply);
}

/** 比例改了之后，只更新对应的那一类：对话卡片，或者「浏览器」页标签。 */
function applyBrowserZoomToAll(kind: GuestKind): void {
  if (kind === 'card') {
    for (const contents of browserContents.values()) applyGuestZoom(contents, 'card');
    return;
  }
  for (const id of webTabContents) {
    const contents = webContents.fromId(id);
    if (contents) applyGuestZoom(contents, 'page');
  }
}

/** 卡片挂上来了就登记；等它的工具调用在这里被叫醒。 */
function registerBrowserContents(sessionId: string, contents: WebContents): void {
  browserContents.set(sessionId, contents);
  keepGuestZoom(contents, 'card');
  const waiters = browserWaiters.get(sessionId);
  if (waiters) {
    browserWaiters.delete(sessionId);
    for (const wake of waiters) wake();
  }
  contents.once('destroyed', () => {
    if (browserContents.get(sessionId) === contents) browserContents.delete(sessionId);
  });
}

/**
 * 这个会话的浏览器卡片。卡片是渲染进程收到 tool.started 才建的，
 * 工具可能先到一步，这里等它挂上再操作。
 */
async function browserContentsFor(sessionId: string): Promise<WebContents> {
  const current = browserContents.get(sessionId);
  if (current && !current.isDestroyed()) return current;
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const waiters = browserWaiters.get(sessionId) ?? new Set<() => void>();
    browserWaiters.set(sessionId, waiters);
    const wake = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      waiters.delete(wake);
      if (waiters.size === 0) browserWaiters.delete(sessionId);
      reject(new Error('浏览器卡片没有挂上来，先在对话里打开浏览器'));
    }, BROWSER_ATTACH_TIMEOUT_MS);
    waiters.add(wake);
  });
  const contents = browserContents.get(sessionId);
  if (!contents || contents.isDestroyed()) throw new Error('浏览器卡片已经关掉了');
  return contents;
}

/** agent 直接读页面时卡片可能还停在空白页，先补上默认页再操作。 */
async function ensureBrowserPage(contents: WebContents): Promise<void> {
  if (!isHttpUrl(contents.getURL())) await loadAndWait(contents, BROWSER_HOME_URL).catch(() => undefined);
}

function currentPage(contents: WebContents): { url: string; title: string } {
  return { url: contents.getURL(), title: contents.getTitle() };
}

/**
 * 渲染进程报上来的 webContents 必须是主窗口里那个 <webview>：
 * 别让页面把自己的 webContents 冒充成浏览器。
 */
function requireOwnedWebview(contentsId: number): WebContents {
  const contents = webContents.fromId(contentsId);
  if (!contents || contents.isDestroyed() || contents.getType() !== 'webview') {
    throw new Error('不是浏览器页面');
  }
  if (contents.hostWebContents !== mainWindow?.webContents) throw new Error('不是主窗口里的页面');
  return contents;
}

/** DeepSeek 会按 UA 里的 Electron 标识判定「使用环境异常」，这里用干净的 Chrome UA。 */
function hardenBrowserContents(contents: WebContents): void {
  contents.setUserAgent(chromeUserAgent());
  // 网页里的 window.open 不新开窗口，改成这个页面自己跳。
  contents.setWindowOpenHandler(({ url: target }) => {
    if (isHttpUrl(target)) void contents.loadURL(target).catch(() => undefined);
    return { action: 'deny' };
  });
}

/**
 * 「浏览器」页里的标签：藏掉内嵌标识，网页想开的新窗口转成新标签，右键给一个原生菜单。
 * webview 没有默认的右键菜单，不接管的话连复制都没有。
 */
function attachWebTab(contents: WebContents): void {
  if (webTabContents.has(contents.id)) return;
  webTabContents.add(contents.id);
  contents.once('destroyed', () => webTabContents.delete(contents.id));
  keepGuestZoom(contents, 'page');

  contents.setUserAgent(chromeUserAgent());
  contents.setWindowOpenHandler(({ url: target }) => {
    if (isHttpUrl(target)) sendBrowserTabEvent({ type: 'open-tab', contentsId: contents.id, url: target });
    return { action: 'deny' };
  });
  contents.on('context-menu', (_event, params) => showWebTabMenu(contents, params));
}

function sendBrowserTabEvent(event: BrowserTabEvent): void {
  const target = mainWindow?.webContents;
  if (target && !target.isDestroyed()) target.send('browser:tab-event', event);
}

function showWebTabMenu(contents: WebContents, params: ContextMenuParams): void {
  const selection = params.selectionText.trim();
  const template: MenuItemConstructorOptions[] = [];
  const section = (items: MenuItemConstructorOptions[]) => {
    if (items.length === 0) return;
    if (template.length > 0) template.push({ type: 'separator' });
    template.push(...items);
  };

  if (selection) {
    section([
      {
        label: '问小黑',
        click: () => sendBrowserTabEvent({ type: 'ask', contentsId: contents.id, text: selection }),
      },
    ]);
  }
  if (params.linkURL && isHttpUrl(params.linkURL)) {
    const link = params.linkURL;
    section([
      {
        label: '在新标签页中打开链接',
        click: () => sendBrowserTabEvent({ type: 'open-tab', contentsId: contents.id, url: link }),
      },
      { label: '复制链接地址', click: () => clipboard.writeText(link) },
    ]);
  }
  if (params.isEditable) {
    section([
      { label: '剪切', enabled: params.editFlags.canCut, click: () => contents.cut() },
      { label: '复制', enabled: params.editFlags.canCopy, click: () => contents.copy() },
      { label: '粘贴', enabled: params.editFlags.canPaste, click: () => contents.paste() },
      { label: '全选', enabled: params.editFlags.canSelectAll, click: () => contents.selectAll() },
    ]);
  } else if (selection) {
    section([{ label: '复制', click: () => contents.copy() }]);
  }
  const history = contents.navigationHistory;
  section([
    { label: '后退', enabled: history.canGoBack(), click: () => history.goBack() },
    { label: '前进', enabled: history.canGoForward(), click: () => history.goForward() },
    { label: '重新加载', click: () => contents.reload() },
  ]);

  if (mainWindow) Menu.buildFromTemplate(template).popup({ window: mainWindow });
}

function chromeUserAgent(): string {
  const platform =
    process.platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : process.platform === 'win32'
        ? 'Windows NT 10.0; Win64; x64'
        : 'X11; Linux x86_64';
  const major = process.versions.chrome.split('.')[0] ?? '120';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function loadAndWait(contents: WebContents, url: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error) => {
      clearTimeout(timer);
      contents.off('did-finish-load', onFinish);
      contents.off('did-fail-load', onFail);
      if (error) reject(error);
      else resolve();
    };
    const onFinish = () => finish();
    const onFail = (
      _event: unknown,
      code: number,
      description: string,
      _validatedUrl: string,
      isMainFrame: boolean,
    ) => {
      if (!isMainFrame) return;
      // -3 是被新的导航取代（例如默认页还没完就被 agent 的地址覆盖），不算失败。
      if (code === -3) return;
      finish(new Error(`页面加载失败：${description}（${code}）`));
    };
    timer = setTimeout(() => finish(new Error(`页面加载超时：${url}`)), 30_000);
    contents.on('did-finish-load', onFinish);
    contents.on('did-fail-load', onFail);
    contents.loadURL(url).catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}

async function waitForText(
  contents: WebContents,
  text: string,
  timeoutMs: number,
): Promise<{ found: boolean }> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const body = (await contents.executeJavaScript('document.body ? document.body.innerText : ""', true)) as unknown;
    if (typeof body === 'string' && body.includes(text)) return { found: true };
    if (Date.now() >= deadline) return { found: false };
    await delay(400);
  }
}

function requireHttpUrl(input: string): string {
  const raw = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input) ? input : `https://${input}`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`地址不合法：${input}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`只支持 http/https 地址：${input}`);
  return url.toString();
}

function clampZoom(value: number): number {
  return Math.min(ZOOM_RANGE.max, Math.max(ZOOM_RANGE.min, value));
}

function requiredText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`缺少 ${name}`);
  return value;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function clampTimeout(value: unknown): number {
  const ms = typeof value === 'number' && Number.isFinite(value) ? value : 10_000;
  return Math.min(30_000, Math.max(500, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function applicationIcon(): string {
  return path.join(app.getAppPath(), 'public', 'logo-app.png');
}

/**
 * 窗口图标。Windows 用构建时生成的多尺寸 .ico：直接把 1024 的 logo-app.png 传给 BrowserWindow，
 * Electron 会造一个 1024×1024 的 HICON，任务栏认不了这么大的图标，会退回系统默认的白纸文档图标；
 * 而且 logo-app.png 是给 macOS 留过边距的画布，放到 Windows 上也显小。
 */
function windowIcon(): string {
  if (process.platform === 'win32') return path.join(app.getAppPath(), 'dist', 'desktop', 'xiaohei.ico');
  return applicationIcon();
}

function definedEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 读构建时写入 dist/desktop/build-info.json 的快照；老构建没有这文件或字段时缺省。 */
async function readBuildInfo(): Promise<{ commit?: string; version?: string; dirty?: boolean; worktreeHash?: string }> {
  try {
    const parsed = JSON.parse(await readFile(path.join(distDir, 'build-info.json'), 'utf8')) as unknown;
    if (!isRecord(parsed)) return {};
    const commit =
      typeof parsed.commitFull === 'string' && parsed.commitFull.trim()
        ? parsed.commitFull.trim()
        : typeof parsed.commit === 'string' && parsed.commit.trim()
          ? parsed.commit.trim()
          : undefined;
    const version = typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : undefined;
    const dirty = typeof parsed.dirty === 'boolean' ? parsed.dirty : undefined;
    const worktreeHash =
      typeof parsed.worktreeHash === 'string' && parsed.worktreeHash.trim() ? parsed.worktreeHash.trim() : undefined;
    return {
      ...(commit ? { commit } : {}),
      ...(version ? { version } : {}),
      ...(dirty !== undefined ? { dirty } : {}),
      ...(worktreeHash ? { worktreeHash } : {}),
    };
  } catch {
    // 没构建过或旧版打包没有 build-info.json
  }
  return {};
}
