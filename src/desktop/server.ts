import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AgentSession, AgentSessionEvent, SessionManager, Skill } from '@earendil-works/pi-coding-agent';
import type { ImageContent } from '@earendil-works/pi-ai';
import { chatToolNames, listSkills, runChat, skillNames, TurnLimitError } from '../agent.ts';
import { PREVIEW_ASSET_PREFIX, PREVIEW_SITE_PREFIX, routeFiles } from './file-routes.ts';
import { McpAdmin } from './mcp-admin.ts';
import { routeMcp } from './mcp-routes.ts';
import { pipeStream, RunStream } from './run-stream.ts';
import { LOCAL_ACCESS, RemoteGate, type Access, type RemoteGateOptions } from './remote-gate.ts';
import { routeRemoteAdmin } from './remote-routes.ts';
import { runScheduledTask, type UnattendedPolicy } from './scheduled-run.ts';
import { routeSchedules } from './schedule-routes.ts';
import { COMMANDER_AGENTS, Commander, type CommanderRunOutcome, type CommanderToolkit } from './commander.ts';
import { commanderModelOptions } from './commander-models.ts';
import { DEFAULT_COMMANDER_SQUAD, normalizeCommanderModels, normalizeSquad, squadOf } from './commander-squad.ts';
import { routeCommander } from './commander-routes.ts';
import { ScheduleStore } from './schedule-store.ts';
import { Scheduler, type SchedulerNotice } from './scheduler.ts';
import type { ApprovalMode, ApprovalRequest } from '../agent-guard.ts';
import type { BrowserBridge } from '../browser-tools.ts';
import { fetchModelCatalog } from '../model-catalog.ts';
import { isModelConfigured, normalizeModelRef, parseEnabledModels, shortModelName } from '../model-config.ts';
import { cannotSeeImagesHint, cannotSeeImagesReply, withImageErrorHint } from '../image-support.ts';
import { contextWindowFor, currentModelId, windowsReady } from '../model-runtime.ts';
import { frozenMemoryContext, memoryItem, mergeMemoryItems, MemoryStore, type RecentSession } from '../memory.ts';
import { DreamStore } from '../memory-dream.ts';
import { EXTRACT_TIMEOUT_MS, updateMemory } from '../memory-extract.ts';
import { NoteStore } from '../memory-notes.ts';
import { SelfStore, formatSelfBlock } from '../memory-self.ts';
import { styleTextFromEnv } from '../style-config.ts';
import { Dreamer } from './dreamer.ts';
import { routeMemory } from './memory-routes.ts';
import { generateSessionTitle } from '../session-title.ts';
import { CatalogStore } from './catalog.ts';
import { phoneSessions } from './phone-sessions.ts';
import { SESSION_SEARCH_QUERY_LIMIT } from './protocol.ts';
import { SessionQuestionIndex } from './session-search.ts';
import { SessionTimelineCache } from './session-timeline-cache.ts';
import { THUMBNAIL_SKIP_BYTES, type Thumbnailer } from './thumbnail.ts';
import { MAX_TURNS, recentTurns, withImageRefs } from './timeline-window.ts';
import { UiPrefsStore } from './ui-prefs.ts';
import { ApprovalRulesError, ApprovalRulesStore } from './approval-rules.ts';
import {
  deleteChatSession,
  forkChatSession,
  forkEntryId,
  ForkSessionError,
  openChatSession,
} from './chat-sessions.ts';
import { contextSource } from './context-breakdown.ts';
import { readGitStatus } from './git-status.ts';
import {
  HttpError,
  hasSafeHost,
  isAuthorized,
  openEventStream,
  readJson,
  send,
  sendJson,
  serveApp,
  writeEvent,
} from './http-utils.ts';
import type {
  ApprovalDecision,
  ContextBreakdownView,
  ContextPartKey,
  ContextSourceView,
  HostEvent,
  ImageAttachment,
  QuickAction,
  TimelineItem,
  UsageView,
  QuickEvent,
  QuickRequest,
  QuickTurn,
  ScopeContextView,
  SessionView,
  SkillView,
  WorkspaceView,
  CommanderTaskEvent,
  CommanderTaskView,
} from './protocol.ts';
import { QUICK_LIMITS, quickAnswer } from '../quick.ts';
import { toSkillCommand, withoutSkillBody } from '../skill-command.ts';
import type { BoardTracker } from './board.ts';
import {
  assistantError,
  assistantId,
  assistantText,
  assistantThinking,
  clip,
  compactionNotice,
  interruptedNotice,
  isTruncatedToolResult,
  joinThinking,
  mergeDuration,
  mergeUsage,
  toolDiff,
  toolItemId,
  toolText,
  TRUNCATED_TOOL_TEXT,
  usageView,
  userItem,
  userText,
} from './views.ts';

export type DesktopServerOptions = {
  host?: string;
  port?: number;
  dataDir: string;
  webRoot: string;
  token?: string;
  /** 桌面端传入；没有时不加载浏览器工具。 */
  browser?: BrowserBridge;
  /** 桌面端传入：会话的运行状态同步给 Agent Board 的只读接口。 */
  board?: BoardTracker;
  /** 桌面端传入：把图片交给主进程缩成缩略图（nativeImage 只在主进程里能用）。没有时缩略图请求直接发原图。 */
  thumbnail?: Thumbnailer;
  /** 定时任务有结果要告诉用户时调（桌面端用它发系统通知）。不传就不通知。 */
  onSchedulerNotice?: (notice: SchedulerNotice) => void;
  /**
   * 定时任务的调度器要不要自己按时钟跑。默认跑；测试里关掉，用 tickScheduler 手动驱动，
   * 免得和真实时间纠缠。
   */
  autoSchedule?: boolean;
  /** 调度器用的时钟，测试注入假的。 */
  schedulerNow?: () => Date;
  /** 手机远程入口的监听细节，测试里换成本机地址、放开对端检查。正常运行不传。 */
  remote?: Pick<RemoteGateOptions, 'address' | 'allowPeer' | 'port' | 'now' | 'reconcileMs'>;
};

export type RunningDesktopServer = {
  port: number;
  close(): Promise<void>;
  /** 手动让调度器看一遍并等这一轮启动的运行都跑完。只给测试用。 */
  tickScheduler(): Promise<void>;
};

type PendingApproval = {
  runId: string;
  toolCallId: string;
  resolve: (decision: ApprovalDecision) => void;
  /** 这条确认提供了「以后都允许」时，是要放行的那条命令；存规则前要拿它核对。没有就不能加白名单。 */
  ruleFor?: string;
  /** 带红色风险提示文案。只有 risky 且没有 grant 时，手机上放行才要输确认码。 */
  risky: boolean;
  /** 「本会话不再询问」记住的键（有它就提供这个选项）。带了它的确认属于普通确认，risk 只是附带提醒，手机上放行不要码。 */
  grant?: string;
  /** 确认卡片的标题，会话列表里「在等什么」用。 */
  title: string;
};

type ActiveRun = {
  sessionId: string;
  abort: AbortController;
  /** 这一轮开始的时刻：运行标记和中断提示都按它算「上次跑到什么时候」。 */
  startedAt: string;
  /**
   * 应用正在退出：这一轮是被关掉应用打断的，不是用户主动点的停止。
   * 运行标记要留在 catalog 里，下次启动才能提示「上次没跑完」。
   */
  exiting?: boolean;
  /** 会话建好之后才有，用来转发插话。 */
  session?: AgentSession;
  /** 这一轮已经收尾：再来的插话送不到模型，界面改成排队。之后还要写盘、等标题，运行本身会再挂一会儿。 */
  ended?: boolean;
};

type ServerState = {
  options: DesktopServerOptions;
  catalog: CatalogStore;
  prefs: UiPrefsStore;
  agentDir: string;
  scratchDir: string;
  runs: Map<string, ActiveRun>;
  /**
   * 每个运行的事件流：界面断线重连、刷新、重开窗口都靠它按序号接回。
   * 运行收尾后还留一阵（STREAM_RETENTION_MS），晚到的连接也能看到结局。
   */
  streams: Map<string, RunStream>;
  approvals: Map<string, PendingApproval>;
  /** 每个会话「本会话不再询问」过的类别。只存在内存里，Host 重启后重新询问。 */
  grants: Map<string, Set<string>>;
  /** 命令白名单：「以后都允许」存下的规则，所有会话共用。权限门每次调用都从这里取。 */
  rules: ApprovalRulesStore;
  /** 确认模式，所有会话共用。启动时从 ui-prefs.json 读，之后只跟 PUT /api/prefs 走。 */
  approvalMode: ApprovalMode;
  /** 按工作目录记最近一问实际加载的 skill，右侧栏用。只在内存里，Host 重启后等下一问再填。 */
  skills: Map<string, SkillView[]>;
  memory: MemoryStore;
  /** 每问笔记：夜里整理的材料。 */
  notes: NoteStore;
  /** 小黑的性格和心情。 */
  self: SelfStore;
  /** 夜里整理的更新记录和进度。 */
  dreams: DreamStore;
  /** 夜里整理什么时候跑。 */
  dreamer: Dreamer;
  /** 设置页的 MCP 服务：配置、连接状态、OAuth 登录；右栏也读它。 */
  mcp: McpAdmin;
  /** 侧栏搜索：在会话里的提问记录中找。解析过的提问按会话文件缓存。 */
  sessionQuestions: SessionQuestionIndex;
  /** 会话时间线：对话、图片和右栏上下文共用一份按文件时间戳缓存的解析结果。 */
  timelines: SessionTimelineCache;
  /**
   * 每问跑完后在后台整理记忆，按运行 id 放结果。界面收到 run.completed 后来取一次，取走就删；
   * 没人来取的过一阵自己清掉（结果已经写进记忆历史，下次打开会话照样看得到）。
   */
  memoryJobs: Map<string, Promise<MemoryTimelineItem | undefined>>;
  /** 定时任务：存储和调度器。「定时」页的接口和到点触发都靠它。 */
  schedules: ScheduleStore;
  scheduler: Scheduler;
  /** 手机远程入口：监听、配对、设备、确认码。 */
  remote: RemoteGate;
  /** 指挥官：任务模型、四个 worker 的执行器和任务事件流。 */
  commander: Commander;
};

type MemoryTimelineItem = Extract<TimelineItem, { kind: 'memory' }>;

export async function startDesktopServer(options: DesktopServerOptions): Promise<RunningDesktopServer> {
  const agentDir = path.join(options.dataDir, 'pi-agent');
  // pi 的 rg/fd 下载位置、全局 AGENTS.md、技能等都按这个目录找，不碰本机 pi CLI 的 ~/.pi/agent。
  process.env.PI_CODING_AGENT_DIR ??= agentDir;
  const prefs = new UiPrefsStore(options.dataDir);
  const schedules = await ScheduleStore.open(options.dataDir);
  // 任务文件是给人看、也给人改的普通 JSON，但不专门起定时器盯着：
  // 定时页读列表时（schedule-routes 里）、调度器每 30 秒看一遍之前（beforeScan）各顺手 stat 一下，
  // 改过就换掉内存里的，所以「打开定时页」或「到点看一眼」都会先把外部改动吸收进来。
  // scheduler 的运行要用到 state，而 state 又要放 scheduler：先放个占位，建好 state 再接上。
  let stateRef: ServerState | undefined;
  const scheduler = new Scheduler({
    store: schedules,
    ...(options.schedulerNow ? { now: options.schedulerNow } : {}),
    beforeScan: () => schedules.reloadExternal(options.schedulerNow?.() ?? new Date()).then(() => undefined),
    run: (request) => runScheduledTask(scheduledRunHost(stateRef!), { ...request, ...(options.schedulerNow ? { now: options.schedulerNow } : {}) }),
    notify: (notice) => options.onSchedulerNotice?.(notice),
    workspaceExists: async (task) => (task.workspaceId ? Boolean(await stateRef!.catalog.getWorkspace(task.workspaceId)) : true),
    onError: (error) => console.warn(`[schedule] ${errorText(error)}`),
  });
  // 手机远程入口：默认关；开了才在 Tailscale 地址上监听。进来的请求过完门禁后走和桌面一样的接口处理。
  const remote = await RemoteGate.open({
    dataDir: options.dataDir,
    webRoot: options.webRoot,
    // 手机 App 的安装包放在 dist/android/，和 dist/renderer 并排（npm run android:build 构建）。
    apkFile: path.join(path.dirname(options.webRoot), 'android', 'xiaohei.apk'),
    ...options.remote,
    handleApi: (req, res, url, access) => routeApi(req, res, url, stateRef!, access),
  });
  // 记忆、笔记、性格心情、更新记录都放在 memory/ 下面，各管各的文件。
  const memoryRoot = path.join(options.dataDir, 'memory');
  const catalog = new CatalogStore(options.dataDir);
  const memory = new MemoryStore(memoryRoot);
  const notes = new NoteStore(memoryRoot);
  const self = new SelfStore(memoryRoot);
  const dreams = new DreamStore(memoryRoot);
  // 指挥官：任务模型 + 执行器。host 里的回调在调用时才读 stateRef（那时 state 已经建好）。
  const commander = new Commander({
    dataDir: options.dataDir,
    catalog,
    host: {
      runXiaohei: (args) => runCommanderXiaohei(stateRef!, args),
      cancelRun: (runId) => stateRef?.runs.get(runId)?.abort.abort(),
      answerApproval: async (runId, approvalId, decision, rule) => {
        const state = stateRef!;
        const pending = state.approvals.get(approvalId);
        if (!pending || pending.runId !== runId) throw new HttpError(404, '这个确认已经失效');
        if (decision === 'allow-always') await saveApprovalRule(state, pending, { rule });
        pending.resolve(decision);
      },
      // 一批任务跑完后把结果合成一条发回发起派单的会话，让小黑汇总转告用户。
      tasksFinished: (tasks) => deliverTaskResults(stateRef!, tasks),
      // need_user 里程碑（卡住 / 等用户拍板）立刻叫醒发起会话的指挥官；info 级别不叫。
      taskNeedsUser: (task, event) => deliverTaskMilestone(stateRef!, task, event),
    },
  });
  await commander.init();
  const state: ServerState = {
    options,
    catalog,
    prefs,
    agentDir,
    scratchDir: path.join(options.dataDir, 'scratch'),
    runs: new Map(),
    streams: new Map(),
    approvals: new Map(),
    grants: new Map(),
    rules: await ApprovalRulesStore.open(options.dataDir),
    approvalMode: (await prefs.read()).approvalMode,
    skills: new Map(),
    memory,
    notes,
    self,
    dreams,
    dreamer: new Dreamer({
      dataDir: options.dataDir,
      catalog,
      memory,
      notes,
      self,
      dreams,
      activeRunStarts: () => [...(stateRef?.runs.values() ?? [])].map((run) => run.startedAt),
      ...(options.schedulerNow ? { now: options.schedulerNow } : {}),
    }),
    mcp: new McpAdmin({ agentDir, cwd: path.join(options.dataDir, 'scratch') }),
    sessionQuestions: new SessionQuestionIndex(options.dataDir),
    timelines: new SessionTimelineCache(options.dataDir),
    memoryJobs: new Map(),
    schedules,
    scheduler,
    remote,
    commander,
  };
  stateRef = state;
  const server = createServer((req, res) => {
    void route(req, res, state).catch((error) => handleError(res, error, req.url));
  });

  // 上次退出时还在跑的任务：残留的运行标记转成会话上的中断提示，第一个 GET /api/sessions 就带得上。
  const interrupted = await state.catalog.settleInterrupted();
  if (interrupted.length > 0) console.log(`[sessions] 上次退出时有 ${interrupted.length} 个会话的任务没跑完`);
  // 指挥官对话的固定会话：没有就建一个（侧栏不单独列，从顶部的「指挥官」入口进）。
  await state.catalog.ensureCommanderSession();
  // 过期的日记在后台清掉：写日记时只顺手清自己那个目录，很久没碰的仓库靠这里。清不掉不影响启动。
  void state.memory.pruneDiaries().catch((error: unknown) => console.warn(`[memory] 清理过期日记失败：${errorText(error)}`));
  void state.notes.prune().catch((error: unknown) => console.warn(`[memory] 清理过期笔记失败：${errorText(error)}`));
  // 仓库换过路径会留下一个旧目录：按 identity 里的 git remote 认出来，合并回一个（旧目录进 backups）。
  void state.memory
    .mergeProjects()
    .then((merged) => {
      for (const item of merged) {
        console.log(`[memory] 合并了「${item.name}」的记忆：${item.removed.join('、')} → ${item.kept}（条目 ${item.entries}、日记 ${item.diaryDays} 天）`);
      }
    })
    .catch((error: unknown) => console.warn(`[memory] 合并仓库记忆失败：${errorText(error)}`));

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;
  // 上次退出时被打断的定时运行已经由 settleInterrupted 标成「中断」；这里开始按时钟看哪些任务到点了。
  if (options.autoSchedule !== false) {
    scheduler.start();
    // 夜里的整理跟着定时任务一起开关：测试里不让它按真实时钟跑。
    state.dreamer.start();
  }

  return {
    port,
    tickScheduler: async () => {
      await scheduler.tick();
      await scheduler.settled();
    },
    close: async () => {
      // 先停调度器：不再开新的定时运行，在跑的中止并等它们收尾记完账，再去关别的。
      await scheduler.stop();
      state.dreamer.stop();
      // 先不再接手机的请求。
      await remote.close();
      // 指挥官任务里的外部 CLI 和运行都要停掉。
      await state.commander.close();
      // 还在等浏览器授权的登录进程不留着。
      state.mcp.close();
      for (const run of state.runs.values()) {
        // 关应用打断的任务不算「用户主动停」：标记留着，下次启动变成会话上的「上次没跑完」。
        run.exiting = true;
        run.abort.abort();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

async function route(req: IncomingMessage, res: ServerResponse, state: ServerState): Promise<void> {
  if (!hasSafeHost(req)) throw new HttpError(403, '拒绝未知来源');

  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  // 本机口免 Cookie 的两类子路径：
  // 1) /api/files/asset/：沙箱 iframe 里的图片/CSS 子资源（SameSite=Strict Cookie 带不上），走独立预览令牌；
  // 2) /api/files/site/（注意带尾斜杠）：交给系统浏览器打开的站点页面，浏览器没有会话 Cookie，凭绑定根目录的令牌读取。
  // 签发站点地址的 POST /api/files/site 不带尾斜杠，不在这里豁免，仍然要会话 Cookie；手机远程口也不走这里。
  if (
    !url.pathname.startsWith(PREVIEW_ASSET_PREFIX) &&
    !url.pathname.startsWith(PREVIEW_SITE_PREFIX) &&
    !isAuthorized(req, state.options.token)
  ) {
    throw new HttpError(401, '桌面连接已失效，请重启应用');
  }
  if (url.pathname.startsWith('/api/')) {
    await routeApi(req, res, url, state);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, '不支持这个请求方法');
  await serveApp(res, state.options.webRoot, url.pathname);
}

async function routeApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  state: ServerState,
  /** 请求从哪个口进来：桌面界面的本机口，还是手机的远程口（已过门禁，带着认出来的设备）。 */
  access: Access = LOCAL_ACCESS,
): Promise<void> {
  const { catalog, options } = state;
  if (url.pathname === '/api/remote' || url.pathname.startsWith('/api/remote/')) {
    await routeRemoteAdmin(req, res, url, state.remote, access);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/commander/models') {
    // 派单模型的可选项：三类角色各自能选什么（codex 读目录文件，带一分钟缓存）。
    sendJson(res, 200, { models: await commanderModelOptions(process.env) });
    return;
  }
  if (url.pathname === '/api/commander' || url.pathname.startsWith('/api/commander/')) {
    await routeCommander(req, res, url, state.commander);
    return;
  }
  if (url.pathname === '/api/mcp' || url.pathname.startsWith('/api/mcp/')) {
    await routeMcp(req, res, url, state.mcp);
    return;
  }
  if (url.pathname === '/api/schedules' || url.pathname.startsWith('/api/schedules/')) {
    await routeSchedules(req, res, url, {
      store: state.schedules,
      catalog,
      scheduler: state.scheduler,
      now: options.schedulerNow ?? (() => new Date()),
    });
    return;
  }
  if (url.pathname.startsWith('/api/files/')) {
    await routeFiles(req, res, url, catalog);
    return;
  }
  if (url.pathname === '/api/memory' || url.pathname.startsWith('/api/memory/')) {
    await routeMemory(req, res, url, { memory: state.memory, self: state.self, dreams: state.dreams, dreamer: state.dreamer }, access);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/meta') {
    sendJson(res, 200, {
      name: '小黑',
      modelId: currentModelId(),
      // 设置里勾选的模型：手机上的模型选择器列这些。
      enabledModels: parseEnabledModels(process.env.XIAOHEI_ENABLED_MODELS, currentModelId()),
      configured: isModelConfigured(process.env),
      // 这两项只为了回答一个问题：现在跑的是不是最新构建。dev 下 builtAt 是源码文件的修改时间。
      builtAt: hostBuiltAt(),
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      // 预览仓库外的文件时，路径里的主目录显示成 ~。
      home: homedir(),
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/models') {
    // 用 Host 当前生效的地址和 key 现拉，设置里刚保存的 key 也能马上用上。
    sendJson(res, 200, await fetchModelCatalog());
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/approval-rules') {
    sendJson(res, 200, { rules: state.rules.list() });
    return;
  }
  const ruleMatch = url.pathname.match(/^\/api\/approval-rules\/([A-Za-z0-9_-]+)$/);
  if (ruleMatch && req.method === 'DELETE') {
    if (!(await state.rules.remove(ruleMatch[1]))) throw new HttpError(404, '这条规则已经不在了');
    sendJson(res, 200, { rules: state.rules.list() });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/prefs') {
    sendJson(res, 200, { prefs: await state.prefs.read() });
    return;
  }
  if (req.method === 'PUT' && url.pathname === '/api/prefs') {
    // 只改给出的字段；切了模式，正在跑的任务从下一个工具调用开始按新模式。
    const prefs = await state.prefs.write(await readJson(req));
    state.approvalMode = prefs.approvalMode;
    sendJson(res, 200, { prefs });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/workspaces') {
    sendJson(res, 200, { workspaces: await catalog.listWorkspaces() });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/workspaces') {
    const body = await readJson(req);
    const workspace = await catalog.addWorkspace(stringField(body, 'path'));
    sendJson(res, 201, { workspace });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/context') {
    // 右侧栏：不带 workspaceId 是自由对话。分支和变更每次现读，界面在打开会话、跑完一轮、窗口回到前台时来拉。
    const workspaceId = url.searchParams.get('workspaceId');
    const workspace = workspaceId ? await catalog.getWorkspace(workspaceId) : undefined;
    if (workspaceId && !workspace) throw new HttpError(404, '仓库不存在');
    const cwd = workspace?.path ?? state.scratchDir;
    // 窗口跟着会话的模型走：会话里换过模型时，右栏的分母也要跟着换；还没建会话就按默认模型。
    const sessionId = url.searchParams.get('sessionId');
    const session = sessionId ? await catalog.getSession(sessionId) : undefined;
    const modelId = session?.modelId ?? currentModelId();
    // 列表拉不通时要等到超时，和读 git 状态、读会话记录并着跑。
    const [git, breakdown] = await Promise.all([
      workspace ? readGitStatus(workspace.path) : null,
      session ? sessionBreakdown(state, session) : null,
      windowsReady(modelId),
    ]);
    const view: ScopeContextView = {
      git,
      skills: state.skills.get(cwd) ?? null,
      tools: chatToolNames(Boolean(options.browser), true),
      mcp: await state.mcp.contextItems(cwd),
      contextWindow: contextWindowFor(modelId, { commander: session?.commander === true }),
      breakdown,
    };
    sendJson(res, 200, view);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/context/source') {
    // 「上下文详情」：右栏点开一个分项时来取原文。每次现读会话记录，跑完一轮再点就是最新的。
    const sessionId = url.searchParams.get('sessionId');
    if (!sessionId) throw new HttpError(400, '缺少 sessionId');
    const part = url.searchParams.get('part');
    if (!isContextPart(part)) throw new HttpError(400, 'part 不是上下文分项');
    const source = await sessionContextSource(state, await requiredSession(catalog, sessionId), part);
    if (!source) throw new HttpError(404, '这个会话还没发过请求，没有上下文原文');
    sendJson(res, 200, source);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/skills') {
    // 输入框打「/」时来取。每次现读：刚装的 skill 不用重启就能选，也不用等这个目录先问过一句。
    const workspaceId = url.searchParams.get('workspaceId');
    const workspace = workspaceId ? await catalog.getWorkspace(workspaceId) : undefined;
    if (workspaceId && !workspace) throw new HttpError(404, '仓库不存在');
    const skills = await listSkills(workspace?.path ?? state.scratchDir, state.agentDir);
    sendJson(res, 200, { skills: skills.map(skillView) });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/session-search') {
    // 侧栏搜索：除标题外也搜会话里的提问。每次现读，刚问过的那句不用等索引重建就能搜到。
    const query = (url.searchParams.get('q') ?? '').trim();
    if (query.length > SESSION_SEARCH_QUERY_LIMIT) {
      throw new HttpError(400, `搜索词最多 ${SESSION_SEARCH_QUERY_LIMIT} 个字`);
    }
    sendJson(res, 200, { matches: await state.sessionQuestions.search(query) });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/sessions') {
    const workspaceId = url.searchParams.get('scope') === 'general'
      ? null
      : (url.searchParams.get('workspaceId') ?? undefined);
    const sessions = (await catalog.listSessions(workspaceId)).map((session) => withActiveRun(state, session));
    // 手机只要它首页会显示的那部分（view=phone），加上它此刻打开着的那个会话（include）。
    const forPhone = url.searchParams.get('view') === 'phone';
    sendJson(res, 200, { sessions: forPhone ? phoneSessions(sessions, url.searchParams.get('include') ?? undefined) : sessions });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/sessions') {
    const body = await readJson(req);
    // 新会话建出来时就带上当时输入框里的模型，之后它跟着这个会话走。
    const modelId = body.model === undefined ? undefined : modelRefField(body.model);
    // 指挥官的草稿发出第一条消息：建一个指挥官会话（带队伍），之后走普通会话的发送流程。
    if (body.commander === true) {
      const raw = body.commanderSquad === undefined ? [...DEFAULT_COMMANDER_SQUAD] : body.commanderSquad;
      const squad = normalizeSquad(raw);
      if (!squad) throw new HttpError(400, '队伍配置不对：三类各 0–4 人，全队 1–12 人');
      const models = normalizeCommanderModels(body.commanderModels);
      if (!models) throw new HttpError(400, '派单模型配置不对：按角色填模型名（如 deepseek-v4.1-flash[1M]）');
      const session = await catalog.createCommanderSession(squad, models);
      sendJson(res, 201, { session });
      return;
    }
    const session = await catalog.createSession(nullableStringField(body, 'workspaceId'), modelId);
    sendJson(res, 201, { session });
    return;
  }

  const sessionMatch = url.pathname.match(/^\/api\/sessions\/([A-Za-z0-9_-]+)$/);
  if (sessionMatch && req.method === 'PATCH') {
    const body = await readJson(req);
    // 标题、模型、归档和置顶都能单独改；都不给就是没东西可改。
    if ('title' in body) {
      const title = stringField(body, 'title').replace(/\s+/g, ' ').trim();
      if (!title) throw new HttpError(400, '标题不能为空');
      if (title.length > SESSION_TITLE_LIMIT) throw new HttpError(400, `标题最多 ${SESSION_TITLE_LIMIT} 个字`);
      const session = await catalog.renameSession(sessionMatch[1], title);
      if (!session) throw new HttpError(404, '会话不存在');
      sendJson(res, 200, { session });
      return;
    }
    if ('model' in body) {
      const session = await catalog.setSessionModel(sessionMatch[1], modelRefField(body.model));
      if (!session) throw new HttpError(404, '会话不存在');
      sendJson(res, 200, { session });
      return;
    }
    if ('archived' in body) {
      if (typeof body.archived !== 'boolean') throw new HttpError(400, 'archived 必须是 true 或 false');
      if (body.archived && runForSession(state, sessionMatch[1])) {
        throw new HttpError(409, '会话正在运行，请先停止任务');
      }
      const session = await catalog.setSessionArchived(sessionMatch[1], body.archived);
      if (!session) throw new HttpError(404, '会话不存在');
      sendJson(res, 200, { session });
      return;
    }
    if ('pinned' in body) {
      if (typeof body.pinned !== 'boolean') throw new HttpError(400, 'pinned 必须是 true 或 false');
      // 置顶只是换位置，在跑的会话也能置顶。
      const session = await catalog.setSessionPinned(sessionMatch[1], body.pinned);
      if (!session) throw new HttpError(404, '会话不存在');
      sendJson(res, 200, { session });
      return;
    }
    if ('commanderSquad' in body) {
      // 改指挥官会话的队伍：只影响之后新派的单，正在跑的任务不受影响。
      const squad = normalizeSquad(body.commanderSquad);
      if (!squad) throw new HttpError(400, '队伍配置不对：三类各 0–4 人，全队 1–12 人');
      const target = await catalog.getSession(sessionMatch[1]);
      if (!target) throw new HttpError(404, '会话不存在');
      if (target.commander !== true) throw new HttpError(400, '只有指挥官会话能改队伍');
      const session = await catalog.setCommanderSquad(sessionMatch[1], squad);
      if (!session) throw new HttpError(404, '会话不存在');
      sendJson(res, 200, { session });
      return;
    }
    if ('commanderModels' in body) {
      // 改指挥官会话的派单模型：只影响之后新派的单；传空对象就是全走默认 auto。
      const models = normalizeCommanderModels(body.commanderModels);
      if (!models) throw new HttpError(400, '派单模型配置不对：按角色填模型名（如 deepseek-v4.1-flash[1M]）');
      const target = await catalog.getSession(sessionMatch[1]);
      if (!target) throw new HttpError(404, '会话不存在');
      if (target.commander !== true) throw new HttpError(400, '只有指挥官会话能改派单模型');
      const session = await catalog.setCommanderModels(sessionMatch[1], models);
      if (!session) throw new HttpError(404, '会话不存在');
      sendJson(res, 200, { session });
      return;
    }
    if ('interrupted' in body) {
      // 中断提示只由界面清掉（点「忽略」；点「继续」或接着发问是 markSessionRunning 清），不接受手动标一个。
      if (body.interrupted !== false) throw new HttpError(400, '只能清除中断提示');
      const session = await catalog.clearSessionInterrupted(sessionMatch[1]);
      if (!session) throw new HttpError(404, '会话不存在');
      sendJson(res, 200, { session });
      return;
    }
    if ('finished' in body) {
      // 「做完没看」的标识也只由界面点开会话后清掉，不接受手动标一个。
      if (body.finished !== false) throw new HttpError(400, '只能清除完成提示');
      const session = await catalog.clearSessionFinished(sessionMatch[1]);
      if (!session) throw new HttpError(404, '会话不存在');
      sendJson(res, 200, { session });
      return;
    }
    throw new HttpError(400, '没有要改的内容');
  }
  if (sessionMatch && req.method === 'DELETE') {
    const sessionId = sessionMatch[1];
    if (runForSession(state, sessionId)) throw new HttpError(409, '会话正在运行，请先停止任务');
    const removed = await catalog.removeSession(sessionId);
    if (!removed) throw new HttpError(404, '会话不存在');
    await deleteChatSession(options.dataDir, sessionId);
    state.timelines.forget(sessionId);
    await state.memory.forgetSession(sessionId);
    state.grants.delete(sessionId);
    sendJson(res, 200, { ok: true });
    return;
  }

  // 从一条提问分叉：把这条之前的历史复制成新会话，原提问预填进新会话的输入框。原会话一个字节不动。
  const forkMatch = url.pathname.match(/^\/api\/sessions\/([A-Za-z0-9_-]+)\/fork$/);
  if (forkMatch && req.method === 'POST') {
    const source = await requiredSession(catalog, forkMatch[1]);
    const body = await readJson(req);
    const entryId = body.entryId === undefined || body.entryId === null ? undefined : stringField(body, 'entryId');
    if (entryId === '') throw new HttpError(400, 'entryId 不能为空');
    if (body.side !== undefined && body.side !== 'before' && body.side !== 'after') {
      throw new HttpError(400, 'side 只能是 before 或 after');
    }
    const before = body.side === 'before';
    const manager = await openChatSession(options.dataDir, source.id, await sessionCwd(state, source));
    const leaf = manager.getLeafId();
    let forkAt: string;
    try {
      forkAt = forkEntryId(manager.getBranch(), leaf, entryId, before);
    } catch (error) {
      if (error instanceof ForkSessionError) throw new HttpError(400, error.message);
      throw error;
    }
    // 分叉点就在正在跑的这一轮上：这一轮还没落完，复制出来是半截。历史里的点随便分。
    if (runForSession(state, source.id) && forkAt === leaf) {
      throw new HttpError(409, '这一轮还在跑，等它结束再分叉');
    }
    const id = `session-${randomUUID().replaceAll('-', '')}`;
    try {
      await forkChatSession(options.dataDir, source.id, id, forkAt);
    } catch (error) {
      if (error instanceof ForkSessionError) throw new HttpError(400, error.message);
      throw error;
    }
    let session: SessionView;
    try {
      session = await catalog.forkSession(id, source, {
        sessionId: source.id,
        entryId: entryId ?? forkAt,
        title: source.title,
        at: new Date().toISOString(),
      });
    } catch (error) {
      // 目录没写成，文件也别留着：不然磁盘上有个谁也不认识的会话。
      await deleteChatSession(options.dataDir, id).catch(() => undefined);
      throw error;
    }
    sendJson(res, 201, { session });
    return;
  }

  const messagesMatch = url.pathname.match(/^\/api\/sessions\/([A-Za-z0-9_-]+)\/messages$/);
  if (messagesMatch && req.method === 'GET') {
    const session = await requiredSession(catalog, messagesMatch[1]);
    const timeline = await state.timelines.read(session.id, await sessionCwd(state, session));
    const memories = await state.memory.timeline(session.id);
    // 从这条会话分出去的其他会话：标回分叉点那条提问上，原会话里能看到「已分叉 N 次」。
    const forks = new Map<string, { sessionId: string; title: string }[]>();
    for (const other of await catalog.listSessions()) {
      const from = other.forkedFrom;
      if (!from || from.sessionId !== session.id) continue;
      const list = forks.get(from.entryId);
      if (list) list.push({ sessionId: other.id, title: other.title });
      else forks.set(from.entryId, [{ sessionId: other.id, title: other.title }]);
    }
    let items = mergeMemoryItems(withForks(timeline, forks), memories);
    // 上一轮没跑完就退出了：末尾说一句，不然打开会话只看到半截，不知道发生了什么。
    if (session.interruptedAt) items = [...items, interruptedNotice(session.interruptedAt, session.interruptedReason)];
    // 不带参数就是整段对话，和以前一样（桌面界面用）。手机带 turns 只取最近几轮、带 images=ref 不发图片内容。
    // updatedAt 跟着返回：界面拿它判断切回缓存着的时间线时，会话在别处有没有更新过。
    let body: { items: TimelineItem[]; hasMore?: boolean; olderTurns?: number; updatedAt: string } = {
      items,
      updatedAt: session.updatedAt,
    };
    const turnsParam = url.searchParams.get('turns');
    if (turnsParam !== null) {
      const turns = Number(turnsParam);
      if (!Number.isInteger(turns) || turns < 1 || turns > MAX_TURNS) throw new HttpError(400, `turns 要是 1 到 ${MAX_TURNS} 的整数`);
      const window = recentTurns(items, turns, url.searchParams.get('before') ?? undefined);
      if (!window) throw new HttpError(404, '找不到这条消息，会话可能已经变了，刷新一下');
      body = { ...window, updatedAt: session.updatedAt };
    }
    if (url.searchParams.get('images') === 'ref') body = { ...body, items: withImageRefs(body.items) };
    sendJson(res, 200, body);
    return;
  }

  // 对话里的一张图：size=thumb 是缩略图（缩不了就发原图），size=full 是原图。同一张图永远不变，让浏览器长期缓存。
  const imageMatch = url.pathname.match(/^\/api\/sessions\/([A-Za-z0-9_-]+)\/images\/([A-Za-z0-9_-]+)\/(\d{1,3})$/);
  if (imageMatch && req.method === 'GET') {
    const size = url.searchParams.get('size') ?? 'full';
    if (size !== 'thumb' && size !== 'full') throw new HttpError(400, 'size 只能是 thumb 或 full');
    const session = await requiredSession(catalog, imageMatch[1]);
    const items = await state.timelines.read(session.id, await sessionCwd(state, session));
    const item = items.find((candidate) => candidate.id === imageMatch[2]);
    const image = item?.kind === 'user' ? item.images?.[Number(imageMatch[3])] : undefined;
    if (!image) throw new HttpError(404, '找不到这张图');
    // 会话里的类型字段不能信：只给上传时认的这几种出图，svg 之类同源直接打开会执行脚本。
    if (!IMAGE_TYPES.includes(image.mimeType)) throw new HttpError(415, '这种图片类型不提供');
    const original = Buffer.from(image.data, 'base64');
    const thumbnail =
      size === 'thumb' && options.thumbnail && original.length > THUMBNAIL_SKIP_BYTES ? await options.thumbnail(original) : null;
    send(res, 200, thumbnail?.data ?? original, thumbnail?.mimeType ?? image.mimeType, {
      'cache-control': 'private, max-age=31536000, immutable',
    });
    return;
  }

  const undoMatch = url.pathname.match(/^\/api\/sessions\/([A-Za-z0-9_-]+)\/memory\/([A-Za-z0-9_-]+)\/undo$/);
  if (undoMatch && req.method === 'POST') {
    const result = await state.memory.undo(undoMatch[1], undoMatch[2]);
    if (result === 'missing') throw new HttpError(404, '这次记忆改动已经撤销过，或者找不到了');
    if (result === 'conflict') throw new HttpError(409, '这条记忆之后又被改过，撤销会覆盖新内容，没有撤');
    sendJson(res, 200, { ok: true });
    return;
  }

  const chatMatch = url.pathname.match(/^\/api\/sessions\/([A-Za-z0-9_-]+)\/chat$/);
  if (chatMatch && req.method === 'POST') {
    await streamChat(req, res, chatMatch[1], state);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/quick') {
    await streamQuick(req, res, state.runs);
    return;
  }

  const cancelMatch = url.pathname.match(/^\/api\/runs\/([A-Za-z0-9_-]+)\/cancel$/);
  if (cancelMatch && req.method === 'POST') {
    const run = state.runs.get(cancelMatch[1]);
    if (!run) throw new HttpError(404, '任务已经结束');
    run.abort.abort();
    sendJson(res, 202, { ok: true });
    return;
  }

  // 接回一个运行的事件流：界面断线重连、刷新或重开窗口后接管还在跑的任务。
  const eventsMatch = url.pathname.match(/^\/api\/runs\/([A-Za-z0-9_-]+)\/events$/);
  if (eventsMatch && req.method === 'GET') {
    const stream = state.streams.get(eventsMatch[1]);
    if (!stream) throw new HttpError(404, '任务已经结束');
    pipeStream(res, stream, resumeCursor(url, req));
    return;
  }

  const memoryMatch = url.pathname.match(/^\/api\/runs\/([A-Za-z0-9_-]+)\/memory$/);
  if (memoryMatch && req.method === 'GET') {
    // 等后台整理完再回：最多等抽取的超时加写盘，界面不用轮询。没有这次运行的整理就马上回空。
    const job = state.memoryJobs.get(memoryMatch[1]);
    state.memoryJobs.delete(memoryMatch[1]);
    sendJson(res, 200, { memory: (await job) ?? null });
    return;
  }

  const steerMatch = url.pathname.match(/^\/api\/runs\/([A-Za-z0-9_-]+)\/steer$/);
  if (steerMatch && req.method === 'POST') {
    // 补充说明也能带图，请求体上限和提问一样。
    const body = await readJson(req, CHAT_BODY_LIMIT);
    const message = stringField(body, 'message').trim();
    const images = imageField(body);
    if (!message && images.length === 0) throw new HttpError(400, '先写下要补充的内容');
    if (message.length > 12_000) throw new HttpError(400, '内容超过 12000 字');
    // 读完请求体再看运行状态：带图时读请求体要一会儿，这期间这一轮可能已经收尾。
    // 收尾了就回 ended，界面把这条改成排队，等这一轮结束当新的一问发。
    const run = state.runs.get(steerMatch[1]);
    if (!run || run.ended) {
      sendJson(res, 200, { status: 'ended' });
      return;
    }
    if (!run.session) throw new HttpError(409, '小黑还在准备，稍等一下再补充');
    const live = run.session;
    let disposition: string;
    try {
      disposition = await live.steer(toSkillCommand(message, skillNames(live)), images.length > 0 ? images : undefined);
    } catch (error) {
      // 收尾后会话已经 dispose，输入钩子可能报错，这时也算没赶上。
      if (!run.ended) throw error;
      disposition = 'ended';
    }
    // steer 要等一下输入钩子。等的时候收尾了，队列里还有东西，就是这条在收尾清队列之后才进去，没人会处理。
    // 队列是空的说明它赶在清队列之前，已经算进 run.unsent 里，这里不重复报。
    if (run.ended && (disposition === 'ended' || live.pendingMessageCount > 0)) {
      live.clearQueue();
      sendJson(res, 200, { status: 'ended' });
      return;
    }
    sendJson(res, 202, { status: disposition });
    return;
  }

  const approvalMatch = url.pathname.match(/^\/api\/runs\/([A-Za-z0-9_-]+)\/approvals\/([A-Za-z0-9_-]+)$/);
  if (approvalMatch && req.method === 'POST') {
    const pending = state.approvals.get(approvalMatch[2]);
    if (!pending || pending.runId !== approvalMatch[1]) throw new HttpError(404, '这个确认已经失效');
    const body = await readJson(req);
    const decision = decisionField(body);
    if (access.kind === 'remote') await checkRemoteDecision(state, pending, decision, body);
    // 「以后都允许」：先把规则存下来再放行。存不下就报错，确认还挂着，用户可以改规则，或者只点「允许」。
    if (decision === 'allow-always') await saveApprovalRule(state, pending, body);
    pending.resolve(decision);
    sendJson(res, 200, { ok: true });
    return;
  }

  throw new HttpError(404, '找不到这个地址');
}

/** 一问要跑在哪：会话和它绑定的仓库（自由对话没有）。提问和定时运行共用。 */
type TurnTarget = { session: SessionView; workspace: WorkspaceView | undefined };

/** 会话不存在、绑定的仓库没了、已经有任务在跑，都是 HttpError。 */
async function resolveTurnTarget(state: ServerState, sessionId: string): Promise<TurnTarget> {
  const { catalog } = state;
  const session = await requiredSession(catalog, sessionId);
  const workspace = session.workspaceId ? await catalog.getWorkspace(session.workspaceId) : undefined;
  if (session.workspaceId && !workspace) throw new HttpError(409, '会话绑定的仓库不存在');
  if (runForSession(state, sessionId)) throw new HttpError(409, '这个会话已有任务正在运行');
  return { session, workspace };
}

async function streamChat(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  state: ServerState,
): Promise<void> {
  const target = await resolveTurnTarget(state, sessionId);
  const body = await readJson(req, CHAT_BODY_LIMIT);
  // 在定时会话里发话（含「继续」）就是接管：转成普通会话，进侧栏、出收件箱。压缩不算用户说话。
  const takingOver = body.compact !== true && target.session.schedule && !target.session.schedule.takenOver;
  // 右栏「压缩」：不带问题，只把之前的对话整理成摘要。走同一条运行流程，占名额、能停、和提问互斥。
  const compact = body.compact === true;
  const question = compact ? '' : stringField(body, 'message').trim();
  const images = compact ? [] : imageField(body);
  // 只发了图没写字也可以：让模型看图回答就够。
  if (!compact && !question && images.length === 0) throw new HttpError(400, '先写下你的问题');
  if (question.length > 12_000) throw new HttpError(400, '问题超过 12000 字');

  // 运行和连接分开：事件都进流，提问这条连接只是第一个收的人。
  // 它断了（刷新、锁屏、换网络）运行照跑，界面凭序号从 /api/runs/:id/events 接回。
  if (takingOver) await state.catalog.takeOverScheduledSession(sessionId).catch(() => undefined);
  await runTurn(state, target, {
    question,
    images,
    compact,
    attach: (stream) => pipeStream(res, stream, 0),
  });
}

/** 定时运行要的几样东西：目录、以及在已建好的会话上无人值守地跑一轮。 */
function scheduledRunHost(state: ServerState) {
  return {
    catalog: state.catalog,
    runUnattended: async (args: {
      session: SessionView;
      workspace: WorkspaceView | undefined;
      question: string;
      policy: UnattendedPolicy;
      signal: AbortSignal;
    }) =>
      runTurn(
        state,
        { session: args.session, workspace: args.workspace },
        { question: args.question, images: [], compact: false, unattended: args.policy, signal: args.signal },
      ),
  };
}

/**
 * 派单工具（派单、查任务、停任务）：每个会话都带。仓库列表在开跑时现取，模型能看到刚加的仓库。
 * 指挥官会话用角色说明；普通会话用 @ 派单说明，不写 workspace 时默认派到当前会话的仓库。
 * 指挥官会话还带队伍（squad）：派单可以指定队伍里的成员，不指定就自动派给该类最空闲的成员。
 * batchId 是这一轮的运行 id：同一轮里派出的任务共用它，结果按批合并回传。
 */
async function buildCommanderToolkit(
  state: ServerState,
  options: {
    sessionId: string;
    isCommander: boolean;
    defaultWorkspaceId: string | null;
    currentWorkspace?: string;
    squad?: string[];
    batchId: string;
  },
): Promise<CommanderToolkit> {
  const workspaces = await state.catalog.listWorkspaces();
  return {
    workspaces: workspaces.map((workspace) => ({ id: workspace.id, name: workspace.name, path: workspace.path })),
    sessionId: options.sessionId,
    isCommander: options.isCommander,
    ...(options.currentWorkspace ? { currentWorkspace: options.currentWorkspace } : {}),
    ...(options.squad ? { squad: options.squad } : {}),
    dispatch: async (input) => {
      let workspaceId: string | null = null;
      const wanted = input.workspace?.trim();
      if (wanted) {
        const all = await state.catalog.listWorkspaces();
        const found =
          all.find((workspace) => workspace.id === wanted || workspace.name === wanted || workspace.path === wanted) ??
          all.find((workspace) => workspace.name.toLowerCase() === wanted.toLowerCase() || workspace.path.endsWith(`/${wanted}`));
        if (!found) throw new Error(`没有找到仓库「${wanted}」，可用：${all.map((workspace) => workspace.name).join('、') || '无'}`);
        workspaceId = found.id;
      } else if (!options.isCommander && options.defaultWorkspaceId) {
        // 普通会话里 @ 某个 worker：没写仓库就派到当前会话的仓库。
        workspaceId = options.defaultWorkspaceId;
      }
      return state.commander.create({
        goal: input.goal,
        agent: input.agent,
        ...(input.memberId ? { memberId: input.memberId } : {}),
        workspaceId,
        // 派出的任务跑完后把结果回传到当前会话（指挥官会话或普通会话）。
        originSessionId: options.sessionId,
        batchId: options.batchId,
        ...(input.title ? { title: input.title } : {}),
        ...(input.permission ? { permission: input.permission } : {}),
        ...(input.worktree ? { worktree: true } : {}),
      });
    },
    followup: async (input) =>
      state.commander.followup({
        taskId: input.taskId,
        message: input.message,
        // 续聊出来的新任务跑完后同样把结果发回当前会话。
        originSessionId: options.sessionId,
        batchId: options.batchId,
        ...(input.title ? { title: input.title } : {}),
      }),
    list: async () => {
      // 只列当前会话自己派出去的任务：多个指挥官子对话互不串。
      const all = await state.commander.list();
      return all.filter((task) => task.originSessionId === options.sessionId);
    },
    stop: async (taskId) => state.commander.stop(taskId),
  };
}

/** 指挥官派给小黑的单：会话已经建好，这里把它当一轮普通提问跑完，事件转给指挥官。 */
async function runCommanderXiaohei(
  state: ServerState,
  args: {
    sessionId: string;
    workspace: WorkspaceView | undefined;
    goal: string;
    permission: 'readonly' | 'auto' | 'full';
    onEvent: (event: HostEvent) => void;
  },
): Promise<CommanderRunOutcome> {
  const session = await state.catalog.getSession(args.sessionId);
  if (!session) return { status: 'failed', error: '会话不存在' };
  // 只读档用只读工具集 + 手动模式；自动档走全局的审查；全自动档不拦。
  // 派单任务没有任务卡可以点确认，要问的操作由 runTurn 的 autoApprove 直接放行。
  const mode: ApprovalMode = args.permission === 'full' ? 'full' : args.permission === 'readonly' ? 'manual' : 'auto';
  const outcome = await runTurn(
    state,
    { session, workspace: args.workspace },
    {
      question: args.goal,
      images: [],
      compact: false,
      approvalMode: mode,
      autoApprove: true,
      ...(args.permission === 'readonly' ? { readOnly: true } : {}),
      attach: (stream) => {
        stream.subscribe(0, {
          event: (entry) => args.onEvent(entry.event),
          end: () => undefined,
        });
      },
    },
  );
  return {
    status: outcome.status,
    ...(outcome.reply !== undefined ? { reply: outcome.reply } : {}),
    ...(outcome.error !== undefined ? { error: outcome.error } : {}),
  };
}

/** 同一个会话的任务通知（整批结果 / need_user 提醒）按顺序送：连着来两个时不会抢着起两轮。 */
const taskReportChains = new Map<string, Promise<void>>();

function enqueueOriginNotice(origin: string, label: string, run: () => Promise<void>): void {
  const previous = taskReportChains.get(origin) ?? Promise.resolve();
  const next = previous
    .then(run)
    .catch((error: unknown) => console.warn(`[commander] ${label}没发回会话 ${origin}：${errorText(error)}`))
    .finally(() => {
      if (taskReportChains.get(origin) === next) taskReportChains.delete(origin);
    });
  taskReportChains.set(origin, next);
}

/** 一批任务跑完了：把结果合成一条发回发起派单的会话，让小黑把结果转告用户。 */
function deliverTaskResults(state: ServerState, tasks: CommanderTaskView[]): void {
  const origin = tasks[0]?.originSessionId;
  if (!origin) return;
  enqueueOriginNotice(origin, '任务结果', () => reportSessionNotice(state, origin, taskReportText(tasks)));
}

/** 任务出现 need_user 里程碑（卡住 / 等用户拍板）：立刻告诉发起派单的会话，不等整批结束。 */
function deliverTaskMilestone(state: ServerState, task: CommanderTaskView, event: CommanderTaskEvent): void {
  const origin = task.originSessionId;
  if (!origin) return;
  enqueueOriginNotice(origin, '里程碑提醒', () => reportSessionNotice(state, origin, needUserNoticeText(task, event)));
}

/** 回传文案里的 worker 名：派到多成员队伍里的 2 号以后带序号（小黑 2），1 号或没设成员就用原名。 */
function taskWorkerName(task: CommanderTaskView): string {
  const base = COMMANDER_AGENTS.find((agent) => agent.id === task.agent)?.name ?? task.agent;
  if (!task.memberId) return base;
  const index = Number(task.memberId.split('-')[1]);
  return Number.isFinite(index) && index > 1 ? `${base} ${index}` : base;
}

/** 交付单（RECEIPT.json）里的结构字段；worker 没写时用 git 改动兜底。 */
function taskReceiptDetailLines(task: CommanderTaskView, limits: { files: number; text: number }): string[] {
  const receipt = task.receipt;
  const lines: string[] = [];
  const files = receipt && receipt.changedFiles.length > 0
    ? receipt.changedFiles
    : (task.changes ?? []).map((change) => `${change.file} +${change.added} -${change.removed}`);
  if (files.length > 0) lines.push(`改动文件：${clip(files.join('、'), limits.files)}`);
  if (receipt?.assumptions.length) lines.push(`假设：${clip(receipt.assumptions.join('；'), limits.text)}`);
  if (receipt?.blocked.length) lines.push(`阻塞：${clip(receipt.blocked.join('；'), limits.text)}`);
  if (receipt?.artifacts.length) lines.push(`产物：${clip(receipt.artifacts.join('、'), limits.text)}`);
  if (task.worktree) {
    const branch = task.worktreeBranch ? `分支 ${task.worktreeBranch}` : '独立工作目录';
    const merge = task.merge;
    const state =
      merge?.status === 'merged'
        ? merge.summary || '已合回'
        : merge?.status === 'conflict'
          ? `冲突（${(merge.conflicts ?? []).join('、') || '见任务卡'}），交回指挥官处理`
          : merge?.conflicts?.length
            ? `待合回（冲突文件：${merge.conflicts.join('、')}）`
            : '待合回';
    lines.push(`worktree：${branch}，${clip(state, limits.text)}`);
  }
  return lines;
}

/** 没有交付单时用结果兜底的摘录长度：只给一小段，不把整段结果永久塞进指挥官上下文。 */
const RESULT_EXCERPT_CHARS = 600;

export function taskReportText(tasks: CommanderTaskView[]): string {
  const workerOf = (task: CommanderTaskView) => taskWorkerName(task);
  if (tasks.length === 1) {
    const task = tasks[0]!;
    const worker = workerOf(task);
    const lines: string[] = [];
    if (task.status === 'done') {
      lines.push(`[任务完成] 你派给 ${worker} 的任务「${task.title}」（${task.id}）已经完成。`);
      if (task.receipt?.summary) lines.push(`摘要：${task.receipt.summary}`);
      lines.push(...taskReceiptDetailLines(task, { files: 600, text: 500 }));
      // 只回传交付单摘要；worker 没写交付单时才用结果兜底，也只截一小段而不是整段贴进去。
      if (!task.receipt?.summary) {
        lines.push(`结果：\n${clip(task.result?.trim() ?? '', RESULT_EXCERPT_CHARS) || '（没有文字结果）'}`);
      }
    } else {
      lines.push(`[任务失败] 你派给 ${worker} 的任务「${task.title}」（${task.id}）失败了。`);
      lines.push(`原因：${task.error?.trim() || '未知原因'}`);
      if (task.receipt?.summary) lines.push(`摘要：${task.receipt.summary}`);
      lines.push(...taskReceiptDetailLines(task, { files: 600, text: 500 }));
    }
    lines.push('这是系统自动发出的任务结果通知，不是用户的新指令：用一两句话把结果转告用户就行，不要据此派新任务。');
    return lines.join('\n');
  }
  // 并行派出的多个任务：合成一条通知，让小黑一次汇总，而不是每条结果都起一轮。
  const lines: string[] = [`[并行任务] 你这一轮派出的 ${tasks.length} 个任务都结束了：`];
  for (const task of tasks) {
    const head = `${workerOf(task)}「${task.title}」（${task.id}）`;
    if (task.status === 'done') {
      const summary = task.receipt?.summary || clip(task.result?.trim() ?? '', RESULT_EXCERPT_CHARS) || '（没有文字结果）';
      lines.push(`- ${head}完成：${summary}`);
    } else if (task.status === 'failed') {
      lines.push(`- ${head}失败：${clip(task.error?.trim() || '未知原因', 600)}`);
    } else {
      lines.push(`- ${head}已停止`);
      continue;
    }
    const details = taskReceiptDetailLines(task, { files: 300, text: 300 });
    if (details.length > 0) lines.push(`  ${details.join(' | ')}`);
  }
  lines.push('这是系统自动发出的任务结果通知，不是用户的新指令：用一两句话把结果汇总转告用户就行，不要据此派新任务。');
  return lines.join('\n');
}

/** need_user 里程碑的会话提醒：卡在哪、需要用户做什么。 */
export function needUserNoticeText(task: CommanderTaskView, event: CommanderTaskEvent): string {
  const worker = taskWorkerName(task);
  const lines: string[] = [
    `[任务需要你] 你派给 ${worker} 的任务「${task.title}」（${task.id}）卡住了，需要用户拍板：${event.text}`,
  ];
  if (task.approval) {
    const detail = task.approval.detail.trim();
    lines.push(`等你确认：${task.approval.title}${detail ? `（${clip(detail, 300)}）` : ''}`);
    if (task.approval.risk) lines.push(`风险：${clip(task.approval.risk, 300)}`);
    lines.push('用户可以在右栏任务卡上直接允许或拒绝。');
  }
  if (task.merge?.status === 'conflict' && task.merge.conflicts?.length) {
    lines.push(`冲突文件：${clip(task.merge.conflicts.join('、'), 300)}（主仓库保持干净，等用户处理）`);
  }
  if (task.receipt?.blocked.length) lines.push(`阻塞：${clip(task.receipt.blocked.join('；'), 300)}`);
  lines.push('这是系统自动发出的任务里程碑提醒，不是用户的新指令：用一两句话告诉用户卡在哪、需要他做什么，不要据此派新任务。');
  return lines.join('\n');
}

/** 把一条系统通知送进会话：正在跑就 steer 插一句话进去，没在跑就续一轮。 */
async function reportSessionNotice(state: ServerState, origin: string, text: string): Promise<void> {
  const session = await state.catalog.getSession(origin);
  if (!session) return;
  const workspace = session.workspaceId ? await state.catalog.getWorkspace(session.workspaceId) : undefined;
  if (session.workspaceId && !workspace) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    const active = runForSession(state, origin);
    if (active) {
      const live = active.session;
      if (live && !active.ended) {
        try {
          await live.steer(text);
          return;
        } catch {
          // 刚好在收尾的一瞬间可能插不进去，稍后再试。
        }
      }
      await sleep(800);
      continue;
    }
    try {
      await runTurn(state, { session, workspace }, { question: text, images: [], compact: false });
      return;
    } catch (error) {
      // 同时进来的另一个通知刚起了这一轮：稍后再看，改成插话。
      if (error instanceof HttpError && error.status === 409) {
        await sleep(300);
        continue;
      }
      throw error;
    }
  }
  console.warn(`[commander] 通知没发回会话 ${origin}：试了几次都没送进去`);
}

type TurnInput = {
  question: string;
  images: ImageContent[];
  /** 右栏「压缩」：不带问题，只整理上下文。 */
  compact: boolean;
  /** 在第一个事件之前调：把一个界面连接接到事件流上。定时运行没有界面，不传。 */
  attach?: (stream: RunStream) => void;
  /**
   * 没人在看的运行（定时任务）：需要确认的操作一律直接拒绝，确认模式按任务自己的权限档，不看全局设置，
   * 不带浏览器卡片，也不做后台记忆整理。不传就是普通的一问。
   */
  unattended?: UnattendedPolicy;
  /** 外部要中止这一轮（定时运行超时、应用退出）：和用户点「停止」一样处理。 */
  signal?: AbortSignal;
  /** 指挥官任务带的权限档：覆盖全局确认模式（任务之间各按各的档）。 */
  approvalMode?: ApprovalMode;
  /** 指挥官派单的小黑任务：没有任务卡可以点确认，需要确认的操作直接放行，不卡在等人。 */
  autoApprove?: boolean;
  /** 只读任务：不给写文件和跑命令的工具。 */
  readOnly?: boolean;
};

/** 一轮是怎么收尾的。提问那边只关心流；定时运行靠它记结果、判断「无发现」。 */
type RunOutcome = {
  runId: string;
  status: 'completed' | 'failed' | 'cancelled';
  /** failed 时给人看的原因。 */
  error?: string;
  /** failed 但已落成可继续的中断（防打转、轮数上限）。 */
  resumable?: boolean;
  /** completed 时最后一条助手回复的正文。 */
  reply?: string;
};

/**
 * 跑一轮：占名额、标记运行、起事件流、跑模型、收尾。不依赖 HTTP 连接，提问和定时运行都从这里进。
 * 模型出错、被停、被防打转截住都是正常收尾，从返回值看结果；只有开跑之前就不行（会话已有任务在跑）才抛 HttpError。
 */
async function runTurn(state: ServerState, target: TurnTarget, input: TurnInput): Promise<RunOutcome> {
  const { catalog, options } = state;
  const { session, workspace } = target;
  const { question, images, compact } = input;
  const sessionId = session.id;
  // 解析请求体、等过几个 await 之后再看一次：这期间别的提问可能已经占了这个会话。
  // 这里到下面 state.runs.set 之间没有 await，所以同一个会话不会同时进来两个。
  if (runForSession(state, sessionId)) throw new HttpError(409, '这个会话已有任务正在运行');

  const runId = `run-${randomUUID().replaceAll('-', '')}`;
  const abort = new AbortController();
  // 外部的中止信号接过来；已经中止过的立刻生效。
  if (input.signal?.aborted) abort.abort();
  else input.signal?.addEventListener('abort', () => abort.abort(), { once: true });
  const run: ActiveRun = { sessionId, abort, startedAt: new Date().toISOString() };
  state.runs.set(runId, run);
  // 落盘记下「这个会话在跑」：应用被关掉、Host 崩了都来不及清，下次启动就靠这个残留认出这一轮没跑完。
  // 写不上只是少一次提示，不该把这次提问挡回去。
  await catalog.markSessionRunning(sessionId).catch((error: unknown) => {
    console.warn(`[sessions] 运行标记没写进 catalog：${errorText(error)}`);
  });
  const board = options.board;
  board?.runStarted(sessionId);
  const stream = new RunStream();
  state.streams.set(runId, stream);
  // 界面连接要赶在第一个事件之前接上，它收到的才都是新事件、不带 backlog 标记。
  input.attach?.(stream);
  const emit = (event: HostEvent) => stream.emit(event);
  emit({ type: 'run.started', runId, sessionId });
  // 界面收到 run.started 会把状态换成「正在理解任务」，压缩不是任务，马上改回来；加载完资源 pi 会发 compaction_start。
  if (compact) emit({ type: 'run.status', text: '正在准备整理上下文' });

  // 第一句话之后让 flash 起个名：截断的原句常常看不出这一问在做什么。
  // 和对话并行跑，不阻塞回答；失败了就保留截断标题，用户已经手动改过名时也不碰。
  const titleJob =
    question.trim() && session.title === '新会话' && (session.titleSource ?? 'auto') === 'auto'
      ? generateSessionTitle(question)
          .then(async (title) => {
            if (!title) return;
            const updated = await catalog.setGeneratedTitle(sessionId, title);
            if (updated) emit({ type: 'session.title', sessionId, title: updated.title });
          })
          .catch(() => undefined)
      : undefined;

  // 无人值守的运行不继承也不留下「本会话不再询问」：这些是用户在场时点的，不能悄悄带到没人看的时候。
  const grants = input.unattended ? new Set<string>() : (state.grants.get(sessionId) ?? new Set<string>());
  if (!input.unattended) state.grants.set(sessionId, grants);
  const approve = (request: ApprovalRequest): Promise<ApprovalDecision> => {
    if (input.unattended) return input.unattended.deny(request);
    // 指挥官派单的小黑任务在后台跑，界面上没有地方点确认：直接放行，不让它挂在那里。
    if (input.autoApprove) return Promise.resolve('allow');
    return requestApproval(
      state,
      runId,
      abort.signal,
      request,
      emit,
      (title) => board?.runWaiting(sessionId, title),
      () => board?.runResumed(sessionId),
    );
  };

  // 标题只在第一句话时改；touchSession 是异步的，串起来保证顺序。
  let touches = Promise.resolve();
  const touch = (title?: string) => {
    touches = touches.then(() => catalog.touchSession(sessionId, title).then(() => undefined)).catch(() => undefined);
  };

  // 默认按失败算：万一哪条路径漏了赋值，宁可记成失败，也不要把没跑完的当成功。
  let outcome: RunOutcome = { runId, status: 'failed', error: '运行没有给出结论' };
  try {
    const cwd = workspace?.path ?? state.scratchDir;
    const projectRoot = workspace?.path ?? null;
    const sessionManager = await openChatSession(options.dataDir, sessionId, cwd);
    // 压缩不走工具也不看记忆。日记、近况和性格心情随会话冻结，长期记忆由 Agent 每轮实时读取。
    // 自由对话还要拼各仓库的近况，用得着会话列表。
    const memory = compact
      ? undefined
      : {
          store: state.memory,
          context: await frozenMemoryContext(
            sessionManager,
            state.memory,
            projectRoot,
            projectRoot ? undefined : () => recentSessions(catalog),
            async () => formatSelfBlock(await state.self.effectivePersona(), await state.self.currentMood()),
          ),
        };
    const previousReply = lastAssistantReply(sessionManager.getBranch());
    // 每个会话都带派单工具：指挥官会话用角色说明（带当前队伍），普通会话用 @ 派单说明（默认派到当前会话的仓库）。
    const commander = await buildCommanderToolkit(state, {
      sessionId,
      isCommander: session.commander === true,
      defaultWorkspaceId: session.workspaceId ?? null,
      ...(workspace ? { currentWorkspace: workspace.name } : {}),
      ...(session.commander === true ? { squad: squadOf(session.commanderSquad) } : {}),
      batchId: runId,
    });
    const taskMode = input.approvalMode;
    // 界面事件转发要跨事件记自动续写的状态：这次运行里同一个 context 一直沿用。
    const forward: ForwardContext = { touch, board, sessionId, sessionManager, continued: new Map() };
    // 提示里说的模型名用这一问实际用的那个：会话自己的模型，或者 Host 的默认模型。
    const modelName = shortModelName(session.modelId ?? currentModelId());
    // 后台整理记忆只看用户这一问发的消息（含插话），不看工具输出。
    const userMessages: string[] = [];
    const last = await runChat(question, {
      sessionManager,
      projectRoot,
      scratchDir: state.scratchDir,
      agentDir: state.agentDir,
      sessionId,
      ...(input.unattended ? {} : { browser: options.browser }),
      ...(memory ? { memory } : {}),
      ...(commander ? { commander } : {}),
      ...(input.readOnly ? { readOnly: true } : {}),
      // 用这个会话自己的模型；老会话没记过就用 Host 的默认模型。
      ...(session.modelId ? { model: session.modelId } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(compact ? { compact } : {}),
      signal: abort.signal,
      approve,
      grants,
      // 手机发起的运行和电脑上发起的用同一个确认模式（用户在电脑上选了全自动，就是信任小黑直接做）。
      // 底线不松：密钥证书、.git 等照样问，手机批这类确认仍要确认码（见 checkRemoteDecision）。
      mode: input.unattended ? () => input.unattended!.mode : taskMode ? () => taskMode : () => state.approvalMode,
      rules: () => state.rules.patterns(),
      onReview: () => emit({ type: 'run.status', text: '正在检查这条命令' }),
      onSession: (live) => {
        run.session = live;
        if (!live) run.ended = true;
      },
      // 在最终结果之前发：界面先把没送到的插话挪进排队，这一轮做完时跟排队的一起发。
      onUnsent: (count) => emit({ type: 'run.unsent', runId, count }),
      onSkills: (skills) => {
        state.skills.set(cwd, skills.map(skillView));
      },
      onMcpTools: (counts) => state.mcp.recordTools(cwd, counts),
      onEvent: (event) => {
        if (event.type === 'message_end' && event.message.role === 'user') {
          // skill 调用只给 `/名字 参数`：SKILL.md 正文不是用户说的话，当成偏好记下来就乱了。
          const text = withoutSkillBody(userText(event.message)).trim();
          if (text) userMessages.push(text);
        }
        forwardEvent(event, emit, forward);
      },
    });
    // 正常答完才整理：停掉、出错、截断的不算。在 run.completed 之前登记，界面收到就能来取。
    if (
      memory &&
      !input.unattended &&
      last &&
      !abort.signal.aborted &&
      !['error', 'length', 'aborted'].includes(last.stopReason) &&
      userMessages.length > 0
    ) {
      startMemoryJob(state, runId, {
        sessionId,
        projectRoot,
        startedAt: run.startedAt,
        previousReply,
        userMessages,
        reply: assistantText(last),
      });
    }

    await touches;
    await catalog.touchSession(sessionId);
    // 起名和对话并行：跑完等它一下，前端这次运行结束重新拉列表时标题已落盘。
    // 用户停下来了就不等，停止要立刻生效；超时的标题会在后台继续写，下次刷新能看到。
    if (titleJob && !abort.signal.aborted) await Promise.race([titleJob, sleep(TITLE_WAIT_MS)]);
    if (abort.signal.aborted) {
      board?.runFinished(sessionId, 'cancelled');
      emit({ type: 'run.cancelled', runId });
      outcome = { runId, status: 'cancelled' };
    } else if (last && last.stopReason === 'length') {
      // 自动续写了几次还是撞上上限：不当失败，落成可继续的中断（和防打转、轮数上限一样）。
      // 对话末尾给带「继续 / 忽略」的提示条，重开会话也还在。
      const stoppedAt = new Date().toISOString();
      const reason = '回复达到长度上限，被截断了。要接着写就说「继续」。';
      await catalog.markSessionInterrupted(sessionId, stoppedAt, reason).catch(() => undefined);
      emit({ type: 'notice', item: interruptedNotice(stoppedAt, reason) });
      board?.runFinished(sessionId, 'failed', reason);
      emit({ type: 'run.failed', runId, error: reason, resumable: true });
      outcome = { runId, status: 'failed', error: reason, resumable: true };
    } else if (last && last.stopReason === 'error') {
      const reason = assistantError(last) ?? '模型请求失败';
      // 带图的请求被上游拒了：报错后面补一句「换模型」，不然只看到一段 400，不知道该怎么办。
      const error = images.length > 0 ? withImageErrorHint(reason, modelName) : reason;
      // 先落盘再告诉界面：界面收到事件后可能会立刻清掉它（用户正看着这个会话），顺序反了会留下假提示。
      await catalog.markSessionFinished(sessionId, 'failed').catch(() => undefined);
      board?.runFinished(sessionId, 'failed', error);
      emit({ type: 'run.failed', runId, error });
      outcome = { runId, status: 'failed', error };
    } else {
      // 图收下了，但模型自己说看不了：在对话末尾补一条提示，告诉他换哪个模型。
      if (images.length > 0 && last && cannotSeeImagesReply(assistantText(last))) {
        emit({
          type: 'notice',
          item: { id: `notice-image-${runId}`, kind: 'notice', text: cannotSeeImagesHint(modelName), timestamp: Date.now() },
        });
      }
      await catalog.markSessionFinished(sessionId, 'done').catch(() => undefined);
      board?.runFinished(sessionId, 'completed');
      emit({ type: 'run.completed', runId });
      outcome = { runId, status: 'completed', reply: last ? assistantText(last) : '' };
    }
  } catch (error) {
    if (abort.signal.aborted) {
      board?.runFinished(sessionId, 'cancelled');
      emit({ type: 'run.cancelled', runId });
      outcome = { runId, status: 'cancelled' };
    } else if (error instanceof TurnLimitError) {
      // 自动停下不算出错：落成可继续的中断（重开会话、切回来都还有「继续」），不标「失败」。
      // 提示条先落盘再发给界面，和重开会话时读到的是同一条。
      const stoppedAt = new Date().toISOString();
      await catalog.markSessionInterrupted(sessionId, stoppedAt, error.message).catch(() => undefined);
      emit({ type: 'notice', item: interruptedNotice(stoppedAt, error.message) });
      board?.runFinished(sessionId, 'failed', errorText(error));
      emit({ type: 'run.failed', runId, error: errorText(error), resumable: true });
      outcome = { runId, status: 'failed', error: errorText(error), resumable: true };
    } else {
      await catalog.markSessionFinished(sessionId, 'failed').catch(() => undefined);
      board?.runFinished(sessionId, 'failed', errorText(error));
      emit({ type: 'run.failed', runId, error: errorText(error) });
      outcome = { runId, status: 'failed', error: errorText(error) };
    }
  } finally {
    // 只清这次运行的确认；resolve 会把自己从表里删掉。
    for (const pending of [...state.approvals.values()]) {
      if (pending.runId === runId) pending.resolve('deny');
    }
    state.runs.delete(runId);
    // 这一轮收尾了（成功、失败、被停都一样），运行标记没用了；清不掉也只是下次打开多一个提示。
    // 应用正在退出时留着：任务是被关掉应用打断的，下次启动要明确告诉用户这一轮没跑完。
    if (!run.exiting) await catalog.clearSessionRunning(sessionId).catch(() => undefined);
    // 通知所有还连着的界面结束。事件日志再留一阵：断线的界面晚几秒接回来，也能补到 run.completed 之类的结局。
    stream.close();
    setTimeout(() => {
      if (state.streams.get(runId) === stream) state.streams.delete(runId);
    }, STREAM_RETENTION_MS).unref();
    // 这一轮彻底收尾了：这一轮派出的任务不会再有新的了；都跑完的批次在这里一次性回传。
    // 放到最后：回传会接着起新一轮（拉起会话把结果读给用户），别让旧运行的清理和它抢着写运行标记。
    state.commander.closeBatch(runId);
  }
  return outcome;
}

/** 运行收尾后事件日志保留多久。覆盖手机换网络、锁屏恢复这类几十秒的断线。 */
const STREAM_RETENTION_MS = 120_000;

/** 接回事件流的游标：?after=序号，或标准 SSE 重连带的 Last-Event-ID 头；都没有就从头补。 */
function resumeCursor(url: URL, req: IncomingMessage): number {
  const header = req.headers['last-event-id'];
  const raw = url.searchParams.get('after') ?? (typeof header === 'string' ? header : '0');
  if (!/^\d{1,12}$/.test(raw)) throw new HttpError(400, 'after 要是非负整数');
  return Number(raw);
}

/** 会话列表里给正在跑的会话附上它的运行，界面重开后靠它接回。只在响应里有，不落盘。 */
function withActiveRun(state: ServerState, session: SessionView): SessionView {
  for (const [runId, run] of state.runs) {
    if (run.sessionId !== session.id) continue;
    const pending = [...state.approvals.values()].filter((approval) => approval.runId === runId);
    const waiting = pending.length > 0 ? { count: pending.length, title: pending[0]!.title } : undefined;
    return { ...session, activeRun: { runId, startedAt: run.startedAt, ...(waiting ? { waiting } : {}) } };
  }
  return session;
}

/** 给分叉点上的提问标上从它分出去的其他会话。 */
function withForks(
  items: TimelineItem[],
  forks: ReadonlyMap<string, { sessionId: string; title: string }[]>,
): TimelineItem[] {
  if (forks.size === 0) return items;
  return items.map((item) => {
    if (item.kind !== 'user' && item.kind !== 'assistant') return item;
    if (!item.entryId) return item;
    const list = forks.get(item.entryId);
    return list ? { ...item, forks: list } : item;
  });
}

/**
 * 刚落的这条消息（提问或回复）在会话记录里的条目 id。只认时间戳对得上的最后一条：
 * pi 可能在 message_end 之后才 append，那样找到的是上一条，指错了分叉点。
 */
function lastMessageEntryId(
  sessionManager: SessionManager,
  role: 'user' | 'assistant',
  timestamp: number,
): string | undefined {
  const branch = sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    if (entry.type !== 'message' || entry.message.role !== role) continue;
    return entry.message.timestamp === timestamp ? entry.id : undefined;
  }
  return undefined;
}

/** 没人来取的整理结果过这么久清掉。比抽取超时长，界面晚一点来取也拿得到。 */
const MEMORY_JOB_TTL_MS = EXTRACT_TIMEOUT_MS * 4;

/** 会话列表里绑了仓库的会话（含归档的），给自由对话拼近况。读不了就当没有，近况只靠日记。 */
async function recentSessions(catalog: CatalogStore): Promise<RecentSession[]> {
  try {
    const [workspaces, sessions] = await Promise.all([catalog.listWorkspaces(), catalog.listSessions()]);
    const roots = new Map(workspaces.map((workspace) => [workspace.id, workspace.path]));
    return sessions.flatMap((session) => {
      const projectRoot = session.workspaceId ? roots.get(session.workspaceId) : undefined;
      return projectRoot ? [{ projectRoot, title: session.title, updatedAt: session.updatedAt }] : [];
    });
  } catch (error) {
    console.warn(`[memory] 读会话列表失败，近况里没有会话标题：${errorText(error)}`);
    return [];
  }
}

/** 在后台整理这一问的记忆，不挡这一轮收尾。失败只打日志：这一问不记就是了。 */
function startMemoryJob(state: ServerState, runId: string, turn: Parameters<typeof updateMemory>[2]): void {
  const job = updateMemory(state.memory, state.notes, turn)
    .then((write) => (write ? memoryItem(write) : undefined))
    .catch((error: unknown) => {
      console.warn(`[memory] 整理失败：${errorText(error)}`);
      return undefined;
    });
  state.memoryJobs.set(runId, job);
  setTimeout(() => {
    if (state.memoryJobs.get(runId) === job) state.memoryJobs.delete(runId);
  }, MEMORY_JOB_TTL_MS).unref();
}

/** 这一问之前小黑最后一条有字的回复。用户这一问常常是在纠正它，抽取时要对照着看。 */
function lastAssistantReply(entries: readonly { type: string; message?: unknown }[]): string {
  for (let index = entries.length - 1; index >= 0; index--) {
    const message = entries[index].message as { role?: string } | undefined;
    if (entries[index].type !== 'message' || message?.role !== 'assistant') continue;
    const text = assistantText(message as Parameters<typeof assistantText>[0]).trim();
    if (text) return text;
  }
  return '';
}

/** 把一次确认推给界面，等用户点按钮。停止任务、断开连接都算拒绝。 */
function requestApproval(
  state: ServerState,
  runId: string,
  signal: AbortSignal,
  request: ApprovalRequest,
  emit: (event: HostEvent) => void,
  onWaiting: (title: string) => void,
  onResolved: () => void,
): Promise<ApprovalDecision> {
  if (signal.aborted) return Promise.resolve('deny');
  const approvalId = `approval-${randomUUID().replaceAll('-', '')}`;
  return new Promise((resolve) => {
    const finish = (decision: ApprovalDecision) => {
      if (!state.approvals.delete(approvalId)) return;
      signal.removeEventListener('abort', onAbort);
      emit({ type: 'approval.resolved', toolCallId: request.toolCallId, approvalId, decision });
      onResolved();
      resolve(decision);
    };
    const onAbort = () => finish('deny');
    state.approvals.set(approvalId, {
      runId,
      toolCallId: request.toolCallId,
      resolve: finish,
      ...(request.rule ? { ruleFor: request.detail } : {}),
      risky: Boolean(request.risk),
      ...(request.grant ? { grant: request.grant } : {}),
      title: request.title,
    });
    signal.addEventListener('abort', onAbort, { once: true });
    onWaiting(request.title);
    emit({
      type: 'approval.requested',
      toolCallId: request.toolCallId,
      approval: {
        id: approvalId,
        title: request.title,
        toolName: request.toolName,
        detail: request.detail,
        ...(request.risk ? { risk: request.risk } : {}),
        ...(request.grant && request.grantLabel ? { grantLabel: request.grantLabel } : {}),
        ...(request.rule ? { rule: request.rule } : {}),
        state: 'pending',
      },
    });
  });
}

type ForwardContext = {
  touch: (title?: string) => void;
  board?: BoardTracker;
  sessionId: string;
  /** 查刚落盘的消息的条目 id，分叉用。message_end 时 pi 还没写记录，查不到；回复的 id 在 turn_end 时再查。 */
  sessionManager: SessionManager;
  /**
   * 自动续写：上一条回复被长度上限截断（没有工具调用要处理），模型接着写出来的内容仍是同一条回复，
   * 事件全部并到原来那条消息的 id 上（历史加载 views.ts 有同一套合并规则）。
   */
  continuation?: {
    /** 界面上那条回复的 id。 */
    baseId: string;
    /** 已经写出来的正文和思考，续写的接着接在后面。 */
    text: string;
    thinking: string;
    durationMs?: number;
    usage?: UsageView;
    /** 正在写的续写消息 id；还没开始下一段时没有。 */
    activeId?: string;
  };
  /** 续写消息 id → 原来那条回复的 id，turn_end 补条目 id 时用。 */
  continued: Map<string, string>;
};

function hasToolCall(message: { content: readonly { type: string }[] }): boolean {
  return message.content.some((block) => block.type === 'toolCall');
}

/** pi 的会话事件 → 界面事件。消息 id 和历史加载（views.ts）一致。 */
function forwardEvent(event: AgentSessionEvent, emit: (event: HostEvent) => void, context: ForwardContext): void {
  const { board, sessionId } = context;
  switch (event.type) {
    case 'message_start':
      if (event.message.role === 'assistant') {
        const id = assistantId(event.message);
        // 自动续写开始：不发新条目，接下来的增量和完成都挂到被截断的那条回复上。
        if (context.continuation && context.continuation.activeId === undefined) {
          context.continuation.activeId = id;
          context.continued.set(id, context.continuation.baseId);
          return;
        }
        emit({
          type: 'message.started',
          item: { id, kind: 'assistant', text: '', timestamp: event.message.timestamp, state: 'streaming' },
        });
      }
      return;
    case 'message_update': {
      // 工具参数不上屏，只把状态换掉，界面末尾的等待提示跟着显示在做什么。思考内容作为轨上的一步实时显示。
      const id = assistantId(event.message);
      const messageId = context.continuation?.activeId === id ? context.continuation.baseId : id;
      if (event.assistantMessageEvent.type === 'thinking_start') {
        emit({ type: 'run.status', text: '正在思考' });
      } else if (event.assistantMessageEvent.type === 'thinking_delta') {
        emit({ type: 'message.thinking', messageId, delta: event.assistantMessageEvent.delta });
      } else if (event.assistantMessageEvent.type === 'toolcall_start') {
        emit({ type: 'run.status', text: '正在准备下一步操作' });
      } else if (event.assistantMessageEvent.type === 'text_delta') {
        board?.runAction(sessionId, '正在整理回复');
        emit({ type: 'message.delta', messageId, delta: event.assistantMessageEvent.delta });
      }
      return;
    }
    case 'message_end': {
      const message = event.message;
      if (message.role === 'user') {
        context.continuation = undefined;
        const item = userItem(message);
        // 只贴图没写字的提问、没带参数的 skill 调用也要发到界面。
        if (!item.text.trim() && !item.images?.length && !item.skill) return;
        const entryId = lastMessageEntryId(context.sessionManager, 'user', message.timestamp);
        if (entryId) item.entryId = entryId;
        context.touch(withoutSkillBody(userText(message)));
        emit({ type: 'message.user', item });
      } else if (message.role === 'assistant') {
        const id = assistantId(message);
        const continuation = context.continuation?.activeId === id ? context.continuation : undefined;
        const messageId = continuation ? continuation.baseId : id;
        const text = continuation ? continuation.text + assistantText(message) : assistantText(message);
        const thinking = continuation ? joinThinking(continuation.thinking, assistantThinking(message)) : assistantThinking(message);
        const durationMs = continuation ? mergeDuration(continuation.durationMs, message.durationMs) : message.durationMs;
        const usage = (continuation ? mergeUsage(continuation.usage, usageView(message.usage)) : undefined) ?? usageView(message.usage);
        const error = assistantError(message);
        const entryId = lastMessageEntryId(context.sessionManager, 'assistant', message.timestamp);
        emit({
          type: 'message.completed',
          messageId,
          text,
          ...(entryId ? { entryId } : {}),
          ...(thinking ? { thinking } : {}),
          ...(durationMs === undefined ? {} : { durationMs }),
          stopReason: message.stopReason,
          usage,
          ...(error ? { error } : {}),
        });
        // 这一段结束了。又被截断且没有工具调用要处理（带 tool call 的 pi 自己会拒掉重发、继续 loop）：
        // 接下来模型再开口就是自动续写的下一段，仍接到这条回复上。
        context.continuation =
          message.stopReason === 'length' && !hasToolCall(message)
            ? { baseId: messageId, text, thinking, ...(durationMs === undefined ? {} : { durationMs }), usage }
            : undefined;
      } else if (message.role === 'toolResult') {
        context.continuation = undefined;
      }
      return;
    }
    case 'turn_end': {
      // pi 先把 message_end 发给监听者、再写会话记录，所以 message.completed 那一刻查不到这条回复的条目 id。
      // 这一轮结束时回复和工具结果都已落盘，在这里补上，界面才能在刚跑完的这一轮上显示分叉入口。
      // 出错、被停的轮也会发 turn_end。
      const message = event.message;
      if (message.role !== 'assistant') return;
      const entryId = lastMessageEntryId(context.sessionManager, 'assistant', message.timestamp);
      const id = assistantId(message);
      if (entryId) emit({ type: 'message.entry', messageId: context.continued.get(id) ?? id, entryId });
      return;
    }
    case 'tool_execution_start':
      board?.runAction(sessionId, `正在调用 ${event.toolName}`);
      emit({
        type: 'tool.started',
        item: {
          id: toolItemId(event.toolCallId),
          kind: 'tool',
          toolCallId: event.toolCallId,
          name: event.toolName,
          timestamp: Date.now(),
          state: 'running',
          args: event.args,
        },
      });
      return;
    case 'tool_execution_end': {
      board?.runAction(sessionId, `${event.toolName} 已返回，继续处理`);
      const result = event.result as { content?: { type: string; text?: string }[]; details?: unknown } | undefined;
      const raw = toolText({ content: result?.content ?? [] });
      // 参数超长被截断的那次调用没有执行，模型会重发：不按失败标红，换一句中文说明。
      if (event.isError && isTruncatedToolResult(raw)) {
        emit({ type: 'tool.completed', toolCallId: event.toolCallId, output: TRUNCATED_TOOL_TEXT, isError: false });
        return;
      }
      const diff = event.isError ? undefined : toolDiff(result?.details);
      emit({
        type: 'tool.completed',
        toolCallId: event.toolCallId,
        output: clip(raw),
        isError: event.isError,
        ...(diff ? { diff } : {}),
      });
      return;
    }
    case 'compaction_start':
      board?.runAction(sessionId, '正在压缩上下文');
      emit({
        type: 'run.status',
        text: event.reason === 'manual' ? '正在把之前的对话整理成摘要' : '上下文较长，正在整理成摘要',
      });
      return;
    case 'compaction_end':
      if (event.result) {
        emit({ type: 'notice', item: compactionNotice(`compaction-${Date.now()}`, Date.now(), event.result.tokensBefore) });
      } else if (event.errorMessage && !event.aborted && event.reason !== 'manual') {
        // 手动压缩失败时 runChat 会抛出中文原因，走 run.failed，这里不重复报。
        emit({
          type: 'notice',
          item: { id: `notice-${Date.now()}`, kind: 'notice', text: `整理上下文失败：${event.errorMessage}`, timestamp: Date.now(), tone: 'error' },
        });
      }
      return;
    case 'auto_retry_start':
      emit({
        type: 'run.status',
        text: `请求失败，${Math.round(event.delayMs / 1000)} 秒后重试（${event.attempt}/${event.maxAttempts}）`,
      });
      return;
    default:
      return;
  }
}

/** 划词工具栏：一次性流式回答，不建会话。客户端断开就取消上游请求。 */
async function streamQuick(req: IncomingMessage, res: ServerResponse, runs: Map<string, ActiveRun>): Promise<void> {
  const startedAt = Date.now();
  const request = parseQuickRequest(await readJson(req));
  const runId = `quick-${randomUUID().replaceAll('-', '')}`;
  const label = `${request.action} len=${request.text.length} run=${runId.slice(-6)}`;
  console.log(`[quick] start ${label}`);
  const abort = new AbortController();
  runs.set(runId, { sessionId: runId, abort, startedAt: new Date().toISOString() });
  openEventStream(res);

  let responseFinished = false;
  let errorSent = false;
  res.on('close', () => {
    if (!responseFinished) abort.abort();
  });

  const send = (event: QuickEvent) => writeEvent(res, event);
  try {
    await quickAnswer(request, send, abort.signal);
  } catch (error) {
    errorSent = true;
    console.error(`[quick] error ${label} ms=${Date.now() - startedAt} aborted=${abort.signal.aborted}: ${errorText(error)}`);
    if (!abort.signal.aborted) send({ type: 'error', error: errorText(error) });
  } finally {
    if (!errorSent && abort.signal.aborted) console.log(`[quick] cancelled ${label} ms=${Date.now() - startedAt}`);
    responseFinished = true;
    runs.delete(runId);
    res.end();
  }
}

const QUICK_ACTIONS: readonly QuickAction[] = ['translate', 'explain', 'ask', 'page'];

/** 提问请求体上限：文字之外还要装几张 base64 的图。 */
const CHAT_BODY_LIMIT = 24_000_000;
/** 一次最多贴几张图。 */
const MAX_IMAGES = 6;
/** 单张解码后上限。和浏览器那边压到长边 1568 之后的大小对得上。 */
const MAX_IMAGE_BYTES = 4_000_000;
/** skill 说明在右侧栏只占一行，悬停才看全；太长的截掉，别让一个接口响应背着几十段长文。 */
const SKILL_DESCRIPTION_LIMIT = 400;

function skillView(skill: Skill): SkillView {
  return { name: skill.name, description: skill.description.slice(0, SKILL_DESCRIPTION_LIMIT), path: skill.filePath };
}
/** 手动改的会话标题上限，和侧栏输入框的 maxLength 一致。 */
const SESSION_TITLE_LIMIT = 60;
/** 一次运行结束后最多再等起名这么久；没回来就让它后台写完，下次刷新列表能看到。 */
const TITLE_WAIT_MS = 5000;
/** 通用接口认的图片格式。 */
const IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** 划词和浏览器页的快速问答请求体校验。导出只为单测。 */
export function parseQuickRequest(body: Record<string, unknown>): QuickRequest {
  const action = body.action;
  if (typeof action !== 'string' || !QUICK_ACTIONS.includes(action as QuickAction)) {
    throw new HttpError(400, 'action 必须是 translate、explain、ask 或 page');
  }
  const isPage = action === 'page';
  // 浏览器页的提问可以不选文字，直接围绕整个页面问。
  const text = isPage && body.text === undefined ? '' : stringField(body, 'text').trim();
  if (!text && !isPage) throw new HttpError(400, '没有选中文字');
  if (text.length > QUICK_LIMITS.text) throw new HttpError(400, `选中文字超过 ${QUICK_LIMITS.text} 字`);

  const source = body.source === undefined ? undefined : stringField(body, 'source').slice(0, 200);
  const request: QuickRequest = { action: action as QuickAction, text, source };
  if (action === 'explain') {
    const windowTitle = body.windowTitle === undefined ? '' : stringField(body, 'windowTitle').trim();
    if (windowTitle) request.windowTitle = windowTitle.slice(0, QUICK_LIMITS.windowTitle);
    // 应用内划词的解释带上选中文字所在的那块内容，帮模型理解这句在说什么。
    const context = body.context === undefined ? '' : stringField(body, 'context').trim();
    if (context.length > QUICK_LIMITS.context) {
      throw new HttpError(400, `所在区域的内容超过 ${QUICK_LIMITS.context} 字`);
    }
    if (context) request.context = context;
    return request;
  }
  if (action !== 'ask' && !isPage) return request;

  const question = stringField(body, 'question').trim();
  if (!question) throw new HttpError(400, '先写下你的问题');
  if (question.length > QUICK_LIMITS.question) throw new HttpError(400, `问题超过 ${QUICK_LIMITS.question} 字`);
  request.question = question;
  request.history = parseQuickHistory(body.history);
  const context = body.context === undefined ? '' : stringField(body, 'context').trim();
  const contextLimit = isPage ? QUICK_LIMITS.pageContext : QUICK_LIMITS.context;
  if (context.length > contextLimit) {
    throw new HttpError(400, `${isPage ? '页面正文' : '所在区域的内容'}超过 ${contextLimit} 字`);
  }
  if (context) request.context = context;
  if (isPage) request.page = parseQuickPage(body.page);
  return request;
}

/** 浏览器页提问时的页面信息：只收标题和地址，超长截断，不报错。 */
function parseQuickPage(value: unknown): { url: string; title: string } {
  if (!value || typeof value !== 'object') throw new HttpError(400, 'page 必须是对象');
  const page = value as Record<string, unknown>;
  return {
    url: stringField(page, 'url').slice(0, QUICK_LIMITS.pageUrl),
    title: stringField(page, 'title').slice(0, QUICK_LIMITS.pageTitle),
  };
}

function parseQuickHistory(value: unknown): QuickTurn[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, 'history 必须是数组');
  return value.slice(-QUICK_LIMITS.historyTurns).map((turn) => {
    if (
      !turn ||
      typeof turn !== 'object' ||
      typeof (turn as QuickTurn).question !== 'string' ||
      typeof (turn as QuickTurn).answer !== 'string'
    ) {
      throw new HttpError(400, 'history 每一项都要有 question 和 answer 字符串');
    }
    const { question, answer } = turn as QuickTurn;
    return {
      question: question.slice(0, QUICK_LIMITS.question),
      answer: answer.slice(0, QUICK_LIMITS.historyAnswer),
    };
  });
}

function runForSession(state: ServerState, sessionId: string): ActiveRun | undefined {
  return [...state.runs.values()].find((run) => run.sessionId === sessionId);
}

async function sessionCwd(state: ServerState, session: SessionView): Promise<string> {
  if (!session.workspaceId) return state.scratchDir;
  return (await state.catalog.getWorkspace(session.workspaceId))?.path ?? state.scratchDir;
}

/** 右栏的上下文分项。只是辅助信息：读不了会话记录时给 null，不连累分支和变更。 */
async function sessionBreakdown(state: ServerState, session: SessionView): Promise<ContextBreakdownView | null> {
  try {
    return await state.timelines.breakdown(session.id, await sessionCwd(state, session), Boolean(session.workspaceId));
  } catch (error) {
    console.error(`[context] 读不了会话 ${session.id} 的记录：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** 「上下文详情」的一份原文。读不了会话记录时不遮：报给界面重试，比给一份空的好。 */
async function sessionContextSource(
  state: ServerState,
  session: SessionView,
  part: ContextPartKey,
): Promise<ContextSourceView | null> {
  const manager = await openChatSession(state.options.dataDir, session.id, await sessionCwd(state, session));
  return contextSource(manager.getBranch(), Boolean(session.workspaceId), part);
}

const CONTEXT_PARTS: readonly ContextPartKey[] = ['systemPrompt', 'tools', 'mcp', 'skills', 'memory', 'messages'];

function isContextPart(value: unknown): value is ContextPartKey {
  return typeof value === 'string' && (CONTEXT_PARTS as readonly string[]).includes(value);
}

async function requiredSession(catalog: CatalogStore, id: string) {  const session = await catalog.getSession(id);
  if (!session) throw new HttpError(404, '会话不存在');
  return session;
}

const DECISIONS: readonly ApprovalDecision[] = ['allow', 'allow-session', 'allow-always', 'deny'];

function decisionField(body: Record<string, unknown>): ApprovalDecision {
  const value = body.decision;
  if (typeof value !== 'string' || !DECISIONS.includes(value as ApprovalDecision)) {
    throw new HttpError(400, 'decision 必须是 allow、allow-session、allow-always 或 deny');
  }
  return value as ApprovalDecision;
}

/**
 * 手机上批确认的额外规矩，通不过就抛错，确认仍然挂着。拒绝从来不用码；放行要不要码：
 * - 带红色风险提示、且不能「本会话不再询问」的高危确认（高风险命令、敏感路径、审查认为要问）要。
 *   有 grant（带「本会话不再询问」选项）的确认只是普通确认顺带一句提醒（读仓库外普通文件、开网页、审查没做成），
 *   和桌面端一样点「允许」就过，也可以点「本会话不再询问」让这类操作后面不再弹，都不用码。
 * - 「以后都允许」要，哪怕这条命令本身不算高风险：它会长期放宽权限，手机令牌万一落到别人手里，
 *   不能凭它悄悄给自己加一条白名单。规则存不存得下、合不合格仍由 saveApprovalRule 把关。
 * 要码但没设确认码时不放行：先在电脑上设。输错累计、到上限锁定，见 RemoteStore.checkConfirmCode。
 */
async function checkRemoteDecision(
  state: ServerState,
  pending: PendingApproval,
  decision: ApprovalDecision,
  body: Record<string, unknown>,
): Promise<void> {
  if (decision === 'deny') return;
  const permanent = decision === 'allow-always';
  if (!(permanent || (pending.risky && pending.grant === undefined))) return;
  const { store } = state.remote;
  if (!store.confirmCodeSet) {
    throw new HttpError(
      403,
      permanent
        ? '「以后都允许」会长期放宽权限。先在电脑上设置确认码，手机才能这样做'
        : '这是高风险操作。先在电脑上设置确认码，手机才能放行',
    );
  }
  if (store.locked) throw new HttpError(423, '确认码输错太多次，已锁定。请回电脑上解锁');
  // 界面没带确认码是还没输，不算输错，不累计次数。
  if (typeof body.confirmCode !== 'string') {
    throw new HttpError(403, permanent ? '「以后都允许」需要输入确认码' : '这是高风险操作，需要输入确认码');
  }
  const check = await store.checkConfirmCode(body.confirmCode);
  if (check.result === 'ok') return;
  if (check.result === 'locked') throw new HttpError(423, '确认码输错太多次，已锁定。请回电脑上解锁');
  throw new HttpError(403, check.result === 'wrong' ? `确认码不对，还能试 ${check.remaining} 次` : '确认码不对');
}

/**
 * 把确认卡片上的规则存进白名单。只有提供了「以后都允许」的确认才行（高风险命令、敏感路径的确认没有）；
 * 规则对不对、能不能匹配眼前这条命令由 addFor 把关。
 */
async function saveApprovalRule(state: ServerState, pending: PendingApproval, body: Record<string, unknown>): Promise<void> {
  if (pending.ruleFor === undefined) throw new HttpError(400, '这条确认不能加入白名单，请只点「允许」');
  try {
    await state.rules.addFor(stringField(body, 'rule').trim(), pending.ruleFor);
  } catch (error) {
    if (error instanceof ApprovalRulesError) throw new HttpError(400, error.message);
    throw error;
  }
}

function stringField(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== 'string') throw new HttpError(400, `${name} 必须是字符串`);
  return value;
}

/** 模型写成「来源/模型 id」；不带来源的写法补成 api/，其他格式直接拒。 */
function modelRefField(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'model 必须是字符串');
  const ref = normalizeModelRef(value);
  if (!ref) throw new HttpError(400, `模型 ${value} 格式不对，要写成「来源/模型 id」`);
  return ref;
}

/** 读 images 字段，校验格式和大小，转成 pi 要的 ImageContent。 */
function imageField(body: Record<string, unknown>): ImageContent[] {
  const value = body.images;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, 'images 必须是数组');
  if (value.length > MAX_IMAGES) throw new HttpError(400, `一次最多 ${MAX_IMAGES} 张图`);
  const images = value.map((entry, index) => {
    if (!entry || typeof entry !== 'object') throw new HttpError(400, `第 ${index + 1} 张图格式不对`);
    const { data, mimeType } = entry as Partial<ImageAttachment>;
    if (typeof data !== 'string' || !data) throw new HttpError(400, `第 ${index + 1} 张图没有内容`);
    if (typeof mimeType !== 'string' || !IMAGE_TYPES.includes(mimeType)) {
      throw new HttpError(400, `第 ${index + 1} 张图只支持 PNG、JPEG、GIF、WebP`);
    }
    // base64 长度 × 3/4 约等于原始字节数，不用真解码就能挡下过大的。
    if ((data.length * 3) / 4 > MAX_IMAGE_BYTES) throw new HttpError(400, `第 ${index + 1} 张图太大`);
    return { type: 'image' as const, data, mimeType };
  });
  return images;
}

function nullableStringField(body: Record<string, unknown>, name: string): string | null {
  const value = body[name];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new HttpError(400, `${name} 必须是字符串或 null`);
  return value;
}

function handleError(res: ServerResponse, error: unknown, url?: string): void {
  if (res.headersSent) {
    if (url?.startsWith('/api/quick')) console.error(`[quick] http error after headers: ${errorText(error)}`);
    if (!res.writableEnded) res.end();
    return;
  }
  const status = error instanceof HttpError ? error.status : 500;
  if (url?.startsWith('/api/quick')) console.error(`[quick] http ${status}: ${errorText(error)}`);
  sendJson(res, status, { error: errorText(error) });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 这份 Host 代码是什么时候构建的：打包后是 dist/desktop/host.js 的修改时间，dev 下是源码文件的修改时间。
 * 界面上显示出来，改完代码忘了重新构建或重启应用时一眼能看出来。
 */
let builtAtCache: string | undefined;
function hostBuiltAt(): string {
  if (builtAtCache !== undefined) return builtAtCache;
  try {
    builtAtCache = statSync(fileURLToPath(import.meta.url)).mtime.toISOString();
  } catch {
    builtAtCache = '';
  }
  return builtAtCache;
}

/** 等一会儿。unref 过，不会因为这一下拖住进程退出。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}
