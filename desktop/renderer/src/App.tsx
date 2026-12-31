import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AppearancePrefs,
  AppUpdateCheck,
  ApprovalDecision,
  ApprovalMode,
  CommanderAgentId,
  CommanderModelOptions,
  CommanderTaskView,
  CommanderView,
  ContextPartKey,
  HostEvent,
  ImageAttachment,
  LocatedPathView,
  SessionView,
  SkillView,
  TimelineItem,
  WorkspaceView,
} from '../../../src/desktop/protocol.ts';
import { linkHttpUrl } from '../../../src/desktop/app-links.ts';
import { hasAppUpdate } from '../../../src/desktop/app-update-state.ts';
import { classifyFile } from '../../../src/desktop/file-kinds.ts';
import { DEFAULT_COMMANDER_SQUAD, squadMembers, squadOf } from '../../../src/desktop/commander-squad.ts';
import { basenameOf, dirnameOf, localDisplayPath } from '../../../src/desktop/preview-paths.ts';
import { parseModelRef, resolveEffort, type EffortLevel } from '../../../src/model-config.ts';
import {
  answerApproval,
  answerCommanderApproval,
  archiveSession,
  attachRun,
  bindWorkspace,
  cancelRun,
  clearSessionFinished,
  clearSessionInterrupted,
  createCommanderSession,
  createSession,
  deleteSession,
  fetchCommanderModels,
  fetchRunMemory,
  forkSession,
  getApprovalMode,
  getLastModel,
  getSidebarOpen,
  getMeta,
  getAppearance,
  listSessions,
  listSkills,
  listWorkspaces,
  loadTimeline,
  loadBrowser,
  mergeCommanderTask,
  pickWorkspace,
  pinSession,
  renameSession,
  revealInFinder,
  saveApprovalMode,
  saveLastModel,
  saveSidebarOpen,
  saveAppearance,
  setSessionModel,
  steerRun,
  stopCommanderTask,
  streamChat,
  streamCompact,
  undoMemory,
  updateCommanderModels,
  updateCommanderSquad,
} from './api.ts';
import { BrowserDock, type DockBrowser } from './BrowserDock.tsx';
import { ApprovalInbox, type RemoteApproval } from './ApprovalInbox.tsx';
import { CommanderRail } from './CommanderRail.tsx';
import { COMMANDER_RAIL_WIDTH, FALLBACK_COMMANDER_AGENTS } from './commander-rail.ts';
import { agentLogos } from './agent-logos.ts';
import { Composer, type QueuedMessage } from './Composer.tsx';
import { ContentHeader } from './ContentHeader.tsx';
import { ContextPanel, lastContextUsage, usePanelToggle, useScopeContext } from './ContextPanel.tsx';
import { ContextViewer } from './ContextViewer.tsx';
import { useGitBranch } from './git-branch.ts';
import { sessionImageUrl } from './session-image-url.ts';
import { conversationViewFor } from './session-view.ts';
import { createSitePreviewUrl } from './files-api.ts';
import { Conversation } from './Conversation.tsx';
import { BrowserPage, type WebLocalPage, type WebRequest } from './BrowserPage.tsx';
import { PreviewPage, type PreviewMode, type PreviewRequest } from './PreviewPage.tsx';
import { Icon } from './Icon.tsx';
import { InAppSelection } from './InAppSelection.tsx';
import { ModelSettings } from './ModelSettings.tsx';
import { costRatios, providerNames, useModelCatalog } from './model-store.ts';
import { SchedulePage } from './SchedulePage.tsx';
import { MemoryPage } from './MemoryPage.tsx';
import { fetchPendingCount } from './memory-api.ts';
import { ScheduleRunBanner } from './ScheduleRunBanner.tsx';
import { SidebarToggle } from './SidebarToggle.tsx';
import { useAvatarMood } from './use-avatar-mood.ts';
import { XiaoheiAvatar } from './XiaoheiAvatar.tsx';
import { useXiaoheiFlight } from './xiaohei-flight.tsx';
import { DEFAULT_APPEARANCE, applyBrowserPageZoom, applyBrowserZoom, applyTheme, applyTypography, codeThemeFor, watchSystemTheme, withMatchingCodeTheme } from './appearance.ts';
import { ownsRunSlot, type RunEventMeta, type RunFollow } from './run-events.ts';
import { isUnusedSession, SessionSidebar, type PageVisit, type RunMark } from './SessionSidebar.tsx';
import { hideSeenWorkDone, sessionWorkMarks } from './commander-work.ts';
import type { SettingsGroupId } from './SettingsGroups.tsx';
import {
  addMemoryItem,
  applyHostEvent,
  closeBrowserCard,
  dropLocalUserItem,
  localUserItem,
  mergeLoaded,
  patchBrowserCard,
  pendingApprovals,
  reopenBrowserCard,
  visibleTimeline,
} from './timeline.ts';
import { toolProgress, toolStopped } from './tool-labels.ts';
import { WindowControls } from './WindowControls.tsx';
import { workspaceLabels } from './workspace-labels.ts';

/**
 * 最多几个会话同时跑。每个运行占着一条流式连接，Chromium 对同一主机默认最多开 6 条 HTTP/1.1 连接，
 * 占满后确认、插话、停止这些请求都发不出去。主进程已用 --ignore-connections-limit 对本机 Agent Host
 * 解除这个上限（见 desktop/main.ts），所以这里可以让 6 个会话同时跑。
 */
const MAX_PARALLEL_RUNS = 6;

/** 一个正在跑的会话。 */
type LiveRun = {
  /** Host 发来 run.started 之前为 null，这时还不能插话、停止、确认。 */
  runId: string | null;
  /** 这次运行从哪一刻开始，顶栏显示已用时长。 */
  startedAt: number;
  status: string;
};

const NO_ITEMS: TimelineItem[] = [];
const NO_QUEUE: QueuedMessage[] = [];
/** 切走的时间线最多留几个没在跑的会话：切回刚看过的直接命中，不用重新加载。 */
const TIMELINE_CACHE_SIZE = 4;
let queueSeq = 0;

export function App() {
  const [modelId, setModelId] = useState('正在连接模型');
  /** 设置里的「会话模型」：没记过模型的老会话用它，没选过模型时新对话也用它。 */
  const [defaultModelId, setDefaultModelId] = useState('');
  /** 输入框里上一次选的模型，存在 Host 的 ui-prefs.json；新对话从它开始。空字符串表示还没选过。 */
  const [lastModelId, setLastModelId] = useState('');
  /** 设置里勾选的模型，输入框的模型下拉只列这些。浏览器预览拿不到，为空。 */
  const [enabledModels, setEnabledModels] = useState<string[]>([]);
  /** 各模型的模型倍率（0.08X 这样的），显示在输入框的模型下拉里；和设置页的模型列表共用一次拉取。 */
  const catalog = useModelCatalog().catalog;
  const ratios = costRatios(catalog);
  const modelProviderNames = providerNames(catalog);
  /** 每个模型记住的思考强度，存在主进程的设置里。浏览器预览拿不到，为 null，输入框不显示。 */
  const [efforts, setEfforts] = useState<Record<string, EffortLevel> | null>(null);
  /** 每个模型记住的上下文上限（token 数，0 = 不限），存在主进程的设置里。浏览器预览拿不到，为 null，输入框不显示。 */
  const [contextLimits, setContextLimits] = useState<Record<string, number> | null>(null);
  /** 确认模式，存在 Host 的 ui-prefs.json，所有会话共用。还没读到时为 null，输入框不显示。 */
  const [approvalMode, setApprovalMode] = useState<ApprovalMode | null>(null);
  /** 外观（三种字体、代码配色、预览页的显示方式），存在 Host 的 ui-prefs.json。还没读到时先用默认。 */
  const [appearance, setAppearance] = useState<AppearancePrefs>(DEFAULT_APPEARANCE);
  /** 右侧显示会话、设置页（模型、划词等），还是浏览器页（web）。 */
  const [view, setView] = useState<'chat' | 'settings' | 'web' | 'preview' | 'schedule' | 'memory' | 'commander'>('chat');
  /** 指挥官的任务列表、worker 可用性和指挥官会话 id（SSE 实时更新）。 */
  const [commanderView, setCommanderView] = useState<CommanderView | null>(null);
  /** 还没更新上、等着看的条数（自动更新没写成的、被撤回的）：侧栏「记忆」按钮上的数字。 */
  const [memoryPending, setMemoryPending] = useState(0);
  /** 浏览器页同理：第一次点开才建，之后标签一直留着。 */
  const [webMounted, setWebMounted] = useState(false);
  /** 从应用里点的链接要在浏览器页开的地址；nonce 变了才算一次新请求。 */
  const [webRequest, setWebRequest] = useState<WebRequest | null>(null);
  /**
   * 代码预览页：右栏仓库卡片上的按钮、或者对话里点回复中的路径打开。第一次打开才建，之后标签、展开的目录都留着。
   * previewWorkspace 是正在预览的仓库；从自由对话里点开仓库外的文件、之前又没看过仓库时为 null。
   */
  const [previewMounted, setPreviewMounted] = useState(false);
  const [previewWorkspace, setPreviewWorkspace] = useState<WorkspaceView | null>(null);
  /** 这次进来要停在「文件」还是「变更」，或者要打开哪个文件。 */
  const [previewRequest, setPreviewRequest] = useState<PreviewRequest | null>(null);
  /** 设置页上次停在哪个分组：切走再回来还在那一组。只记在这次运行里。 */
  const [settingsGroup, setSettingsGroup] = useState<SettingsGroupId>('model');
  /** 最近一次更新检查；有更新时左下角显示一键更新入口。 */
  const [appUpdateCheck, setAppUpdateCheck] = useState<AppUpdateCheck | null>(null);
  /** 点左下角更新就自增，关于页据此自动开始打包。 */
  const [appUpdateRequest, setAppUpdateRequest] = useState(0);
  /**
   * 侧栏导航用：最近打开过的应用内页面，key → 最近一次进入的时间。
   * 只在这次运行里记：浏览器页、预览页、记忆页、定时页本身也常驻，回来时上次的东西都还在。
   */
  const [recentPages, setRecentPages] = useState<Record<string, number>>({});
  /** 主目录（Host 给的）：预览仓库外的文件时路径写成 ~/…。 */
  const [home, setHome] = useState('');
  /** 右栏上下文分项点开看原文的那一项；null 是详情抽屉关着。 */
  const [contextPart, setContextPart] = useState<ContextPartKey | null>(null);
  /** 网关地址和 API key 是否都有了；没有时第一次打开直接进设置页。 */
  const [configured, setConfigured] = useState(true);
  const [workspaces, setWorkspaces] = useState<WorkspaceView[]>([]);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionView[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  /** 指挥官草稿：空间下拉选了「指挥官」、还没发第一条消息（sessionId 仍为 null）。 */
  const [draftCommander, setDraftCommander] = useState(false);
  /** 指挥官草稿的队伍：每次新建都回到默认四人（1B）。 */
  const [draftSquad, setDraftSquad] = useState<string[]>([...DEFAULT_COMMANDER_SQUAD]);
  /** 指挥官草稿的派单模型：只存改过的角色，没改的全走默认 auto。 */
  const [draftModels, setDraftModels] = useState<Partial<Record<CommanderAgentId, string>>>({});
  /** 派单时四类角色各自可选的模型（打开指挥官会话 / 草稿时从 Host 取一次）。 */
  const [dispatchModelOptions, setDispatchModelOptions] = useState<Partial<CommanderModelOptions>>({});
  /**
   * 按会话存的时间线：正在看的、正在跑的，外加最近看过的几个（切回秒开）。
   * 跑着的会话切走后事件照样画进去，切回来不用重新加载，等确认的卡片也还在。
   */
  const [timelines, setTimelines] = useState<Record<string, TimelineItem[]>>({});
  /** 正在跑的会话，按会话 id。不同会话可以同时跑；同一个会话同一时间只有一个运行，Host 也这么限制。 */
  const [runs, setRuns] = useState<Record<string, LiveRun>>({});
  /** 已经看过的指挥官任务完成勾：会话 id → 看过的那个完成时刻（毫秒）。不落盘，点开看过就收。 */
  const [seenWorkDone, setSeenWorkDone] = useState<Record<string, number>>({});
  /** Host 的构建时刻和启动时刻，设置页显示出来：改完代码没重新构建 / 没重启时一眼能看出来。 */
  const [buildInfo, setBuildInfo] = useState<{ builtAt: string; startedAt: string } | null>(null);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  /** 划词「引用」「追问」「转到小黑」待加进输入框的引用内容。输入框取走就清掉，所以切页、重新挂载都不会重复追加。 */
  const [quote, setQuote] = useState<{ text: string; nonce: number } | null>(null);
  /** 截图工具条点「发给小黑」带过来的图；nonce 保证同一张图来两次也会各加一次。 */
  const [incomingImage, setIncomingImage] = useState<{ image: ImageAttachment; nonce: number } | null>(null);
  /** 点提问气泡下的「编辑」待放回输入框的内容。同样取走就清掉，不重复填。 */
  const [editRequest, setEditRequest] = useState<{ text: string; images?: ImageAttachment[]; nonce: number } | null>(null);
  const desktop = Boolean(window.xiaoheiDesktop);
  /**
   * 侧边栏收不收起来：默认展开，用户点顶栏按钮或 ⌘B / Ctrl+B 切换后记进 Host 的 ui-prefs.json。
   * 收起后会话区顶到左边，macOS 的红绿灯会压到顶栏标题上，所以收起时按钮和留白都要算上它。
   */
  const [sidebarOpen, setSidebarOpen] = useState(true);
  /** 最新开合的同步副本：快捷键监听只挂一次，回调里读它才不会被渲染闭包拖住。 */
  const sidebarOpenRef = useRef(sidebarOpen);
  sidebarOpenRef.current = sidebarOpen;
  /** 改侧栏开合并记住选择：界面立刻变，同时写进 Host 的 ui-prefs.json。 */
  function changeSidebar(open: boolean): void {
    if (sidebarOpenRef.current === open) return;
    sidebarOpenRef.current = open;
    setSidebarOpen(open);
    void saveSidebarOpen(open).catch(() => undefined);
  }
  function toggleSidebar(): void {
    changeSidebar(!sidebarOpenRef.current);
  }
  /** 桌面端在 macOS 上：左上角有红绿灯，收起侧栏后要给它让位置。浏览器预览里没有。 */
  const macWindow = desktop && /Mac/i.test(navigator.userAgent);
  /** 打包好的应用为 true；开发时的预览（含浏览器预览）为 false。 */
  const [packaged, setPackaged] = useState(false);
  const loadVersion = useRef(0);
  /** 已经处理过「任务完成要回传结果」的任务（taskId:status），免得重复拉会话列表。 */
  const reportedTasksRef = useRef<Set<string>>(new Set());
  const viewedSessionRef = useRef<string | null>(null);
  viewedSessionRef.current = sessionId;
  /** 事件回调里判断现在停在哪个页：停在设置页时任务跑完，结果其实还没露过面。 */
  const viewRef = useRef(view);
  viewRef.current = view;
  /** runs 的同步副本：几条流的事件交错到达，判断和更新都以它为准，不受渲染闭包过期影响。 */
  const runsRef = useRef<Record<string, LiveRun>>({});
  /** 事件回调里取会话标题用，回调是发问那一刻建的，直接读 sessions 会拿到旧列表。 */
  const sessionsRef = useRef<SessionView[]>([]);
  sessionsRef.current = sessions;
  /** 时间线的同步副本：确认失败时判断那条确认是不是已经被别的入口批过了。 */
  const timelinesRef = useRef<Record<string, TimelineItem[]>>({});
  timelinesRef.current = timelines;
  /** 切到还没加载完的会话时先接着显示上一屏，加载完再换，免得闪一下空页面。 */
  const shownRef = useRef<TimelineItem[]>(NO_ITEMS);
  /** 这屏时间线属于哪个会话：Conversation 的 key 跟着它，切会话加载中不会拿旧内容重挂载。 */
  const shownSessionRef = useRef<string | null>(null);
  /** 最近看过的会话 id，最新的在前：切走时保留这几个的时间线，切回秒开。 */
  const recentTimelinesRef = useRef<string[]>([]);
  /** 每条缓存时间线载入时会话的 updatedAt：会话在别处更新过，切回去时后台再拉一次。 */
  const timelineStampsRef = useRef<Record<string, string>>({});
  /**
   * 按会话排着的消息：这一轮正常做完就自动发下一条，被停掉或失败时留着等你点「发送」。
   * 只存在内存里，关掉应用就没了。ref 是同步副本：自动发发生在上一轮的收尾里，那时的闭包是旧的。
   */
  const [queues, setQueues] = useState<Record<string, QueuedMessage[]>>({});
  const queuesRef = useRef<Record<string, QueuedMessage[]>>({});
  /** 这一轮发过的插话，按发出顺序。Host 收尾时报「最后几条没送到」，按这个名单找回原文和图。 */
  const steerLogRef = useRef<Record<string, QueuedMessage[]>>({});
  /** 每个会话上一轮怎么结束的：只有正常做完才自动发排队的。 */
  const outcomeRef = useRef<Record<string, 'completed' | 'stopped'>>({});
  /** 自动发排队时用最新一次渲染的 startRun，事件回调拿到的是当前的状态。 */
  const startRunRef = useRef(startRun);
  startRunRef.current = startRun;

  const loadedItems = sessionId ? timelines[sessionId] : undefined;
  // 切到还没加载完的会话时先接着显示上一屏；这屏数据属于哪个会话，Conversation 的 key 就跟着谁，
  // 免得把旧会话的条目挂到新会话的组件上重新渲染一遍。
  const showingSession = sessionId === null ? null : loadedItems !== undefined ? sessionId : shownSessionRef.current;
  const items = sessionId === null ? NO_ITEMS : (loadedItems ?? shownRef.current);
  if (sessionId === null || loadedItems !== undefined) {
    shownRef.current = items;
    shownSessionRef.current = showingSession;
  }
  /**
   * 传给 Conversation 的回调走一层稳定的转发：App 每次渲染都会给新函数，但对话里几千条消息
   * 不该因为侧栏、任务状态这些无关状态变化跟着重渲染。ref 每次渲染更新，转发函数永远调最新闭包。
   */
  const conversationActions = {
    onOpenFile: openMentionedPath,
    onApproval: (_toolCallId: string, approvalId: string, decision: ApprovalDecision, rule?: string): Promise<boolean> =>
      showingSession ? decideApproval(showingSession, approvalId, decision, rule) : Promise.resolve(false),
    onUndoMemory: async (memoryId: string): Promise<void> => {
      if (showingSession) await undoMemoryChange(showingSession, memoryId);
    },
    onContinue: (): void => continueInterrupted(showingSession),
    onDismissInterrupted: (): void => void dismissInterrupted(showingSession),
    onFork: (item: Extract<TimelineItem, { kind: 'assistant' }>): void => void forkFromReply(item, showingSession),
    onOpenFork: selectSession,
    onEdit: editUserMessage,
    onBrowserReopen: (cardId: string): void => reopenBrowser(cardId, showingSession),
    onBrowserClose: (cardId: string): void => closeBrowser(cardId, showingSession),
    onBrowserZoom: (browserZoom: number): void => updateAppearance({ browserZoom }),
  };
  const conversationActionsRef = useRef(conversationActions);
  conversationActionsRef.current = conversationActions;
  const stableActions = useMemo(
    () => ({
      onOpenFile: (target: LocatedPathView, line?: number) => conversationActionsRef.current.onOpenFile(target, line),
      onApproval: (toolCallId: string, approvalId: string, decision: ApprovalDecision, rule?: string) =>
        conversationActionsRef.current.onApproval(toolCallId, approvalId, decision, rule),
      onUndoMemory: (memoryId: string) => conversationActionsRef.current.onUndoMemory(memoryId),
      onContinue: () => conversationActionsRef.current.onContinue(),
      onDismissInterrupted: () => conversationActionsRef.current.onDismissInterrupted(),
      onFork: (item: Extract<TimelineItem, { kind: 'assistant' }>) => conversationActionsRef.current.onFork(item),
      onOpenFork: (id: string) => conversationActionsRef.current.onOpenFork(id),
      onEdit: (item: Extract<TimelineItem, { kind: 'user' }>) => conversationActionsRef.current.onEdit(item),
      onBrowserReopen: (cardId: string) => conversationActionsRef.current.onBrowserReopen(cardId),
      onBrowserClose: (cardId: string) => conversationActionsRef.current.onBrowserClose(cardId),
      onBrowserZoom: (zoom: number) => conversationActionsRef.current.onBrowserZoom(zoom),
    }),
    [],
  );
  /**
   * 所有正在显示的浏览器卡片（跨会话）。网页本身挂在 BrowserDock 里，不跟着会话切走：
   * 后台会话的浏览器工具还要用，所以只把位置挪到屏幕外，页面不销毁。
   */
  const liveBrowsers = useMemo<DockBrowser[]>(() => {
    const cards: DockBrowser[] = [];
    for (const [id, list] of Object.entries(timelines)) {
      for (const item of list) {
        if (item.kind !== 'browser' || item.state !== 'live') continue;
        cards.push({ sessionId: id, cardId: item.id, url: item.url });
        break;
      }
    }
    return cards;
  }, [timelines]);
  const viewedRun = sessionId ? runs[sessionId] : undefined;
  const runCount = Object.keys(runs).length;
  /** 当前会话模型的思考强度：没记过或者记的档位这个模型没有，就用它的默认档。 */
  const effort = efforts ? resolveEffort(modelId, efforts[modelId]) : null;
  /** 当前会话模型的上下文上限：没记过就是不限。 */
  const contextLimit = contextLimits ? (contextLimits[modelId] ?? 0) : null;
  const workspace = useMemo(
    () => workspaces.find((item) => item.id === workspaceId),
    [workspaceId, workspaces],
  );
  /** 对话区这屏数据所属会话的仓库：切到没加载完的会话时先显示上一屏，路径链接按上一屏的仓库算。 */
  const shownWorkspace = useMemo(() => {
    if (showingSession === sessionId) return workspace;
    const shownSession = sessions.find((item) => item.id === showingSession);
    return shownSession?.workspaceId ? workspaces.find((item) => item.id === shownSession.workspaceId) : undefined;
  }, [showingSession, sessionId, workspace, sessions, workspaces]);
  const session = useMemo(
    () => sessions.find((item) => item.id === sessionId),
    [sessionId, sessions],
  );
  /** 当前指挥官会话的队伍（普通会话为 undefined）。 */
  const currentSquad = session?.commander === true ? squadOf(session.commanderSquad) : undefined;
  /** 右栏队伍条用的队伍：指挥官会话用会话自己的，草稿用草稿的。 */
  const shownSquad = currentSquad ?? (draftCommander && !sessionId ? draftSquad : undefined);
  /** 现在是不是在看指挥官（会话或草稿）：是的话需要拉一次派单模型的候选目录。 */
  const showCommander = session?.commander === true || (draftCommander && !sessionId);
  useEffect(() => {
    if (!showCommander) return;
    let alive = true;
    fetchCommanderModels()
      .then((options) => {
        if (alive) setDispatchModelOptions(options);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [showCommander]);
  /** 当前指挥官会话的任务：按发起会话（originSessionId）过滤，多个子对话互不串。 */
  const commanderTasks = useMemo(
    () =>
      session?.commander === true
        ? (commanderView?.tasks ?? []).filter((task) => task.originSessionId === session.id)
        : [],
    [commanderView, session],
  );
  /** 当前仓库在界面上的名字：和别的仓库重名时带上父目录；指挥官草稿 / 指挥官会话显示「指挥官」。 */
  const scopeName = useMemo(() => {
    if (session?.commander === true) return '指挥官';
    if (draftCommander && !sessionId) return '指挥官';
    return workspace ? (workspaceLabels(workspaces).get(workspace.id) ?? workspace.name) : '自由对话';
  }, [session, draftCommander, sessionId, workspace, workspaces]);
  /** 现在停在哪一页的键：对话页是 null；仓库代码页带仓库 id。 */
  const pageKey =
    view === 'web'
      ? 'web'
      : view === 'settings'
        ? 'settings'
        : view === 'memory'
          ? 'memory'
          : view === 'schedule'
            ? 'schedule'
            : view === 'preview'
              ? previewWorkspace
                ? `preview:${previewWorkspace.id}`
                : 'preview'
              : null;
  // 切到哪一页就记下那一刻：从哪个入口进去的（左下角图标、仓库分组头、右栏卡片、对话里的路径）都算。
  useEffect(() => {
    if (!pageKey) return;
    setRecentPages((current) => ({ ...current, [pageKey]: Date.now() }));
  }, [pageKey]);
  /** 导航组里的条目：侧栏按最近进入时间倒序排。 */
  const pageVisits = useMemo<PageVisit[]>(
    () => Object.entries(recentPages).map(([key, at]) => ({ key, at })),
    [recentPages],
  );
  /** 归档的会话按最近更新在前，交给设置页的「已归档会话」列表。 */
  const archivedSessions = useMemo(
    () => sessions.filter((item) => Boolean(item.archivedAt)).sort(byUpdatedAt),
    [sessions],
  );
  /**
   * 输入框打 @ 弹出的 worker 列表：
   * - 指挥官会话 / 指挥官草稿：列当前队伍的成员（多人时带序号，如「小黑 2」），只列入队的；
   * - 其他会话：四类 worker（SSE 还没连上时先用四个固定的）。
   */
  const mentionAgents = useMemo(() => {
    const activeSession = sessions.find((item) => item.id === sessionId);
    const squad = activeSession?.commander
      ? squadOf(activeSession.commanderSquad)
      : draftCommander && !sessionId
        ? draftSquad
        : undefined;
    if (squad) {
      return squadMembers(squad).map((member) => {
        const agent = commanderView?.agents.find((item) => item.id === member.kind);
        return {
          id: member.id,
          name: member.name,
          detail: agent?.available === false ? '不可用' : (agent?.detail ?? ''),
          logo: agentLogos[member.kind],
        };
      });
    }
    return commanderView && commanderView.agents.length > 0
      ? commanderView.agents.map((agent) => ({
          id: agent.id,
          name: agent.name,
          detail: agent.available ? agent.detail : '不可用',
          logo: agentLogos[agent.id],
        }))
      : FALLBACK_COMMANDER_AGENTS.map((agent) => ({
          id: agent.id,
          name: agent.name,
          detail: agent.detail,
          logo: agentLogos[agent.id],
        }));
  }, [commanderView, sessions, sessionId, draftCommander, draftSquad]);
  const isEmpty = useMemo(() => visibleTimeline(items).length === 0, [items]);
  const avatar = useAvatarMood({ sessionKey: sessionId, running: Boolean(viewedRun), items });
  /** 首页发出第一句话时，中间的小黑飞到右侧栏顶上。 */
  const flight = useXiaoheiFlight();
  /** 本轮（最后一次提问之后）已经跑了几圈模型响应。 */
  const turnRounds = useMemo(() => countTurnRounds(items), [items]);
  const waiting = useMemo(() => pendingApprovals(items) > 0, [items]);
  /**
   * 右侧栏：开关、当前空间的分支/变更/skill，和这个会话最后一次回复占了多少上下文。
   * 新会话（还没建会话）不给右栏，所以拿 sessionId 当开关；收起时也不用去拉数据。
   */
  const panel = usePanelToggle(Boolean(sessionId));
  /**
   * 指挥官页的右栏（小队 + 任务）单独记开关：和普通会话的上下文栏互不影响，
   * 收起一侧不会连带把另一侧也收掉。窄窗口下同样默认收起、打开是浮层。
   */
  const squadPanel = usePanelToggle(showCommander);
  const scopeContext = useScopeContext(workspace?.id ?? null, ready && (panel.open || view === 'commander'), sessionId);
  const contextUsage = useMemo(() => lastContextUsage(items), [items]);
  /** 正在跑或并发运行的会话已满时，右栏的压缩按钮灰掉并说明原因。 */
  const compactBlocked = viewedRun
    ? '这一轮结束后才能压缩'
    : runCount >= MAX_PARALLEL_RUNS
      ? `已有 ${runCount} 个会话在运行，等其中一个结束才能压缩`
      : undefined;
  /** 详情抽屉要的三样：最后一次回复的实际用量、模型的窗口、固定部分的估算。少一样就不开抽屉。 */
  const knownContext = useMemo(() => {
    const tokens = contextUsage && contextUsage !== 'compacted' ? contextUsage.tokens : null;
    const window = scopeContext.context?.contextWindow ?? null;
    const breakdown = scopeContext.context?.breakdown ?? null;
    return tokens && window && breakdown ? { tokens, contextWindow: window, breakdown } : null;
  }, [contextUsage, scopeContext.context]);
  const gitBranch = useGitBranch(workspace?.id ?? null, Boolean(viewedRun));
  // 换会话就收起上下文详情：抽屉里看的是上一个会话的提示词和消息原文。
  useEffect(() => setContextPart(null), [sessionId]);
  // 选中了某个会话（点侧栏 / 系统通知 / 发完第一条消息）：指挥官草稿就不用继续占着了。
  useEffect(() => {
    if (sessionId) setDraftCommander(false);
  }, [sessionId]);
  /**
   * 加 ⌘B 收放侧边栏，加 ⌘⌥B 收放右侧栏（和 VS Code 的主 / 辅助侧重栏一个手感）。
   * 按住 ⌥ 时 event.key 变成特殊字符（⌥B 是 ∫），认键只能看 code；Ctrl 也给 Windows 用。
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'KeyB' || event.shiftKey || !(event.metaKey || event.ctrlKey)) return;
      event.preventDefault();
      if (event.altKey) {
        // 草稿也算指挥官页：右栏同样归 squadPanel 管。
        if (showCommander) squadPanel.toggle();
        else panel.toggle();
      } else {
        toggleSidebar();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [panel.toggle, squadPanel.toggle, showCommander]);
  /** 侧栏上每个在跑的会话：在干活，还是在等你确认。 */
  const runMarks = useMemo(() => {
    const marks: Record<string, RunMark> = {};
    for (const id of Object.keys(runs)) {
      marks[id] = pendingApprovals(timelines[id] ?? NO_ITEMS) > 0 ? 'waiting' : 'running';
    }
    // 定时任务在后台跑起来、或者别的窗口发起的运行，这边还没接回来：先按会话上挂着的 activeRun 显示状态。
    for (const item of sessions) {
      if (marks[item.id]) continue;
      if (item.activeRun) marks[item.id] = item.activeRun.waiting ? 'waiting' : 'running';
    }
    return marks;
  }, [runs, timelines, sessions]);
  /** 会话派出去的指挥官任务状态：有 agent 在干活、等你确认，还是都收工了（侧栏行尾的绿点 / 完成勾）。 */
  const rawWorkMarks = useMemo(() => sessionWorkMarks(commanderView?.tasks ?? []), [commanderView]);
  /** 看过的完成勾收掉，跟会话自己的「做完没看」一样点开就清。 */
  const workMarks = useMemo(() => hideSeenWorkDone(rawWorkMarks, seenWorkDone), [rawWorkMarks, seenWorkDone]);
  /**
   * 该在浮层里冒出来的确认：别的会话在等你，正在看的那个不算——那份确认就在对话里。
   * 切到设置页时聊天区是隐藏的，所以当前会话也要浮出来。
   */
  const remoteApprovals = useMemo(() => {
    const list: RemoteApproval[] = [];
    const chatVisible = view === 'chat' || view === 'commander';
    for (const [id, items] of Object.entries(timelines)) {
      if (id === sessionId && chatVisible) continue;
      const runId = runs[id]?.runId;
      // 运行已经结束就没法再批了，不入列。
      if (!runId) continue;
      const title = sessions.find((item) => item.id === id)?.title ?? '';
      for (const item of items) {
        if (item.kind === 'tool' && item.approval?.state === 'pending') {
          list.push({ sessionId: id, sessionTitle: title, toolCallId: item.toolCallId, approval: item.approval });
        }
      }
    }
    return list;
  }, [timelines, runs, sessionId, sessions, view]);

  /**
   * 有没有审批在等人。主进程拿它决定划词浮窗要不要给主窗口让位：
   * 有审批时一让位，主窗口就被藏在屏幕外，Cmd+Tab 切回来是空的，等着的确认反而看不见。
   */
  const approvalWaiting = waiting || remoteApprovals.length > 0;
  useEffect(() => {
    void window.xiaoheiDesktop?.setApprovalPending(approvalWaiting);
  }, [approvalWaiting]);

  useEffect(() => {
    window.xiaoheiDesktop?.markStartup('mounted');
    void initialize();
  }, []);

  useEffect(() => {
    void window.xiaoheiDesktop?.isPackaged().then(setPackaged, () => undefined);
  }, []);

  /**
   * 打包版启动时补一次每日检查，之后约在下一个本地午夜再查。checkDaily 持久化成功日期，
   * 所以窗口重建、React 重挂载或重启应用都不会在同一天反复 fetch。
   */
  useEffect(() => {
    const bridge = window.xiaoheiDesktop;
    if (!bridge || !packaged) return;
    let mounted = true;
    let timer: number | undefined;
    const check = async () => {
      try {
        const checked = await bridge.checkDailyAppUpdate();
        if (mounted) setAppUpdateCheck(checked);
      } catch (caught) {
        // 自动检查不弹错误打断工作；远端不可用时仍刷新本地状态，下次启动或明天再补。
        console.warn(`[app-update] 每日远端检查失败：${errorText(caught)}`);
        try {
          const local = await bridge.checkLocalAppUpdate();
          if (mounted) setAppUpdateCheck(local);
        } catch {
          // 仓库也不可读时不显示更新入口，关于页会给出具体原因。
        }
      }
    };
    function scheduleNextDay() {
      const now = new Date();
      const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
      timer = window.setTimeout(() => {
        void check();
        scheduleNextDay();
      }, Math.max(1000, tomorrow.getTime() - now.getTime()));
    }
    void check();
    scheduleNextDay();
    return () => {
      mounted = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [packaged]);

  useEffect(
    () =>
      window.xiaoheiDesktop?.onSelectionHandoff((text) => {
        // 划词「转到小黑」「追问」开一个新的自由对话，不塞进正在看的会话。
        handoffToNewChat(text);
      }),
    // 订阅一次就够：回调里只用稳定的 setState。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(
    () =>
      window.xiaoheiDesktop?.onCaptureImage((image) => {
        // 截图要挂进会话输入框，停在设置页时先切回会话。
        setView('chat');
        setIncomingImage({ image, nonce: performance.now() });
      }),
    [],
  );

  useEffect(
    () =>
      window.xiaoheiDesktop?.onOpenSession((id) => {
        // 通知里的会话是 Host 刚开出来的，当前列表里多半还没有：先拉一次再打开。
        void listSessions().then((fetched) => {
          applySessions(fetched);
          openScheduledSession(id, fetched);
        }, showError);
      }),
    // 订阅一次就够：回调里用的都是 ref 和稳定的 setState。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // 主进程把应用里想开新窗口的 http(s) 地址转过来：在侧栏「浏览器」页开新标签。
  useEffect(
    () => window.xiaoheiDesktop?.onOpenWebUrl((url) => openWebUrl(url)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  /**
   * 应用里的链接统一在这里接：普通点击在侧栏「浏览器」页新标签打开，
   * 按住 ⌘（macOS）或 Ctrl 改用系统默认浏览器。捕获阶段接住，优先于链接自己的 click。
   */
  useEffect(() => {
    const bridge = window.xiaoheiDesktop;
    if (!bridge) return;
    const linkAt = (target: EventTarget | null): string | null => {
      const anchor = target instanceof Element ? target.closest('a[href]') : null;
      return anchor ? linkHttpUrl(anchor.getAttribute('href')) : null;
    };
    let lastExternal = { url: '', at: 0 };
    const openOutside = (url: string) => {
      const at = performance.now();
      // macOS 的 Ctrl+点击万一同时派发 click 和 contextmenu，别开两个浏览器窗口。
      if (lastExternal.url === url && at - lastExternal.at < 300) return;
      lastExternal = { url, at };
      void bridge.openExternalLink(url).catch(showError);
    };
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      const url = linkAt(event.target);
      if (!url) return;
      event.preventDefault();
      if (event.metaKey || event.ctrlKey) openOutside(url);
      else openWebUrl(url);
    };
    // macOS 上 Ctrl+点击被 Chromium 当成右键，click 收不到；这里也接住，按住 Ctrl 点链接同样外开。
    const onContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented || !event.ctrlKey) return;
      const url = linkAt(event.target);
      if (!url) return;
      event.preventDefault();
      openOutside(url);
    };
    document.addEventListener('click', onClick, true);
    document.addEventListener('contextmenu', onContextMenu, true);
    return () => {
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('contextmenu', onContextMenu, true);
    };
    // 监听只装一次：回调里只用稳定的 setState 和 ref。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 定时任务在后台开新会话、跑完，手机上也会新建、续聊会话：窗口开着时每隔一会儿拉一次列表，
  // 侧栏和「定时」页的收件箱才会跟着变；窗口重新获得焦点（从别的应用切回来）时立刻拉一次，不用等下一个周期。
  // 自己在跑的任务不重新盖列表，免得和运行中途的本地状态抢着更新；但别的会话在 Host 上跑、这边没在跟的照常接回来。
  useEffect(() => {
    if (!ready) return;
    const pull = () => {
      void listSessions().then(
        (fetched) => {
          if (Object.keys(runsRef.current).length === 0) applySessions(fetched);
          adoptActiveRuns(fetched);
        },
        () => undefined,
      );
    };
    const timer = window.setInterval(pull, 20_000);
    window.addEventListener('focus', pull);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', pull);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  // 指挥官的任务状态：一条 SSE 一直连着（@ 菜单的 worker 和侧栏入口的徽标都用它）。
  // 断线了 2 秒后重连，Host 会先发一份当前快照。
  useEffect(() => {
    if (!ready) return;
    let source: EventSource | null = null;
    let retry: number | undefined;
    let closed = false;
    const connect = () => {
      if (closed) return;
      source = new EventSource('/api/commander/events');
      source.onmessage = (event) => {
        try {
          const view = JSON.parse(event.data) as CommanderView;
          setCommanderView(view);
          // 任务跑完会把结果带回发起派单的会话：拉一次会话列表，把那边续上的运行接回来（正看着那个会话就实时显示）。
          const fresh = view.tasks.filter(
            (task) =>
              task.originSessionId &&
              (task.status === 'done' || task.status === 'failed') &&
              !reportedTasksRef.current.has(`${task.id}:${task.status}`),
          );
          if (fresh.length > 0) {
            for (const task of fresh) reportedTasksRef.current.add(`${task.id}:${task.status}`);
            const origins = [...new Set(fresh.map((task) => task.originSessionId!))];
            void refreshReportedSessions(origins);
          }
        } catch {
          // 坏帧忽略，等下一份快照。
        }
      };
      source.onerror = () => {
        source?.close();
        if (!closed) retry = window.setTimeout(connect, 2000);
      };
    };
    connect();
    return () => {
      closed = true;
      if (retry) window.clearTimeout(retry);
      source?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  /**
   * 指挥官任务跑完、结果要回传到会话：拉一次会话列表，把那边续上的运行接回来。
   * 没接上（运行还没来得及起来或已经跑完）的话，正在看的会话直接重新读一遍时间线。
   */
  async function refreshReportedSessions(sessionIds: string[]): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 400));
    try {
      const fetched = await listSessions();
      applySessions(fetched);
      adoptActiveRuns(fetched);
      const viewed = viewedSessionRef.current;
      if (viewed && sessionIds.includes(viewed) && !runsRef.current[viewed]) {
        const { items: loaded, updatedAt } = await loadTimeline(viewed);
        if (viewedSessionRef.current === viewed && !runsRef.current[viewed]) {
          setTimelines((current) => ({ ...current, [viewed]: loaded }));
          if (updatedAt) timelineStampsRef.current[viewed] = updatedAt;
        }
      }
    } catch {
      // 拉不到就等下一次刷新。
    }
  }

  // 夜里整理完会多出更新记录：开着窗口时隔一阵问一次，切回窗口时（早上打开电脑）马上问一次，侧栏的数字跟着变。
  useEffect(() => {
    if (!ready) return;
    const pull = () => void fetchPendingCount().then(setMemoryPending, () => undefined);
    pull();
    const timer = window.setInterval(pull, 10 * 60_000);
    window.addEventListener('focus', pull);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', pull);
    };
  }, [ready]);

  useEffect(() => {
    // 换回会话页（从设置页回来）也算看过了：当前会话的标识可以收了。指挥官页也是会话页。
    // acknowledgeFinished 只改一个 state（必要时发一趟请求），不进依赖：放进跑每次渲染都会重跑一遍。
    if ((view === 'chat' || view === 'commander') && sessionId) acknowledgeFinished(sessionId);
  }, [view, sessionId]);

  /** 正在看的会话这一轮指挥官任务收工了吗：收工了就把完成勾收掉，停在设置页时不算看过。 */
  const viewedWorkDoneAt = view === 'chat' || view === 'commander' ? rawWorkMarks[sessionId ?? '']?.done?.at : undefined;
  useEffect(() => {
    // 点开会话或者正看着它，当时那一轮收工的完成勾记成看过了；之后再收工一轮（时刻变了）会再亮。
    if (!sessionId || viewedWorkDoneAt === undefined) return;
    setSeenWorkDone((current) =>
      current[sessionId] === viewedWorkDoneAt ? current : { ...current, [sessionId]: viewedWorkDoneAt },
    );
  }, [sessionId, viewedWorkDoneAt]);

  useEffect(() => {
    // 换了会话：正在看和最近看过的几个留着（切回秒开），其余没在跑的丢掉，下次打开重新加载。
    if (sessionId) {
      recentTimelinesRef.current = [sessionId, ...recentTimelinesRef.current.filter((id) => id !== sessionId)].slice(
        0,
        TIMELINE_CACHE_SIZE,
      );
    }
    setTimelines((current) => keepTimelines(current, sessionId, runsRef.current, recentTimelinesRef.current));
    // 先作废还没回来的加载，切去在跑的会话时也一样。
    const version = ++loadVersion.current;
    if (!sessionId) return;
    // 在跑的会话一直在收事件，时间线就是最新的。
    if (runsRef.current[sessionId]) return;
    const target = sessionId;
    const cached = timelinesRef.current[target];
    const stamp = sessionsRef.current.find((item) => item.id === target)?.updatedAt;
    // 缓存着的时间线先直接显示；会话在别处更新过（updatedAt 变了）才在后台再拉一次。
    if (cached !== undefined && stamp !== undefined && timelineStampsRef.current[target] === stamp) return;
    void loadTimeline(target)
      .then(({ items: loaded, updatedAt }) => {
        if (version !== loadVersion.current) return;
        setTimelines((current) => ({
          ...current,
          [target]: runsRef.current[target] ? mergeLoaded(loaded, current[target]) : loaded,
        }));
        const loadedStamp = updatedAt ?? sessionsRef.current.find((item) => item.id === target)?.updatedAt;
        if (loadedStamp) timelineStampsRef.current[target] = loadedStamp;
        // 中断提示留在 Host 那边不清：用户可能只是点开看一眼又切走，回来还得能找到「继续」。
        // 真正的作废时机是这一轮重新跑起来（见 handleEvent 的 run.started）。
      })
      .catch(showError);
  }, [sessionId]);

  useEffect(() => {
    // 输入框里的模型跟着会话走：会话记着自己的模型，没记过（老会话）就用设置里的默认模型。
    // 草稿（新对话）用上一次选的模型；它已经不在设置勾选的列表里（取消勾选了）就退回默认模型。
    if (!ready) return;
    if (!sessionId) {
      setModelId(enabledModels.includes(lastModelId) ? lastModelId : defaultModelId);
      return;
    }
    setModelId(sessions.find((item) => item.id === sessionId)?.modelId ?? defaultModelId);
  }, [ready, sessionId, sessions, defaultModelId, lastModelId, enabledModels]);

  // 字体变了就写到根节点的 CSS 变量上；应用字号（整页缩放）只在用户改字号时同步，
  // 启动那次不碰——主进程已经按记住的缩放建好窗口，再同步会把手动调的比例冲掉。
  useEffect(() => {
    applyTypography(appearance.typography);
  }, [appearance.typography]);

  // 外观模式：深浅写到 <html> 上（样式表按 data-theme 换整套颜色），跟随系统时系统切了也立刻跟着换；
  // 主进程的原生控件和窗口底色同步切过去。
  useEffect(() => {
    applyTheme(appearance.theme, appearance.darkStyle);
    void window.xiaoheiDesktop?.setTheme(appearance.theme, appearance.darkStyle).catch(() => undefined);
    return watchSystemTheme(appearance.theme, appearance.darkStyle);
  }, [appearance.theme, appearance.darkStyle]);

  async function initialize() {
    try {
      const [meta, nextWorkspaces, nextSessions, nextApprovalMode, nextLastModel, nextAppearance, nextSidebarOpen] =
        await Promise.all([
          getMeta(),
          listWorkspaces(),
          listSessions(),
          getApprovalMode(),
          getLastModel(),
          getAppearance(),
          getSidebarOpen(),
        ]);
      window.xiaoheiDesktop?.markStartup('data');
      applyMeta(meta);
      setApprovalMode(nextApprovalMode);
      setLastModelId(nextLastModel);
      sidebarOpenRef.current = nextSidebarOpen;
      setSidebarOpen(nextSidebarOpen);
      // 界面是深色、代码配色还是没动过的默认浅色：换成深色那套，代码区不留一块白。
      const matched = withMatchingCodeTheme(nextAppearance);
      setAppearance(matched);
      if (matched.codeTheme !== nextAppearance.codeTheme) void saveAppearance({ codeTheme: matched.codeTheme }).catch(() => undefined);
      await loadModelChoices();
      if (!meta.configured && window.xiaoheiDesktop) setView('settings');
      setWorkspaces(nextWorkspaces);
      setSessions(nextSessions);
      // 每次打开都从自由对话的新草稿开始，跟左上角的「+」一样；历史会话在侧栏里点进去。
      setSessionId(null);
      setWorkspaceId(null);
      setReady(true);
      window.xiaoheiDesktop?.markStartup('ready');
      // 刷新页面、重开窗口后，Host 上可能还有任务在跑：接回来，不让它在后台无人看着。
      adoptActiveRuns(nextSessions);
    } catch (caught) {
      showError(caught);
    }
  }

  function applyMeta(meta: Awaited<ReturnType<typeof getMeta>>) {
    setDefaultModelId(meta.modelId);
    setConfigured(meta.configured);
    setBuildInfo({ builtAt: meta.builtAt, startedAt: meta.startedAt });
    setHome(meta.home);
  }

  /** 勾选列表只在主进程的设置里，桌面端才有。 */
  async function loadModelChoices() {
    const bridge = window.xiaoheiDesktop;
    if (!bridge) return;
    const settings = await bridge.getModelSettings();
    setDefaultModelId(settings.model);
    setEnabledModels(settings.enabledModels);
    setEfforts(settings.efforts);
    setContextLimits(settings.contextLimits);
  }

  async function refreshMeta() {
    try {
      applyMeta(await getMeta());
      await loadModelChoices();
    } catch (caught) {
      showError(caught);
    }
  }

  /**
   * 输入框里换模型：只改当前这个会话，下次提问生效，同时记成「上一次选的模型」，之后的新对话从它开始。
   * 草稿（还没建会话）只记在界面上，发第一句话建会话时带进去；设置里的默认模型要在设置页改。
   */
  async function selectModel(ref: string) {
    if (ref === modelId) return;
    setError('');
    const target = sessionId;
    if (!target) {
      rememberModel(ref);
      setModelId(ref);
      return;
    }
    const previous = sessions.find((item) => item.id === target);
    // 先改界面和列表：输入框和侧栏的会话立刻跟上，Host 拒绝时再退回。
    setModelId(ref);
    if (previous) replaceSession({ ...previous, modelId: ref });
    try {
      replaceSession(await setSessionModel(target, ref));
      rememberModel(ref);
    } catch (caught) {
      if (previous) replaceSession(previous);
      setModelId(previous?.modelId ?? defaultModelId);
      showError(caught);
    }
  }

  function rememberModel(ref: string) {
    setLastModelId(ref);
    // 存不上只是重启后不记得，不打扰用户。
    void saveLastModel(ref).catch(() => undefined);
  }

  function replaceSession(next: SessionView) {
    setSessions((current) => current.map((item) => (item.id === next.id ? next : item)));
  }

  /**
   * 会话有了新动静：更新时间改成现在，按「最近更新在前」重新排。
   * Host 在收到提问时也会 touch，但侧栏要等这一轮跑完重新拉列表才跟上，这里先就地排一次。
   */
  function bumpSession(id: string) {
    const now = new Date().toISOString();
    setSessions((current) =>
      current.map((item) => (item.id === id ? { ...item, updatedAt: now } : item)).sort(byUpdatedAt),
    );
  }

  /**
   * 把 Host 拉回来的列表盖到界面上。更新时间跟界面上记的取更晚的那个：
   * 刚发出去那一轮本地先排到了最上面，Host 那条 touch 可能还没落盘，直接用拉回来的会把刚提上去的又按回去。
   */
  function applySessions(fetched: SessionView[]) {
    setSessions((current) => {
      const seen = new Map(current.map((item) => [item.id, item.updatedAt]));
      return fetched
        .map((item) => {
          const local = seen.get(item.id);
          return local && local > item.updatedAt ? { ...item, updatedAt: local } : item;
        })
        .sort(byUpdatedAt);
    });
  }

  /** 输入框里换思考强度：只改当前模型记住的档位，下一次提问生效。 */
  async function selectEffort(level: EffortLevel) {
    const bridge = window.xiaoheiDesktop;
    if (!bridge || !efforts || level === effort) return;
    const previous = efforts;
    const ref = modelId;
    setEfforts({ ...previous, [ref]: level });
    setError('');
    try {
      setEfforts((await bridge.updateModelSettings({ efforts: { [ref]: level } })).efforts);
    } catch (caught) {
      setEfforts(previous);
      showError(caught);
    }
  }

  /** 输入框里换上下文上限：只改当前模型记住的那一档，下一次提问生效。 */
  async function selectContextLimit(limit: number) {
    const bridge = window.xiaoheiDesktop;
    if (!bridge || !contextLimits || limit === contextLimit) return;
    const previous = contextLimits;
    const ref = modelId;
    setContextLimits({ ...previous, [ref]: limit });
    setError('');
    try {
      setContextLimits((await bridge.updateModelSettings({ contextLimits: { [ref]: limit } })).contextLimits);
    } catch (caught) {
      setContextLimits(previous);
      showError(caught);
    }
  }

  /** 输入框里切确认模式：所有会话一起变，正在跑的从下一步操作生效。 */
  async function selectApprovalMode(next: ApprovalMode) {
    if (!approvalMode || next === approvalMode) return;
    const previous = approvalMode;
    setApprovalMode(next);
    setError('');
    try {
      setApprovalMode(await saveApprovalMode(next));
    } catch (caught) {
      setApprovalMode(previous);
      showError(caught);
    }
  }

  /**
   * 改外观：先换上去再存。连着点字号「+」时请求可能乱序回来，所以不拿回包覆盖界面；
   * 存失败才重新读一次 Host 上的值，并把错误显示出来。
   */
  function updateAppearance(patch: Partial<AppearancePrefs>): void {
    // 换了外观模式：代码配色跟着换成同一深浅的默认那套（之后想单独挑也行）。
    const code = patch.theme ? codeThemeFor(patch.theme, appearance.codeTheme) : null;
    const next = code ? { ...patch, codeTheme: code } : patch;
    setAppearance((current) => ({ ...current, ...next }));
    // 改字号是显式的页面缩放调整：立刻交给主进程，让它把手动 cmd +/− 的比例覆盖掉。
    if (next.typography) applyTypography(next.typography, true);
    // 浏览器网页的显示比例也马上交给主进程：对话里的卡片和「浏览器」页各缩各的。
    if (next.browserZoom !== undefined) applyBrowserZoom(next.browserZoom);
    if (next.browserPageZoom !== undefined) applyBrowserPageZoom(next.browserPageZoom);
    saveAppearance(next).catch((caught: unknown) => {
      showError(caught);
      void getAppearance()
        .then((next) => {
          setAppearance(next);
          // 存盘失败回退后，主进程那边也要退回上一个比例。
          if (patch.browserZoom !== undefined) applyBrowserZoom(next.browserZoom);
          if (patch.browserPageZoom !== undefined) applyBrowserPageZoom(next.browserPageZoom);
        })
        .catch(() => undefined);
    });
  }

  /**
   * 新会话先只在界面上：发出第一句话时才真正建（见 sendMessage），没问过就不会在侧栏留下空的「新会话」。
   * 草稿期间 sessionId 为 null，workspaceId 就是输入框里选的空间，null 是自由对话。
   */
  function startDraft(targetWorkspaceId: string | null) {
    setError('');
    setWorkspaceId(targetWorkspaceId);
    setSessionId(null);
    setView('chat');
    setDraftCommander(false);
  }

  /**
   * 空间下拉选了「指挥官」：进指挥官草稿（还没建会话）。
   * 每次新建都回到默认四人队伍（1B），输入框上方展开队伍卡可以改。
   */
  function startCommanderDraft(): void {
    setError('');
    setWorkspaceId(null);
    setSessionId(null);
    setView('chat');
    setDraftCommander(true);
    setDraftSquad([...DEFAULT_COMMANDER_SQUAD]);
    setDraftModels({});
  }

  /** 改当前指挥官会话的队伍：先更新界面，PATCH 失败再回滚并报错。 */
  async function changeCommanderSquad(next: string[]): Promise<void> {
    if (!sessionId) return;
    const targetId = sessionId;
    const previous = session?.commanderSquad;
    setSessions((current) =>
      current.map((item) => (item.id === targetId ? { ...item, commanderSquad: [...next] } : item)),
    );
    try {
      const updated = await updateCommanderSquad(targetId, next);
      setSessions((current) => current.map((item) => (item.id === targetId ? updated : item)));
    } catch (caught) {
      setSessions((current) =>
        current.map((item) =>
          item.id === targetId
            ? { ...item, ...(previous ? { commanderSquad: previous } : { commanderSquad: undefined }) }
            : item,
        ),
      );
      showError(caught);
    }
  }

  /** 改当前指挥官会话的派单模型：先更新界面，PATCH 失败再回滚并报错。 */
  async function changeCommanderModels(next: Partial<Record<CommanderAgentId, string>>): Promise<void> {
    if (!sessionId) return;
    const targetId = sessionId;
    const previous = session?.commanderModels;
    const trimmed = Object.keys(next).length > 0 ? { ...next } : undefined;
    setSessions((current) =>
      current.map((item) => (item.id === targetId ? { ...item, commanderModels: trimmed } : item)),
    );
    try {
      const updated = await updateCommanderModels(targetId, next);
      setSessions((current) => current.map((item) => (item.id === targetId ? updated : item)));
    } catch (caught) {
      setSessions((current) =>
        current.map((item) => (item.id === targetId ? { ...item, commanderModels: previous } : item)),
      );
      showError(caught);
    }
  }

  /** 把某个指挥官任务的最新状态并回 commanderView：合回 / 停止 / 回答确认后立刻更新，不等 SSE 下一帧。 */
  function patchCommanderTask(updated: CommanderTaskView): void {
    setCommanderView((prev) =>
      prev ? { ...prev, tasks: prev.tasks.map((task) => (task.id === updated.id ? updated : task)) } : prev,
    );
  }

  /** 从预览页、浏览器页、划词引用回到当前会话时该回哪个对话页：指挥官会话回指挥官页，其余回普通对话。 */
  function currentConversationView(): 'chat' | 'commander' {
    const current = viewedSessionRef.current;
    if (!current) return 'chat';
    const found = sessionsRef.current.find((item) => item.id === current);
    return conversationViewFor(found ?? { id: current });
  }

  /**
   * 划词「追问」「转到小黑」：开一个新的自由对话草稿（不带仓库），把选中文字连同上下文作为引用放进输入框，
   * 用户接着写问题就行。不放进正在看的会话：那边可能还在跑，或者是另一个仓库的上下文。
   */
  function handoffToNewChat(text: string) {
    startDraft(null);
    setQuote({ text, nonce: performance.now() });
  }

  /**
   * 点提问气泡下的「编辑」：把那句原话（带引用、带图）放回输入框，改完可以重新发送。
   * 原消息留在对话里不动；这就是在当前会话里再问一轮。
   * 历史消息里的图只带了引用（imageRefs），放回输入框前按引用取回原图，和以前一样能带着图重新发。
   */
  async function editUserMessage(item: Extract<TimelineItem, { kind: 'user' }>) {
    let images = item.images;
    if (!images?.length && item.imageRefs?.length && showingSession) {
      try {
        images = await Promise.all(
          item.imageRefs.map(async (ref, index): Promise<ImageAttachment> => {
            const response = await fetch(sessionImageUrl(showingSession, item.id, index, 'full'));
            if (!response.ok) throw new Error('取回原图失败，再点一次编辑试试');
            return {
              data: await base64Of(await response.blob()),
              mimeType: ref.mimeType,
              ...(ref.name ? { name: ref.name } : {}),
            };
          }),
        );
      } catch (caught) {
        showError(caught);
        return;
      }
    }
    setEditRequest({
      text: item.text,
      ...(images && images.length > 0 ? { images } : {}),
      nonce: performance.now(),
    });
  }

  /** 输入框里换空间。旧版本留下的空会话已经绑了空间，换的话转成草稿，那个空会话不动。 */
  function selectScope(targetWorkspaceId: string | null) {
    if (targetWorkspaceId === workspaceId && !draftCommander) return;
    startDraft(targetWorkspaceId);
  }

  /** 输入框的空间下拉里「添加仓库…」：绑好后直接选上。 */
  async function addScope() {
    setError('');
    try {
      const selected = await pickWorkspace();
      if (!selected) return;
      const next = await bindWorkspace(selected);
      setWorkspaces((current) => [next, ...current.filter((item) => item.id !== next.id)]);
      startDraft(next.id);
    } catch (caught) {
      showError(caught);
    }
  }

  async function addSession(targetWorkspaceId: string | null = workspaceId): Promise<SessionView | undefined> {
    if (!ready) return undefined;
    setError('');
    try {
      // 输入框当下显示的模型跟这个会话一起存下来；这个值不合法（比如还没配置）就不带，用 Host 的默认模型。
      const model = parseModelRef(modelId) ? modelId : undefined;
      // 指挥官草稿发出第一条消息：建一个带队伍的指挥官会话，之后走普通会话的发送流程。
      const asCommander = draftCommander && !sessionId;
      const next = asCommander
        ? await createCommanderSession(draftSquad, model, draftModels)
        : await createSession(targetWorkspaceId, model);
      setSessions((current) => [next, ...current]);
      setTimelines((current) => ({ ...current, [next.id]: [] }));
      setWorkspaceId(next.workspaceId);
      setSessionId(next.id);
      setView(conversationViewFor(next));
      if (asCommander) setDraftCommander(false);
      return next;
    } catch (caught) {
      showError(caught);
      return undefined;
    }
  }

  /** 「定时」页里点「打开」、点系统通知：切到这个定时会话，标已读。 */
  function openScheduledSession(id: string, known: readonly SessionView[] = sessionsRef.current) {
    const target = known.find((item) => item.id === id);
    if (!target) return;
    setWorkspaceId(target.workspaceId);
    setSessionId(target.id);
    setView(conversationViewFor(target));
    // 刚拉到的列表还没进 sessionsRef（要等下一次渲染），所以这里直接用 target 判断，不走 acknowledgeFinished。
    if (target.finishedAt) {
      setSessions((current) => current.map((item) => (item.id === id ? withoutMarks(item) : item)));
      void clearSessionFinished(id).then(replaceSession, () => undefined);
    }
  }

  /** 「立即运行」：服务端建好一个普通的试跑会话，切过去，把任务的提示词像用户自己发问那样发出去。 */
  async function startScheduleTrial(created: SessionView, prompt: string) {
    setSessions((current) => [created, ...current.filter((item) => item.id !== created.id)]);
    setTimelines((current) => ({ ...current, [created.id]: [] }));
    setWorkspaceId(created.workspaceId);
    setSessionId(created.id);
    setView(conversationViewFor(created));
    await startRun(created.id, prompt);
  }

  function selectSession(id: string) {
    // 用 ref 而不是 sessions：事件回调（比如点了系统通知）拿到的闭包里列表可能是旧的。
    const next = sessionsRef.current.find((item) => item.id === id);
    if (!next) return;
    setWorkspaceId(next.workspaceId);
    setSessionId(next.id);
    setView(conversationViewFor(next));
    acknowledgeFinished(next.id);
  }

  /**
   * 从一条回复分叉：Host 把到这一轮结束为止的对话复制成新会话，之后两边各聊各的。
   * 原会话不动，新会话立刻切过去，接着写就行。
   */
  async function forkFromReply(item: Extract<TimelineItem, { kind: 'assistant' }>, sourceId: string | null = sessionId) {
    if (!ready || !sourceId || !item.entryId) return;
    try {
      const created = await forkSession(sourceId, item.entryId, 'after');
      setSessions((current) => [created, ...current]);
      setTimelines((current) => {
        const source = current[sourceId];
        const next = { ...current, [created.id]: [] };
        if (!source) return next;
        // 原会话里直接标上这次分叉，不用重新加载就能看到「已分叉 N 次」。
        const fork = { sessionId: created.id, title: created.title };
        next[sourceId] = source.map((entry) =>
          (entry.kind === 'user' || entry.kind === 'assistant') && entry.entryId === item.entryId
            ? { ...entry, forks: [fork, ...(entry.forks ?? [])] }
            : entry,
        );
        return next;
      });
      // 原会话的 updatedAt 不会因为分叉变，清掉缓存戳：下次切回去时在后台再拉一次，把别处分叉的也带上。
      delete timelineStampsRef.current[sourceId];
      setWorkspaceId(created.workspaceId);
      setSessionId(created.id);
      setView(conversationViewFor(created));
    } catch (caught) {
      showError(caught);
    }
  }

  /**
   * 这一轮跑完了：Host 已经把它记成「做完没看」（写在会话上、落盘了，重开应用还在）。
   * 人正看着这个会话的话结果就在屏幕上，直接清掉；停在设置页时也算没看到。
   */
  function finishRun(id: string, kind: 'done' | 'failed') {
    const seeing = (viewRef.current === 'chat' || viewRef.current === 'commander') && viewedSessionRef.current === id;
    setSessions((current) =>
      current.map((item) => {
        if (item.id !== id) return item;
        return seeing ? withoutMarks(item) : { ...item, finishedAt: new Date().toISOString(), finishedKind: kind };
      }),
    );
    // 看过了，Host 那边也清掉：不然下次重开会冒出一个已经看过的提示。
    if (seeing) void clearSessionFinished(id).then(replaceSession, () => undefined);
  }

  /**
   * 这个会话看过了：侧栏的「做完没看」收掉，Host 记着的也清掉（重开应用不再提示）。
   * 清不掉只是下次重开还会提示一次，不打扰用户。
   */
  function acknowledgeFinished(id: string) {
    if (!sessionsRef.current.find((item) => item.id === id)?.finishedAt) return;
    // 本地先收掉标识，不等请求回来。
    setSessions((current) => current.map((item) => (item.id === id ? withoutMarks(item) : item)));
    void clearSessionFinished(id).then(replaceSession, () => undefined);
  }

  async function removeSession(id: string) {
    if (runsRef.current[id]) return;
    const target = sessions.find((item) => item.id === id);
    if (!window.confirm(`删除“${target?.title ?? '这个会话'}”？此操作无法撤销。`)) return;
    try {
      await deleteSession(id);
      setQueue(id, []);
      delete outcomeRef.current[id];
      setTimelines((current) => without(current, id));
      delete timelineStampsRef.current[id];
      recentTimelinesRef.current = recentTimelinesRef.current.filter((item) => item !== id);
      const next = sessions.filter((item) => item.id !== id);
      setSessions(next);
      if (sessionId === id) {
        const fallback = next.find((item) => !item.archivedAt && !isUnusedSession(item));
        // 删掉的会话不能再当「上一屏」垫着。
        shownRef.current = NO_ITEMS;
        shownSessionRef.current = null;
        setSessionId(fallback?.id ?? null);
        setWorkspaceId(fallback?.workspaceId ?? null);
      }
    } catch (caught) {
      showError(caught);
    }
  }

  /** 归档 / 恢复会话。归档只是从侧栏收起来，不删对话；正在看的会话归档后换到下一个。 */
  async function setSessionArchived(id: string, archived: boolean) {
    if (archived && runsRef.current[id]) return;
    try {
      const updated = await archiveSession(id, archived);
      // 归档是「我看过了、先收起来」的意思，标识跟着清掉，恢复后不用再点一次。
      acknowledgeFinished(id);
      const next = sessions.map((item) => (item.id === id ? updated : item));
      setSessions(next);
      if (archived && sessionId === id) {
        const fallback = next.find((item) => !item.archivedAt && !isUnusedSession(item));
        // 归档的会话不能再当「上一屏」垫着。
        shownRef.current = NO_ITEMS;
        shownSessionRef.current = null;
        setSessionId(fallback?.id ?? null);
        setWorkspaceId(fallback?.workspaceId ?? null);
      }
    } catch (caught) {
      showError(caught);
    }
  }

  /** 置顶 / 取消置顶：只是换位置，不碰对话和运行状态。 */
  async function setSessionPinned(id: string, pinned: boolean) {
    try {
      const updated = await pinSession(id, pinned);
      setSessions((current) => current.map((item) => (item.id === id ? updated : item)));
    } catch (caught) {
      showError(caught);
    }
  }

  /** 侧栏改名：先改界面，Host 没存上再改回去。 */
  async function renameSessionTitle(id: string, title: string) {
    const previous = sessions.find((item) => item.id === id);
    if (!previous || previous.title === title) return;
    const setTitle = (next: SessionView) =>
      setSessions((current) => current.map((item) => (item.id === id ? next : item)));
    setTitle({ ...previous, title });
    setError('');
    try {
      setTitle(await renameSession(id, title));
    } catch (caught) {
      setTitle(previous);
      showError(caught);
    }
  }

  /**
   * 上次的任务被中断，点提示上的「继续」：照原样再发一条「继续」，模型看着半截的上下文往下做。
   * 提示本身由 run.started 收掉（跟直接发新消息走同一条路），这里只管把话发出去。
   */
  function continueInterrupted(target: string | null = sessionId) {
    if (!target || runsRef.current[target]) return;
    void startRun(target, '继续');
  }

  /**
   * 点提示上的「忽略」：只清掉中断提示和侧栏的叹号，不跑新的一轮。
   * 等 Host 记下来再收：没存上就保留提示并报错，不然下次重开又冒出来。
   */
  async function dismissInterrupted(target: string | null = sessionId) {
    if (!target) return;
    try {
      await clearSessionInterrupted(target);
    } catch (caught) {
      showError(caught);
      return;
    }
    // 只去掉中断标记，不动「做完没看」那个标识；也不拿 Host 的整条会话覆盖界面，免得盖掉界面上更新的标题和时间。
    setSessions((current) =>
      current.map((item) => {
        if (item.id !== target || !item.interruptedAt) return item;
        const next = { ...item };
        delete next.interruptedAt;
        delete next.interruptedReason;
        return next;
      }),
    );
    dropContinueNotice(target);
  }

  async function sendMessage(message: string, images?: ImageAttachment[]) {
    if (!ready || !canStartRun(sessionId)) return;
    // 首页发出的第一句：中间那只小黑被拿掉时飞去右侧栏。
    if (isEmpty) flight.arm();
    let target = sessionId;
    if (!target) {
      const created = await addSession();
      if (!created) {
        flight.disarm();
        return;
      }
      target = created.id;
    }
    if (!(await startRun(target, message, images))) flight.disarm();
  }

  /** 右栏「压缩」：把正在看的会话之前的对话整理成摘要。和发问一样占一个运行名额，可以停。 */
  async function compactContext() {
    if (!ready || !sessionId || !canStartRun(sessionId)) return;
    await startRun(sessionId, '', undefined, true);
  }

  /**
   * 在一个会话里发一问，跟到这一轮结束。正在看的会话发问和自动发排队都走这里；compact 时不发问，只压缩。
   * 返回 false 表示没开起来：这个会话在跑，或者同时在跑的到了上限。
   */
  async function startRun(
    runSessionId: string,
    message: string,
    images?: ImageAttachment[],
    compact = false,
  ): Promise<boolean> {
    // 建会话要等一下，这期间可能已经有别的提问占了名额。
    if (!canStartRun(runSessionId)) return false;

    const status = compact ? '正在准备整理上下文' : '小黑正在查看任务';
    setRunsNow({ ...runsRef.current, [runSessionId]: { runId: null, startedAt: Date.now(), status } });
    delete outcomeRef.current[runSessionId];
    steerLogRef.current[runSessionId] = [];
    setError('');
    // 发出去就算这个会话有了新动静：立刻挪到侧栏最上面，不等这一轮跑完、也不等重新拉列表。
    bumpSession(runSessionId);
    // 先把提问画出来，Host 确认后换成正式条目。压缩没有提问，做完时 Host 发一条压缩提示。
    const localItem = compact ? undefined : localUserItem(message, images);
    if (localItem) updateTimeline(runSessionId, (current) => [...current, localItem]);

    const started = await followRun(
      runSessionId,
      compact,
      (onEvent) =>
        compact ? streamCompact(runSessionId, onEvent) : streamChat(runSessionId, message, onEvent, undefined, images),
      { localUserId: localItem?.id },
    );
    // 这一问没在 Host 开起来（比如 409 已有任务在跑）：把 Host 上还在跑的那一轮接回来，别停在「假空闲」。
    if (!started) await adoptActiveRunFor(runSessionId);
    return true;
  }

  /**
   * 把会话上挂着、这边还没在跟的运行接回来：启动时、定时任务在后台跑起来时。
   */
  function adoptActiveRuns(list: readonly SessionView[]) {
    for (const session of list) {
      if (session.activeRun && !runsRef.current[session.id]) {
        void adoptRun(session.id, session.activeRun.runId, session.activeRun.startedAt);
      }
    }
  }

  /** 自己这一问没开起来时，拉一次会话列表，把 Host 上还在跑、这边没在跟的那一轮接回来。 */
  async function adoptActiveRunFor(id: string): Promise<void> {
    try {
      const fetched = await listSessions();
      applySessions(fetched);
      const target = fetched.find((item) => item.id === id);
      if (target?.activeRun && !runsRef.current[id]) {
        await adoptRun(id, target.activeRun.runId, target.activeRun.startedAt);
      }
    } catch {
      // 拉列表也失败时保留原来的报错；20 秒定时和窗口聚焦还会再试。
    }
  }

  /**
   * 接管 Host 上还在跑、这个界面没跟着的任务（刷新页面、重开窗口之后）。
   * 先读已落盘的对话，再从头补发这一轮的事件（按 id 覆盖，不会重复），之后和自己发起的一样跟到结束。
   */
  async function adoptRun(id: string, runId: string, startedAt: string): Promise<void> {
    if (!canStartRun(id)) return;
    setRunsNow({
      ...runsRef.current,
      [id]: { runId, startedAt: Date.parse(startedAt) || Date.now(), status: '正在接回还在跑的任务' },
    });
    try {
      const { items: loaded, updatedAt } = await loadTimeline(id);
      setTimelines((current) => ({ ...current, [id]: loaded }));
      if (updatedAt) timelineStampsRef.current[id] = updatedAt;
    } catch (caught) {
      setRunsNow(without(runsRef.current, id));
      showError(caught);
      return;
    }
    await followRun(id, false, (onEvent) => attachRun(runId, onEvent), { runId });
  }

  /**
   * 跟一个运行到它结束：自己发的和接管来的走同一套收尾。follow 负责打开事件流并把事件送进来。
   * 返回 Host 是否已经开始这一轮（收到过 run.started）；没开起来时把本地先画的提问气泡撤掉。
   */
  async function followRun(
    runSessionId: string,
    compact: boolean,
    follow: (onEvent: (event: HostEvent, meta: RunEventMeta) => void) => Promise<RunFollow>,
    options: { localUserId?: string; runId?: string } = {},
  ): Promise<boolean> {
    let started = false;
    let completed = false;
    // 这份 follow 在 runs 表里占的那一格对应的 runId：startRun 未开跑时是 null，adoptRun 一开始就是 Host 的 runId。
    let slotRunId: string | null = options.runId ?? null;
    try {
      const onEvent = (event: HostEvent, meta: RunEventMeta) => {
        if (event.type === 'run.started') {
          started = true;
          slotRunId = event.runId;
        }
        if (event.type === 'run.completed') completed = true;
        handleEvent(runSessionId, event, meta.backlog);
      };
      // 事件流接不回去、没看到结局：界面上这一轮可能只显示了一半，以 Host 落盘的会话为准重新读一遍。
      if ((await follow(onEvent)) === 'lost') await reloadTimeline(runSessionId);
      // 记忆在这一轮收尾后才在后台整理，不挡下一问：单独去取，到了接在时间线上。
      if (completed && !compact && slotRunId) void showMemory(runSessionId, slotRunId);
      const fetched = await listSessions();
      applySessions(fetched);
      // 这一轮的事件已经把时间线画全了，按最新的 updatedAt 记下缓存戳，切回来不用再拉一遍。
      const stamp = fetched.find((item) => item.id === runSessionId)?.updatedAt;
      if (stamp) timelineStampsRef.current[runSessionId] = stamp;
      return started;
    } catch (caught) {
      if (!started && options.localUserId) {
        updateTimeline(runSessionId, (items) => dropLocalUserItem(items, options.localUserId!));
      }
      setError(runError(runSessionId, errorText(caught)));
      return started;
    } finally {
      // 只释放这次 follow 自己占的那一格：期间如果已经接回了 Host 上真正的运行，不能把它抹成「假空闲」。
      if (ownsRunSlot(runsRef.current[runSessionId], slotRunId)) {
        setRunsNow(without(runsRef.current, runSessionId));
      }
      delete steerLogRef.current[runSessionId];
      outcomeRef.current[runSessionId] = completed ? 'completed' : 'stopped';
      // 正常做完就接着发排队的下一条，它会重新占上运行名额。要在下面丢时间线之前做。
      flushQueue(runSessionId);
      // 没在看、也没接着跑、也不在最近看过的几个里的会话就不留时间线了，下次打开重新加载。
      if (
        viewedSessionRef.current !== runSessionId &&
        !runsRef.current[runSessionId] &&
        !recentTimelinesRef.current.includes(runSessionId)
      ) {
        setTimelines((current) => without(current, runSessionId));
        delete timelineStampsRef.current[runSessionId];
      }
    }
  }

  /** 把会话的时间线换成 Host 落盘的版本，并说明连接断过。读不到就保留现状，提示里不说「已刷新」。 */
  async function reloadTimeline(id: string): Promise<void> {
    let refreshed = false;
    try {
      const { items: loaded, updatedAt } = await loadTimeline(id);
      setTimelines((current) => (current[id] ? { ...current, [id]: loaded } : current));
      if (updatedAt) timelineStampsRef.current[id] = updatedAt;
      refreshed = true;
    } catch (caught) {
      console.warn(`[sessions] 重新读取会话失败：${errorText(caught)}`);
    }
    setError(
      runError(id, `和小黑的连接断了，没能看到这一轮怎么结束的${refreshed ? '，已按电脑上保存的内容刷新' : ''}`),
    );
  }

  /** 这个会话没在跑，同时在跑的也没到上限。id 为 null 表示要新建会话。 */
  function canStartRun(id: string | null): boolean {
    const current = runsRef.current;
    if (id && current[id]) return false;
    return Object.keys(current).length < MAX_PARALLEL_RUNS;
  }

  function setRunsNow(next: Record<string, LiveRun>) {
    runsRef.current = next;
    setRuns(next);
  }

  function patchRun(id: string, patch: Partial<LiveRun>) {
    const run = runsRef.current[id];
    if (run) setRunsNow({ ...runsRef.current, [id]: { ...run, ...patch } });
  }

  /**
   * 取这一轮后台整理的记忆，接在时间线上。时间线已经丢掉（没在看这个会话）就不补：
   * 改动在 Host 的记忆历史里，下次打开会话时随历史一起加载。取不到不打扰用户，这一问没记而已。
   */
  async function showMemory(id: string, runId: string) {
    try {
      const memory = await fetchRunMemory(runId);
      if (!memory || !timelinesRef.current[id]) return;
      updateTimeline(id, (current) => addMemoryItem(current, memory));
    } catch (caught) {
      console.warn(`[memory] 取记忆改动失败：${errorText(caught)}`);
    }
  }

  async function undoMemoryChange(id: string, memoryId: string) {
    try {
      await undoMemory(id, memoryId);
      updateTimeline(id, (current) =>
        current.map((item) => (item.kind === 'memory' && item.id === memoryId ? { ...item, state: 'undone' as const } : item)),
      );
    } catch (caught) {
      setError(`撤销记忆失败：${errorText(caught)}`);
    }
  }

  function updateTimeline(id: string, update: (items: TimelineItem[]) => TimelineItem[]): void {
    setTimelines((current) => ({ ...current, [id]: update(current[id] ?? NO_ITEMS) }));
  }

  /** 收掉时间线末尾那条「上次被中断，继续？」的提示。没有这条时不动 state。 */
  function dropContinueNotice(id: string): void {
    setTimelines((current) => {
      const items = current[id];
      if (!items?.some((item) => item.kind === 'notice' && item.continuePrompt)) return current;
      return { ...current, [id]: items.filter((item) => !(item.kind === 'notice' && item.continuePrompt)) };
    });
  }

  /** 侧边栏左下角的浏览器入口：在右边主区域打开自由浏览的页面，标签常驻。 */
  function openWeb(): void {
    setWebMounted(true);
    setView('web');
  }

  /** 左下角的一键更新：任务还在跑时先明确确认；空闲时进入关于页直接开始。 */
  function openAppUpdate() {
    const running = Object.keys(runMarks).length;
    if (
      running > 0 &&
      !window.confirm(`还有 ${running} 个会话正在运行，更新会中断它们，并在打包后重启小黑。现在更新吗？`)
    ) {
      return;
    }
    setSettingsGroup('about');
    setAppUpdateRequest((current) => current + 1);
    setView('settings');
  }

  /** 关掉左下角的更新提示：记下这次更新状态，状态没变就不再提示。 */
  function dismissAppUpdate() {
    const bridge = window.xiaoheiDesktop;
    const check = appUpdateCheck;
    if (!bridge || !check || check.dismissed) return;
    setAppUpdateCheck({ ...check, dismissed: true });
    void bridge.dismissAppUpdate(check.signature).catch(() => {
      setAppUpdateCheck((current) =>
        current && current.signature === check.signature ? { ...current, dismissed: false } : current,
      );
    });
  }

  /** 应用里的 http(s) 链接：切到浏览器页，在新标签里打开；第一次点开时顺手把浏览器页建起来。 */
  function openWebUrl(url: string, local?: WebLocalPage): void {
    const href = linkHttpUrl(url);
    if (!href) return;
    setWebMounted(true);
    setWebRequest({ url: href, nonce: performance.now(), ...(local ? { local } : {}) });
    setView('web');
  }

  /** 导航里点最近看过的仓库：只切回去，不发 request，上次停的模式、标签、展开的目录都留着。 */
  function openPreviewLast(target: WorkspaceView | null): void {
    setPreviewMounted(true);
    setPreviewWorkspace(target);
    setView('preview');
  }

  /** 导航组里点了一条：切到那一页，上次看到的东西还在。 */
  function openPage(key: string): void {
    if (key === 'web') return openWeb();
    if (key === 'preview') return openPreviewLast(null);
    if (key === 'settings') return setView('settings');
    if (key === 'schedule') return setView('schedule');
    if (key === 'memory') return setView('memory');
    if (!key.startsWith('preview:')) return;
    const target = workspaces.find((item) => item.id === key.slice('preview:'.length));
    if (target) openPreviewLast(target);
  }

  /** 右栏仓库卡片：按钮打开这个仓库的文件，「+N −M」那行打开未提交的改动。 */
  function openPreview(target: WorkspaceView, mode: PreviewMode): void {
    setPreviewMounted(true);
    setPreviewWorkspace(target);
    setPreviewRequest({ mode, nonce: performance.now() });
    setView('preview');
  }

  /**
   * 右栏点了一个 skill：在预览页里打开它的 SKILL.md。skill 一般不在仓库里（~/.agents/skills 之类），
   * 当仓库外的文件开一个标签，预览页正开着的仓库不动。
   */
  function openSkill(skill: SkillView): void {
    setPreviewMounted(true);
    setPreviewRequest({ nonce: performance.now(), open: { kind: 'file', path: skill.path, local: true } });
    setView('preview');
  }

  /** 记忆页里点文件地址：这条记忆的原文开在预览页（仓库外的文件，单开一个标签）。 */
  function openMemoryFile(file: string): void {
    setPreviewMounted(true);
    setPreviewRequest({ nonce: performance.now(), open: { kind: 'file', path: file, local: true } });
    setView('preview');
  }

  /**
   * 仓库外的 HTML 文件：在浏览器页新标签打开，导航组里归到「浏览器」。
   * 地址用 Host 签发的只读站点链接（和预览页的「用电脑浏览器打开」同一条路），脚本、相对资源和本地 fetch 都能跑；
   * 地址栏显示文件路径（~/…），不显示带令牌的内部地址。
   */
  function openLocalHtml(file: string): void {
    const local = file.replace(/^\/+/, '');
    const root = localDisplayPath(dirnameOf(local), home);
    void createSitePreviewUrl('', local)
      .then((url) => {
        // 仓库外文件的站点根就是它所在目录，地址末段是文件名；去掉末段就是站点前缀。
        const base = url.slice(0, url.lastIndexOf('/') + 1);
        openWebUrl(url, { base, root });
      })
      .catch(showError);
  }

  /**
   * 对话里点了回复中的路径：文件在预览页打开（仓库里的在文件树里定位，仓库外的单开一个标签），
   * 仓库里的目录在文件树里展开，仓库外的目录在访达里显示。
   * 仓库外的 HTML 页面（自由对话里点的本机网页）例外：在浏览器页打开，导航里归到「浏览器」。
   * 有仓库的会话把预览切到这个仓库；自由对话不动预览页正在看的仓库，仓库外的文件跟着开在那边。
   */
  function openMentionedPath(target: LocatedPathView, line?: number): void {
    const inRepo = target.relative !== undefined && workspace !== undefined;
    if (target.kind === 'dir' && !inRepo) {
      void revealInFinder(target.path).catch(showError);
      return;
    }
    if (target.kind === 'file' && !inRepo && !line && desktop && classifyFile(basenameOf(target.path)) === 'html') {
      openLocalHtml(target.path);
      return;
    }
    setPreviewMounted(true);
    if (workspace) setPreviewWorkspace(workspace);
    const lineOption = line ? { line } : {};
    setPreviewRequest({
      nonce: performance.now(),
      open:
        target.kind === 'dir'
          ? { kind: 'dir', path: target.relative ?? '' }
          : { kind: 'file', path: inRepo ? (target.relative ?? '') : target.path, local: !inRepo, ...lineOption },
    });
    setView('preview');
  }

  /** 卡片上的网页自己报上来的地址和标题。 */
  function updateBrowserMeta(id: string, cardId: string, patch: { url?: string; title?: string }): void {
    updateTimeline(id, (current) => patchBrowserCard(current, cardId, patch));
  }

  /** 重新打开收起来的网页：卡片先显示出来，再让主进程把地址加载回去。 */
  function reopenBrowser(cardId: string, owner: string | null = sessionId): void {
    const id = owner;
    if (!id) return;
    const card = (timelines[id] ?? []).find((item) => item.kind === 'browser' && item.id === cardId);
    updateTimeline(id, (current) => reopenBrowserCard(current, cardId));
    if (card?.kind === 'browser' && card.url) {
      void loadBrowser(id, card.url).catch(showError);
    }
  }

  /** 关掉卡片上的网页，留下操作记录。 */
  function closeBrowser(cardId: string, owner: string | null = sessionId): void {
    const id = owner;
    if (id) updateTimeline(id, (current) => closeBrowserCard(current, cardId));
  }

  async function steer(message: string, images?: ImageAttachment[]): Promise<boolean> {
    const id = sessionId;
    const runId = id ? runsRef.current[id]?.runId : null;
    if (!id || !runId) return false;
    // 先画上、记进名单再发：Host 收尾时报的「最后几条没送到」可能比这次请求的回应先到。
    const item = localUserItem(message, images);
    const entry: QueuedMessage = { id: item.id, text: message, ...(images?.length ? { images } : {}) };
    steerLogRef.current[id] = [...(steerLogRef.current[id] ?? []), entry];
    updateTimeline(id, (current) => [...current, item]);
    try {
      if ((await steerRun(runId, message, images)) === 'ended') {
        // 这一轮已经收尾，没插进去：改成排队，做完就发。
        moveSteersToQueue(id, [entry]);
        return true;
      }
      patchRun(id, { status: '已收到补充，当前这步结束后处理' });
      return true;
    } catch (caught) {
      // 没发出去：撤掉这条，输入框会把原文放回去。
      dropSteers(id, [entry.id]);
      showError(caught);
      return false;
    }
  }

  /** 运行中按「做完再发」：排到队尾。这一轮其实已经做完、界面还没换过来的话就直接发。 */
  function queueMessage(message: string, images?: ImageAttachment[]) {
    const id = sessionId;
    if (!id) return;
    const item: QueuedMessage = { id: `queued-${Date.now()}-${++queueSeq}`, text: message, ...(images?.length ? { images } : {}) };
    setQueue(id, [...(queuesRef.current[id] ?? []), item]);
    flushQueue(id);
  }

  function removeQueued(itemId: string) {
    const id = sessionId;
    if (!id) return;
    setQueue(id, (queuesRef.current[id] ?? []).filter((item) => item.id !== itemId));
  }

  /** 排队卡片上的「发送」：上一轮被停掉或失败后，手动接着发这一条，它做完后剩下的照常自动发。 */
  function sendQueuedNow(itemId: string) {
    const id = sessionId;
    if (!id || !ready || !canStartRun(id)) return;
    const items = queuesRef.current[id] ?? [];
    const item = items.find((entry) => entry.id === itemId);
    if (!item) return;
    setQueue(id, items.filter((entry) => entry.id !== itemId));
    void startRun(id, item.text, item.images);
  }

  /** 上一轮正常做完、现在没在跑，就发排队的第一条。开不起来（到了并行上限）就留在队里。 */
  function flushQueue(id: string) {
    if (runsRef.current[id] || outcomeRef.current[id] !== 'completed') return;
    // 时间线已经丢掉的后台会话不自动发：在跑的会话切过去时不重新加载历史，会只剩新的这一问。
    if (!timelinesRef.current[id]) return;
    const [next, ...rest] = queuesRef.current[id] ?? NO_QUEUE;
    if (!next || !canStartRun(id)) return;
    setQueue(id, rest);
    void startRunRef.current(id, next.text, next.images);
  }

  /** 没送到模型的插话：从时间线和名单里拿掉，排到队首（它们本来就该在排队的之前处理），再看能不能马上发。 */
  function moveSteersToQueue(id: string, entries: QueuedMessage[]) {
    if (entries.length === 0) return;
    dropSteers(id, entries.map((entry) => entry.id));
    setQueue(id, [...entries, ...(queuesRef.current[id] ?? [])]);
    flushQueue(id);
  }

  /** 从名单和时间线里拿掉几条插话。时间线已经丢掉的会话不动，免得补出一条空的。 */
  function dropSteers(id: string, itemIds: string[]) {
    const ids = new Set(itemIds);
    const log = steerLogRef.current[id];
    if (log) steerLogRef.current[id] = log.filter((entry) => !ids.has(entry.id));
    setTimelines((current) =>
      current[id] ? { ...current, [id]: current[id].filter((item) => !ids.has(item.id)) } : current,
    );
  }

  function setQueue(id: string, items: QueuedMessage[]) {
    const next = items.length > 0 ? { ...queuesRef.current, [id]: items } : without(queuesRef.current, id);
    queuesRef.current = next;
    setQueues(next);
  }

  function handleEvent(id: string, event: HostEvent, backlog = false) {
    // 没在看的会话也照样画进它的时间线：切回来时在跑的步骤、等确认的卡片都还在。
    updateTimeline(id, (current) => applyHostEvent(current, event));
    switch (event.type) {
      case 'run.started':
        patchRun(id, { runId: event.runId, status: '正在理解任务' });
        // 又开了新的一轮，上一轮的「做完没看」和中断提示都过期了（Host 开跑时已经清过）。
        setSessions((current) => current.map((item) => (item.id === id ? withoutMarks(item) : item)));
        // 时间线末尾那条带「继续」的提示也一起收掉：这一轮已经不缺这半截了。
        dropContinueNotice(id);
        break;
      case 'session.title':
        // 模型起的标题到了：侧栏换掉首句截断的那个，不用等这一轮跑完再拉列表。
        setSessions((current) => current.map((item) => (item.id === id ? { ...item, title: event.title } : item)));
        break;
      case 'run.status':
        patchRun(id, { status: event.text });
        break;
      case 'message.delta':
        // 流式回复每个字都来一次，状态没变就不再更新。
        if (runsRef.current[id]?.status !== '正在回复') patchRun(id, { status: '正在回复' });
        break;
      case 'tool.started':
        patchRun(id, { status: toolProgress(event.item.name) });
        break;
      case 'tool.completed':
        // 工具跑完到模型开始回下一步之间常有几秒到十几秒，状态别停在上一个工具上。
        // 是被超时/自动停下的就把停止原因顶到底部状态行上，不然看着像还在跑。
        patchRun(id, { status: (event.isError ? toolStopped(event.output) : undefined) ?? '正在思考下一步' });
        // 可能改了文件：右侧栏的变更跟着刷新（内部会把一串工具合成一次读取）。
        scopeContext.refresh();
        break;
      case 'approval.requested':
        patchRun(id, { status: `等你确认：${event.approval.title}` });
        // 任务卡在审批上不会自己往下走：Dock 跳一下 + 系统通知，别让它干等。
        // 接管时补发的积压不算：那些确认可能早就批过了，还没批的已经摆在对话里。
        if (!backlog) {
          void window.xiaoheiDesktop?.requestAttention();
          notifyIfAway('小黑需要你确认', event.approval.title, () => selectSession(id));
        }
        break;
      case 'approval.resolved':
        patchRun(id, { status: event.decision === 'deny' ? '已拒绝，小黑在换办法' : '已允许，继续执行' });
        break;
      case 'run.completed':
        avatar.settle(id, 'completed');
        finishRun(id, 'done');
        if (!backlog) notifyIfAway('小黑做完了', sessionTitle(id), () => selectSession(id));
        scopeContext.refresh();
        break;
      case 'run.failed':
        // 自动停下的（防打转、轮数上限）对话末尾已经有带「继续」的提示条，正看着这个会话就不再弹红色横幅。
        if (!(event.resumable && (viewRef.current === 'chat' || viewRef.current === 'commander') && viewedSessionRef.current === id)) {
          setError(runError(id, event.error));
        }
        avatar.settle(id, 'failed');
        finishRun(id, 'failed');
        if (!backlog) {
          notifyIfAway(event.resumable ? '小黑先停下了' : '小黑没能完成', event.error, () => selectSession(id));
        }
        scopeContext.refresh();
        break;
      case 'run.cancelled':
        avatar.settle(id, 'cancelled');
        patchRun(id, { status: '任务已停止' });
        scopeContext.refresh();
        break;
      case 'run.unsent': {
        // 被停掉、或者刚好赶在收尾后面的插话：最后发出的 count 条没送到，挪进排队。
        const log = steerLogRef.current[id] ?? NO_QUEUE;
        moveSteersToQueue(id, event.count > 0 ? log.slice(-event.count) : NO_QUEUE);
        break;
      }
      default:
        break;
    }
  }

  function sessionTitle(id: string): string {
    return sessionsRef.current.find((item) => item.id === id)?.title ?? '';
  }

  /** 在跑的会话出错时，正在看的不是它，就在提示前面带上是哪个会话。 */
  function runError(id: string, text: string): string {
    if (viewedSessionRef.current === id) return text;
    return `「${sessionTitle(id) || '另一个会话'}」：${text}`;
  }

  /** 停止按钮只出现在正在看的会话里，对应的就是这个会话的运行。 */
  function viewedRunId(): string | null {
    return sessionId ? (runsRef.current[sessionId]?.runId ?? null) : null;
  }

  /**
   * 批一条确认。runId 按确认所属的会话取，不看当前在看哪个会话：
   * 浮层批的就是别的会话的确认，之后切过去闸门已经变成「已允许」。
   */
  async function decideApproval(
    ownerSessionId: string,
    approvalId: string,
    decision: ApprovalDecision,
    rule?: string,
  ): Promise<boolean> {
    const runId = runsRef.current[ownerSessionId]?.runId;
    if (!runId) return false;
    try {
      await answerApproval(runId, approvalId, decision, rule);
      return true;
    } catch (caught) {
      // 另一个入口（浮层、对话里的闸门）已经批过，服务端把这个确认清了。
      // 这时界面上它也不再是 pending，报错只会让人困惑。
      if (stillPending(ownerSessionId, approvalId)) {
        showError(caught);
        return false;
      }
      return true;
    }
  }

  function stillPending(id: string, approvalId: string): boolean {
    return (timelinesRef.current[id] ?? NO_ITEMS).some(
      (item) => item.kind === 'tool' && item.approval?.id === approvalId && item.approval.state === 'pending',
    );
  }

  async function stopRun() {
    const runId = viewedRunId();
    if (!sessionId || !runId) return;
    patchRun(sessionId, { status: '正在停止' });
    try {
      await cancelRun(runId);
    } catch (caught) {
      showError(caught);
    }
  }

  function showError(caught: unknown) {
    setError(errorText(caught));
  }

  return (
    <div className={`app-shell${sidebarOpen ? '' : ' is-sidebar-collapsed'}${macWindow ? ' is-mac' : ''}`}>
      {/* Windows / Linux 的最小化 / 最大化 / 关闭：没有系统标题栏，这三个按钮就是顶栏的右端。 */}
      <WindowControls />
      {/* 网页挂在这里，靠卡片上报的位置定位；会话切走、卡片滚出视口都不会销毁它。 */}
      <BrowserDock
        cards={liveBrowsers}
        onTitle={(id, cardId, title) => updateBrowserMeta(id, cardId, { title })}
        onUrl={(id, cardId, url) => updateBrowserMeta(id, cardId, { url })}
      />
      {/*
       * 对话页的侧栏开关在顶栏里（和右侧栏开关对称）；浏览器页和代码预览页也把开关放进了自己的顶栏。
       * 剩下的设置、定时、记忆页没有顶栏框，收起后在左上角 fixed 留一个按钮才找得回来。
       */}
      {sidebarOpen || view === 'chat' || view === 'commander' || view === 'web' || view === 'preview' ? null : (
        <SidebarToggle floated onToggle={() => changeSidebar(true)} />
      )}
      {sidebarOpen ? (
        <SessionSidebar
          workspaces={workspaces}
          sessions={sessions}
          selectedSessionId={sessionId}
          selectedWorkspaceId={workspaceId}
          active={view === 'chat'}
          runMarks={runMarks}
          workMarks={workMarks}
          onCreateSession={startDraft}
          onSelectSession={selectSession}
          onRenameSession={(id, title) => void renameSessionTitle(id, title)}
          onDeleteSession={(id) => void removeSession(id)}
          onArchiveSession={(id) => void setSessionArchived(id, true)}
          onPinSession={(id, pinned) => void setSessionPinned(id, pinned)}
          onOpenWorkspace={(id) => {
            const target = workspaces.find((item) => item.id === id);
            if (target) openPreview(target, 'files');
          }}
          onOpenWeb={desktop ? () => openWeb() : undefined}
          webActive={view === 'web'}
          onOpenSettings={() => setView('settings')}
          settingsActive={view === 'settings'}
          appUpdateAvailable={Boolean(
            packaged && appUpdateCheck && !appUpdateCheck.dismissed && hasAppUpdate(appUpdateCheck),
          )}
          {...(appUpdateCheck?.targetVersion && appUpdateCheck.targetVersion !== appUpdateCheck.appVersion
            ? { appUpdateVersion: appUpdateCheck.targetVersion }
            : {})}
          onAppUpdate={openAppUpdate}
          onDismissAppUpdate={dismissAppUpdate}
          onOpenSchedule={() => setView('schedule')}
          scheduleActive={view === 'schedule'}
          onOpenMemory={() => setView('memory')}
          memoryActive={view === 'memory'}
          memoryPending={memoryPending}
          onCreateCommanderSession={() => startCommanderDraft()}
          draftCommander={draftCommander && !sessionId}
          recentPages={pageVisits}
          activePage={pageKey}
          onOpenPage={openPage}
          packaged={packaged}
        />
      ) : null}

      {/* 浏览器页：标签、地址、对话栏的内容都留着，切走只挪出视口。 */}
      {webMounted ? (
        <BrowserPage
          desktop={desktop}
          active={view === 'web'}
          request={webRequest}
          zoom={appearance.browserPageZoom}
          onZoom={(browserPageZoom) => updateAppearance({ browserPageZoom })}
          sidebarOpen={sidebarOpen}
          onToggleSidebar={toggleSidebar}
          onClose={() => setView(currentConversationView())}
        />
      ) : null}

      {/* 代码预览页：同样常驻，切走只挪出视口。git 状态每刷新一次，预览就核对一遍文件有没有变。 */}
      {previewMounted ? (
        <PreviewPage
          workspace={previewWorkspace}
          active={view === 'preview'}
          changeSignal={scopeContext.context}
          request={previewRequest}
          home={home}
          appearance={appearance}
          onAppearance={updateAppearance}
          sidebarOpen={sidebarOpen}
          onToggleSidebar={toggleSidebar}
          onClose={() => setView(currentConversationView())}
          onReveal={desktop ? (dir) => void revealInFinder(dir).catch(showError) : undefined}
        />
      ) : null}

      {/* 定时页：常驻挂着，切走只隐藏，展开的任务和没存的表单都还在。 */}
      <SchedulePage
        active={view === 'schedule'}
        sessions={sessions}
        workspaces={workspaces}
        enabledModels={enabledModels}
        onOpenSession={openScheduledSession}
        onTrial={(created, prompt) => void startScheduleTrial(created, prompt)}
        onArchive={(id) => void setSessionArchived(id, true)}
      />

      {/* 记忆页：常驻挂着，切走只隐藏，正在改的性格草稿还在。 */}
      <MemoryPage active={view === 'memory'} onPendingChange={setMemoryPending} onOpenFile={openMemoryFile} />

      {view === 'settings' ? (
        <ModelSettings
          needsSetup={!configured}
          group={settingsGroup}
          onGroupChange={setSettingsGroup}
          appearance={appearance}
          onAppearance={updateAppearance}
          onSaved={() => void refreshMeta()}
          archivedSessions={archivedSessions}
          workspaces={workspaces}
          onRestoreArchived={(id) => void setSessionArchived(id, false)}
          onDeleteArchived={(id) => void removeSession(id)}
          appUpdateRequest={appUpdateRequest}
          onAppUpdateCheck={setAppUpdateCheck}
          onOpenArchived={(id) => {
            // 先恢复再切过去，免得打开着一个侧栏里找不到的会话。
            void setSessionArchived(id, false);
            selectSession(id);
          }}
          {...(buildInfo ? { buildInfo } : {})}
        />
      ) : null}

      {/* 切到设置页时只隐藏会话区，不卸载，输入框里没发出去的文字还在。指挥官页共用这块对话区。 */}
      <section
        className={`workspace-shell${(showCommander ? squadPanel.open : panel.open) ? '' : ' is-panel-closed'}`}
        hidden={view !== 'chat' && view !== 'commander'}
      >
        <ContentHeader
          title={session?.title ?? (draftCommander ? '指挥官' : '新会话')}
          scope={
            showCommander
              ? `指挥官 · 队伍 ${squadMembers(shownSquad ?? DEFAULT_COMMANDER_SQUAD).length} 人`
              : scopeName
          }
          hasWorkspace={showCommander ? false : Boolean(workspace)}
          running={Boolean(viewedRun)}
          rounds={showCommander ? 0 : viewedRun ? turnRounds : 0}
          startedAt={showCommander ? null : (viewedRun?.startedAt ?? null)}
          sidebarOpen={sidebarOpen}
          onToggleSidebar={toggleSidebar}
          panelAvailable={showCommander || Boolean(sessionId)}
          panelOpen={showCommander ? squadPanel.open : panel.open}
          onTogglePanel={showCommander ? squadPanel.toggle : panel.toggle}
        />

        {/* 顶栏通到最右，下面一行是「对话 | 右侧栏」。 */}
        <div className="workspace-body">
          <main className={`workbench${isEmpty ? ' is-empty' : ''}`}>
            {/* 放在对话这一栏里：右侧栏打开时提示条也和正文对齐。 */}
            <div className="error-slot">
              {error ? (
                <div className="error-banner" role="alert">
                  <span>{error}</span>
                  <button type="button" onClick={() => setError('')}>关闭</button>
                </div>
              ) : null}
            </div>
            <ScheduleRunBanner session={session} />

            <section className="conversation-stage">
              <Conversation
                // 换会话时重新挂载：滚动状态回到「贴底跟随」，加载完直接停在最底部。
                // key 跟着实际显示的这屏数据走：切到还没加载完的会话时先留着上一屏，不重挂载、不重解析。
                key={showingSession ?? ''}
                items={items}
                hasSession={Boolean(sessionId)}
                {...(showingSession ? { sessionId: showingSession } : {})}
                {...(shownWorkspace ? { root: shownWorkspace.path, workspaceId: shownWorkspace.id } : {})}
                onOpenFile={stableActions.onOpenFile}
                canReveal={desktop}
                running={Boolean(viewedRun)}
                status={viewedRun?.status ?? ''}
                human={view === 'commander'}
                tasks={view === 'commander' ? commanderTasks : undefined}
                onBrowserReopen={stableActions.onBrowserReopen}
                onBrowserClose={stableActions.onBrowserClose}
                browserZoom={appearance.browserZoom}
                onBrowserZoom={stableActions.onBrowserZoom}
                hero={
                  isEmpty ? (
                    <XiaoheiAvatar
                      variant="hero"
                      mood={avatar.mood}
                      status={viewedRun?.status ?? ''}
                      paused={view !== 'chat' && view !== 'commander'}
                      loopAll={avatar.pinned}
                      onShotEnd={avatar.endShot}
                      onLeave={flight.takeOff}
                    />
                  ) : undefined
                }
                onApproval={stableActions.onApproval}
                onUndoMemory={stableActions.onUndoMemory}
                onContinue={stableActions.onContinue}
                onDismissInterrupted={stableActions.onDismissInterrupted}
                onFork={stableActions.onFork}
                onOpenFork={stableActions.onOpenFork}
                onEdit={stableActions.onEdit}
              />
            </section>

            <Composer
              enabled={ready}
              sessionKey={sessionId}
              running={Boolean(viewedRun)}
              steerOnly={view === 'commander'}
              lockedReason={
                !viewedRun && runCount >= MAX_PARALLEL_RUNS
                  ? `已有 ${runCount} 个会话在运行，等其中一个结束才能在这里提问`
                  : undefined
              }
              modelId={modelId}
              models={enabledModels}
              costRatios={ratios}
              providerNames={modelProviderNames}
              onSelectModel={desktop ? (ref) => void selectModel(ref) : undefined}
              effort={effort}
              onSelectEffort={desktop ? (level) => void selectEffort(level) : undefined}
              contextLimit={contextLimit}
              onSelectContextLimit={desktop ? (limit) => void selectContextLimit(limit) : undefined}
              approvalMode={approvalMode}
              onSelectApprovalMode={(next) => void selectApprovalMode(next)}
              scopeLabel={scopeName}
              hasWorkspace={Boolean(workspace)}
              commanderScope={Boolean(session?.commander) || (draftCommander && !sessionId)}
              branch={gitBranch}
              // 还没问过的会话才能换空间；问过之后 Agent 已经在那个目录里干活了。
              scopePicker={
                view === 'commander'
                  ? undefined
                  : ready && !viewedRun && isEmpty
                    ? {
                        workspaces,
                        selectedId: workspace?.id ?? null,
                        commanderSelected: draftCommander && !sessionId,
                        onSelect: selectScope,
                        onSelectCommander: startCommanderDraft,
                        onAdd: () => void addScope(),
                      }
                    : undefined
              }
              quote={quote}
              onQuoteTaken={() => setQuote(null)}
              incomingImage={incomingImage}
              edit={editRequest}
              onEditTaken={() => setEditRequest(null)}
              loadSkills={() => listSkills(workspace?.id ?? null)}
              onSend={sendMessage}
              onSteer={steer}
              onQueue={queueMessage}
              queue={sessionId ? (queues[sessionId] ?? NO_QUEUE) : NO_QUEUE}
              onSendQueued={sendQueuedNow}
              onRemoveQueued={removeQueued}
              onStop={() => void stopRun()}
              mentionAgents={mentionAgents}
              placeholder={
                view === 'commander' || (draftCommander && !sessionId)
                  ? '跟指挥官说一句，比如「@Claude Code 修一下登录页」'
                  : undefined
              }
            />
          </main>

          {showCommander ? (
            <CommanderRail
              view={commanderView}
              tasks={commanderTasks}
              {...(shownSquad ? { squad: shownSquad } : {})}
              onSquadChange={
                session?.commander ? (next) => void changeCommanderSquad(next) : setDraftSquad
              }
              squadModels={session?.commander ? session.commanderModels : draftModels}
              squadModelOptions={dispatchModelOptions}
              onSquadModelsChange={
                session?.commander ? (next) => void changeCommanderModels(next) : setDraftModels
              }
              squadDraft={draftCommander && !sessionId}
              commanderRunning={Boolean(sessionId && runs[sessionId])}
              onOpenSession={selectSession}
              onMerge={async (taskId) => {
                const merged = await mergeCommanderTask(taskId);
                patchCommanderTask(merged);
              }}
              onStop={async (taskId) => {
                const stopped = await stopCommanderTask(taskId);
                patchCommanderTask(stopped);
              }}
              onDecideApproval={async (taskId, approvalId, decision) => {
                const answered = await answerCommanderApproval(taskId, approvalId, decision);
                patchCommanderTask(answered);
              }}
              usage={contextUsage}
              contextWindow={scopeContext.context?.contextWindow ?? null}
              breakdown={scopeContext.context?.breakdown ?? null}
              onCompact={sessionId && ready ? () => void compactContext() : undefined}
              compactBlocked={compactBlocked}
            />
          ) : (
            <ContextPanel
              open={panel.open}
              // 屏幕上始终只有一只小黑：还没开始对话时它在首页中间，开始以后才到右侧栏。
              top={
                isEmpty ? undefined : (
                  <XiaoheiAvatar
                    ref={flight.landingRef}
                    variant="panel"
                    mood={avatar.mood}
                    status={viewedRun?.status ?? ''}
                    paused={view !== 'chat' || !panel.open}
                    loopAll={avatar.pinned}
                    onShotEnd={avatar.endShot}
                    concealed={flight.concealLanding}
                  />
                )
              }
              workspace={workspace}
              context={scopeContext.context}
              error={scopeContext.error}
              usage={contextUsage}
              onCompact={sessionId && ready ? () => void compactContext() : undefined}
              compactBlocked={compactBlocked}
              onOpenPreview={(target) => openPreview(target, 'files')}
              onOpenChanges={(target) => openPreview(target, 'changes')}
              onOpenPart={(part) => setContextPart(part)}
              onOpenSkill={openSkill}
            />
          )}

          {/* 上下文详情：盖在右栏和对话上，点右栏的分项打开。换会话时收起（看的是上一个会话的原文）。 */}
          {sessionId && contextPart && knownContext && view !== 'commander' ? (
            <ContextViewer
              sessionId={sessionId}
              part={contextPart}
              tokens={knownContext.tokens}
              contextWindow={knownContext.contextWindow}
              breakdown={knownContext.breakdown}
              codeTheme={appearance.codeTheme}
              onSelect={setContextPart}
              onClose={() => setContextPart(null)}
            />
          ) : null}
        </div>
      </section>

      {/* 首页飞往右侧栏的那只小黑（飞行中才有）。 */}
      {flight.flyer}

      <ApprovalInbox
        items={remoteApprovals}
        insetRight={
          (showCommander ? squadPanel.open : panel.open) ? COMMANDER_RAIL_WIDTH + 4 : undefined
        }
        onDecide={(item, decision, rule) => decideApproval(item.sessionId, item.approval.id, decision, rule)}
        onOpen={selectSession}
      />

      {/* 小黑自己窗口里的划词：全局钩子读不到这里的选区，用 renderer 的 getSelection() 补一份。 */}
      <InAppSelection
        onQuote={(text) => {
          // 引用要进会话输入框，停在设置页时先切回会话。
          setView(currentConversationView());
          setQuote({ text, nonce: performance.now() });
        }}
        onHandoff={(draft) => handoffToNewChat(draft)}
      />
    </div>
  );
}

/** 留正在看的、正在跑的，和最近看过的几个会话的时间线；其余丢掉，下次打开重新加载。 */
function keepTimelines(
  current: Record<string, TimelineItem[]>,
  viewed: string | null,
  running: Record<string, LiveRun>,
  recent: readonly string[],
): Record<string, TimelineItem[]> {
  const keep = new Set(recent);
  if (viewed) keep.add(viewed);
  for (const id of Object.keys(running)) keep.add(id);
  const next: Record<string, TimelineItem[]> = {};
  for (const [id, items] of Object.entries(current)) {
    if (keep.has(id)) next[id] = items;
  }
  return next;
}

/** 侧栏的顺序：最近更新在前，和 Host 的 listSessions 一致。 */
function byUpdatedAt(a: SessionView, b: SessionView): number {
  return b.updatedAt.localeCompare(a.updatedAt);
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

/**
 * 去掉会话上「需要你看一眼」的标记：做完没看、上次被中断。看过、又开了一轮、或者已经确认完，都不用再提醒。
 * 不变时返回原对象，不触发重渲染。
 */
function withoutMarks(session: SessionView): SessionView {
  if (!session.finishedAt && !session.finishedKind && !session.interruptedAt) return session;
  const next = { ...session };
  delete next.finishedAt;
  delete next.finishedKind;
  delete next.interruptedAt;
  delete next.interruptedReason;
  return next;
}

function errorText(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

/** 二进制响应转成 base64：编辑历史消息时把原图放回输入框用。 */
async function base64Of(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

/** 最后一次提问之后跑了几圈模型响应：一条回复算一圈，并发几个工具调用也只算一圈。 */
function countTurnRounds(items: TimelineItem[]): number {
  let rounds = 0;
  for (const item of items) {
    if (item.kind === 'user') rounds = 0;
    else if (item.kind === 'assistant') rounds += 1;
  }
  return rounds;
}

/** 窗口不在前台时发系统通知，点一下回到对应的会话。浏览器预览里没授权就不发。 */
function notifyIfAway(title: string, body: string, onOpen: () => void) {
  if (document.visibilityState === 'visible' && document.hasFocus()) return;
  if (typeof Notification === 'undefined' || Notification.permission === 'denied') return;
  try {
    const notification = new Notification(title, { body: body.slice(0, 120), silent: false });
    notification.onclick = () => {
      // 渲染层的 window.focus() 拿不到应用级前台，让主进程把窗口真带到前面。
      void window.xiaoheiDesktop?.focusWindow();
      onOpen();
    };
  } catch {
    // 不支持通知的环境忽略。
  }
}
