import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  AppUpdateCheck,
  AppUpdatePrepareResult,
  AppUpdateProgress,
  AppUpdateView,
  BrowserTabEvent,
  CaptureStatus,
  DesktopBridge,
  ImageAttachment,
  LaunchAtLoginStatus,
  ModelSettingsView,
  SelectionStatus,
  StartupStateView,
} from '../src/desktop/protocol.ts';

const bridge: DesktopBridge = {
  pickWorkspace: () => ipcRenderer.invoke('workspace:pick') as Promise<string | null>,
  loadBrowser: (sessionId, url) => ipcRenderer.invoke('browser:load', sessionId, url) as Promise<void>,
  registerBrowser: (sessionId, webContentsId) =>
    ipcRenderer.invoke('browser:register', sessionId, webContentsId) as Promise<void>,
  attachBrowserTab: (webContentsId) => ipcRenderer.invoke('browser:tab-attach', webContentsId) as Promise<void>,
  readBrowserTabText: (webContentsId) => ipcRenderer.invoke('browser:tab-text', webContentsId) as Promise<string>,
  onBrowserTabEvent: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: BrowserTabEvent) => listener(payload);
    ipcRenderer.on('browser:tab-event', handler);
    return () => ipcRenderer.off('browser:tab-event', handler);
  },
  onOpenWebUrl: (listener) => {
    const handler = (_event: IpcRendererEvent, url: unknown) => {
      if (typeof url === 'string') listener(url);
    };
    ipcRenderer.on('browser:open-url', handler);
    return () => ipcRenderer.off('browser:open-url', handler);
  },
  openExternalLink: (url) => ipcRenderer.invoke('app:open-external-link', url) as Promise<void>,
  isPackaged: () => ipcRenderer.invoke('app:is-packaged') as Promise<boolean>,
  onSelectionHandoff: (listener) => {
    const handler = (_event: IpcRendererEvent, draft: unknown) => {
      if (typeof draft === 'string') listener(draft);
    };
    ipcRenderer.on('selection:handoff', handler);
    // 主窗口是因为「转到小黑」才新建的，草稿在主进程里排队，订阅时取走。
    void (ipcRenderer.invoke('selection:take-handoff') as Promise<unknown>).then((draft) => {
      if (typeof draft === 'string') listener(draft);
    });
    return () => ipcRenderer.off('selection:handoff', handler);
  },
  onOpenSession: (listener) => {
    const handler = (_event: IpcRendererEvent, sessionId: unknown) => {
      if (typeof sessionId === 'string') listener(sessionId);
    };
    ipcRenderer.on('schedule:open-session', handler);
    // 点通知时窗口已经关了：新窗口是因为这条通知才开的，要打开的会话在主进程里排队，订阅时取走。
    void (ipcRenderer.invoke('schedule:take-open') as Promise<unknown>).then((sessionId) => {
      if (typeof sessionId === 'string') listener(sessionId);
    });
    return () => ipcRenderer.off('schedule:open-session', handler);
  },
  getSelectionStatus: () => ipcRenderer.invoke('selection:get-status') as Promise<SelectionStatus>,
  updateSelectionSettings: (patch) =>
    ipcRenderer.invoke('selection:update-settings', patch) as Promise<SelectionStatus>,
  onSelectionStatus: (listener) => {
    const handler = (_event: IpcRendererEvent, status: SelectionStatus) => listener(status);
    ipcRenderer.on('selection:status', handler);
    return () => ipcRenderer.off('selection:status', handler);
  },
  openAccessibilitySettings: () => ipcRenderer.invoke('selection:open-accessibility') as Promise<void>,
  revealPermissionApp: () => ipcRenderer.invoke('selection:reveal-permission-app') as Promise<void>,
  getModelSettings: () => ipcRenderer.invoke('model-settings:get') as Promise<ModelSettingsView>,
  updateModelSettings: (patch) => ipcRenderer.invoke('model-settings:update', patch) as Promise<ModelSettingsView>,
  revealInFinder: (dir) => ipcRenderer.invoke('workspace:reveal', dir) as Promise<void>,
  focusWindow: () => ipcRenderer.invoke('app:focus-window') as Promise<void>,
  requestAttention: () => ipcRenderer.invoke('app:request-attention') as Promise<void>,
  setApprovalPending: (pending) => ipcRenderer.invoke('app:set-approval-pending', pending) as Promise<void>,
  setZoom: (factor) => ipcRenderer.invoke('app:set-zoom', factor) as Promise<void>,
  setBrowserZoom: (factor) => ipcRenderer.invoke('app:set-browser-zoom', factor) as Promise<void>,
  setBrowserPageZoom: (factor) => ipcRenderer.invoke('app:set-browser-page-zoom', factor) as Promise<void>,
  windowControl: (action) => ipcRenderer.invoke('window:control', action) as Promise<boolean>,
  windowMaximized: () => ipcRenderer.invoke('window:maximized') as Promise<boolean>,
  onWindowMaximized: (listener) => {
    const handler = (_event: IpcRendererEvent, maximized: boolean) => listener(maximized === true);
    ipcRenderer.on('window:maximized', handler);
    return () => ipcRenderer.off('window:maximized', handler);
  },
  setTheme: (theme, darkStyle) => ipcRenderer.invoke('app:set-theme', theme, darkStyle) as Promise<void>,
  getCaptureStatus: () => ipcRenderer.invoke('capture:get-status') as Promise<CaptureStatus>,
  updateCaptureSettings: (patch) => ipcRenderer.invoke('capture:update-settings', patch) as Promise<CaptureStatus>,
  onCaptureStatus: (listener) => {
    const handler = (_event: IpcRendererEvent, status: CaptureStatus) => listener(status);
    ipcRenderer.on('capture:status', handler);
    return () => ipcRenderer.off('capture:status', handler);
  },
  startCapture: () => ipcRenderer.invoke('capture:start') as Promise<void>,
  onCaptureImage: (listener) => {
    const handler = (_event: IpcRendererEvent, image: ImageAttachment) => listener(image);
    ipcRenderer.on('capture:image', handler);
    // 主窗口是因为「发给小黑」才新建的，图在主进程里排队，订阅时取走。
    void (ipcRenderer.invoke('capture:take-image') as Promise<unknown>).then((image) => {
      if (image && typeof image === 'object') listener(image as ImageAttachment);
    });
    return () => ipcRenderer.off('capture:image', handler);
  },
  getLaunchAtLogin: () => ipcRenderer.invoke('app:get-launch-at-login') as Promise<LaunchAtLoginStatus>,
  setLaunchAtLogin: (enabled) => ipcRenderer.invoke('app:set-launch-at-login', enabled) as Promise<LaunchAtLoginStatus>,
  markStartup: (label) => {
    ipcRenderer.send('startup:mark', label);
  },
  getStartupState: () => ipcRenderer.invoke('startup:state') as Promise<StartupStateView>,
  retryStartup: () => ipcRenderer.invoke('startup:retry') as Promise<StartupStateView>,
  relaunchApp: () => ipcRenderer.invoke('startup:relaunch') as Promise<void>,
  openLogsDir: () => ipcRenderer.invoke('startup:open-logs') as Promise<void>,
  getAppUpdate: () => ipcRenderer.invoke('app-update:get') as Promise<AppUpdateView>,
  pickAppUpdateRepo: () => ipcRenderer.invoke('app-update:pick-repo') as Promise<string | null>,
  setAppUpdateRepo: (repoPath) => ipcRenderer.invoke('app-update:set-repo', repoPath) as Promise<AppUpdateView>,
  checkAppUpdate: () => ipcRenderer.invoke('app-update:check') as Promise<AppUpdateCheck>,
  checkLocalAppUpdate: () => ipcRenderer.invoke('app-update:check-local') as Promise<AppUpdateCheck>,
  checkDailyAppUpdate: () => ipcRenderer.invoke('app-update:check-daily') as Promise<AppUpdateCheck>,
  dismissAppUpdate: (signature) => ipcRenderer.invoke('app-update:dismiss', signature) as Promise<void>,
  prepareAppUpdate: () => ipcRenderer.invoke('app-update:prepare') as Promise<AppUpdatePrepareResult>,
  installAppUpdate: () => ipcRenderer.invoke('app-update:install') as Promise<void>,
  onAppUpdateProgress: (listener) => {
    const handler = (_event: IpcRendererEvent, progress: AppUpdateProgress) => listener(progress);
    ipcRenderer.on('app-update:progress', handler);
    return () => ipcRenderer.off('app-update:progress', handler);
  },
};

contextBridge.exposeInMainWorld('xiaoheiDesktop', bridge);
