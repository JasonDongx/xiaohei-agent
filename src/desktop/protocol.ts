import type { EffortLevel, ProviderId } from '../model-config.ts';
import type { ProviderApi } from '../model-providers.ts';
import type { StyleSettings } from '../style-config.ts';
import type { Typography } from './typography.ts';

export type WorkspaceView = {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  lastOpenedAt: string;
  /**
   * 指挥官任务建的独立 worktree：只给那个任务的会话当工作目录用，不出现在侧栏的仓库列表里。
   * 仍可以用 id 查到它（会话的 workspaceId 指向它）。
   */
  worktree?: true;
};

/** 文件预览：目录里的一项。路径都是相对仓库根目录、用 / 分隔，根目录本身是空串。 */
export type FileEntryView = { name: string; kind: 'dir' | 'file' };

export type DirectoryView = {
  /** 这个目录相对仓库根目录的路径。 */
  path: string;
  entries: FileEntryView[];
  /** 目录里的项太多，entries 只给了前面一部分。 */
  truncated: boolean;
  total: number;
};

/**
 * 回复里提到的一个路径，在本机上真实对应的文件或目录（POST /api/files/locate 的一项结果）。
 * 不存在、或者不是普通文件和目录时这一项是 null。
 */
export type LocatedPathView = {
  kind: 'file' | 'dir';
  /** 绝对路径，软链已展开。 */
  path: string;
  /** 落在请求带的仓库里时：相对仓库根目录、用 / 分隔（根目录本身是空串）。在仓库外就没有。 */
  relative?: string;
};

export type SessionView = {
  id: string;
  workspaceId: string | null;
  title: string;
  /**
   * 标题从哪来：auto 是默认的「新会话」或首句截断，generated 是模型起的，manual 是用户改的。
   * 只有 auto 的标题会被自动覆盖；旧数据没有这个字段，按 auto 处理。
   */
  titleSource?: 'auto' | 'generated' | 'manual';
  /** 归档时间。有它的会话从侧栏默认列表里收起来，对话文件不动；恢复时删掉。 */
  archivedAt?: string;
  /**
   * 置顶时间。有它的会话从所在分组里拎出来，排在侧栏最上面的「置顶」区；取消置顶时删掉。
   * 置顶不改 updatedAt：它只是摆位置，不算会话里有了新动静。
   */
  pinnedAt?: string;
  createdAt: string;
  updatedAt: string;
  /**
   * 这个会话用的模型，写成「来源/模型 id」。模型跟着会话走：换会话不会变，改会话也不影响别的会话。
   * 老会话没有这个字段，按设置里的默认模型。
   */
  modelId?: string;
  /**
   * 上次在这个会话里跑的任务没跑完就退出了（应用被关掉、Host 崩了、断电）。值是那一轮开始的时刻。
   * Host 启动时把残留的「正在跑」标记转成它；点开会话算看过了，清掉。
   */
  interruptedAt?: string;
  /**
   * 这次中断的原因，给提示条当正文：被防打转或轮数上限停下时是那句「先停下」的说明。
   * 没有这个字段是应用退出造成的中断，提示条用默认说法。随 interruptedAt 一起清。
   */
  interruptedReason?: string;
  /**
   * 上一轮跑完了但用户还没点开看过：值是那一轮结束的时刻。侧栏据此显示完成标识。
   * 落盘是为了应用被意外关掉后，重新打开还认得出「做完没看」；点开会话清掉。
   */
  finishedAt?: string;
  /** 那一轮是怎么结束的：done 是正常答完，failed 是报错。没有 finishedAt 时这个字段没有意义。 */
  finishedKind?: 'done' | 'failed';
  /**
   * 这个会话在 Host 上正跑着的任务。只在 GET /api/sessions 的响应里按当时的运行状态附上，不落盘。
   * 界面刷新、重开窗口、断线之后靠它用 GET /api/runs/:runId/events 接回还在跑的任务。
   */
  activeRun?: {
    runId: string;
    startedAt: string;
    /** 这一轮正在等人确认的数量和第一条的标题。手机首页据此把它排进「等你确认」，不用先点进去。 */
    waiting?: { count: number; title: string };
  };
  /**
   * 这个会话是定时任务到点开出来的。有它的会话跑完后在侧栏的「定时任务」组和「定时」页的收件箱里；
   * 用户在里面发了话（takenOver）就是接管，仍留在「定时任务」组里，只是不再进收件箱。
   */
  schedule?: ScheduledRunMeta;
  /**
   * 这个会话是从别的会话分叉出来的：复制了源会话到某条提问之前的历史，之后两边各走各的。
   * 标题、模型、仓库沿用源会话，来源另记在这里，界面上标一条说明和侧栏的小分叉图标。
   */
  forkedFrom?: ForkedFromView;
  /**
   * 指挥官对话的会话（可以有多个，每个子对话一支队伍）：侧栏归在「导航」下面的「指挥官」组，
   * 点进去是指挥官页（右栏指挥链 + 任务）。
   */
  commander?: true;
  /**
   * 指挥官会话的队伍：成员 id 列表（`<角色>-<序号>`，四类角色每类 0–4 人、全队 1–16 人）。
   * 没有这个字段（老会话）按默认的四人算。
   */
  commanderSquad?: string[];
  /**
   * 指挥官会话的派单模型：按角色（CommanderAgentId）配模型，只存改过的角色，
   * 没配（老会话没这个字段）的角色按该角色的默认 auto。改了只影响之后新派的单。
   */
  commanderModels?: Partial<Record<CommanderAgentId, string>>;
};

/** 侧栏搜索词的长度上限。太长的词没有匹配的意义，Host 也照这个挡。 */
export const SESSION_SEARCH_QUERY_LIMIT = 80;

/** 侧栏搜索在会话提问里命中的一条：侧栏据此把会话列出来，并显示命中的那句话。 */
export type SessionSearchHit = {
  sessionId: string;
  /** 最后一条命中提问的片段，前后截断处带省略号。 */
  snippet: string;
  /** 这个会话里一共有几条提问命中。 */
  count: number;
};

/** 一个会话从哪个会话的哪条提问分出来。 */
export type ForkedFromView = {
  sessionId: string;
  /** 源会话里被点「从这里分叉」的那条提问的条目 id。源会话据此在消息旁标出分叉点。 */
  entryId: string;
  /** 分叉时源会话标题的快照：源会话之后改名，这条说明也不跟着变。 */
  title: string;
  at: string;
};

/** 一次定时运行记在会话上的信息：收件箱和任务的运行历史都从它来。 */
export type ScheduledRunMeta = {
  taskId: string;
  taskName: string;
  /** 计划时刻（ISO）。补跑时比实际开跑早。 */
  plannedAt: string;
  /** 比计划时间晚、在补跑窗口里补上的。 */
  catchUp?: true;
  /** 跑完才有。found 有发现，none 无发现（已自动归档），done 做完了，failed 失败，interrupted 被打断。 */
  result?: 'found' | 'none' | 'done' | 'failed' | 'interrupted';
  /** 一句话结果，收件箱里显示。 */
  summary?: string;
  /** 无人值守时被直接拒绝的操作次数。 */
  deniedCount?: number;
  /** 被拒操作的前几条：哪条操作、为什么被拒（权限门或审查模型给的理由）。 */
  deniedSamples?: string[];
  /** 这次运行花的毫秒数。 */
  durationMs?: number;
  /** 用户在会话里发过话：接管。留在「定时任务」组里，不再进收件箱。 */
  takenOver?: true;
};

// ---- 指挥官：多 agent 派单 ----

/** 指挥官的 worker：小黑（内部 agent）和三个本机 CLI。 */
export type CommanderAgentId = 'xiaohei' | 'claude' | 'codex';

/** 任务状态：排队、在跑、等你确认、完成、失败、被停。 */
export type CommanderTaskStatus = 'queued' | 'running' | 'gate' | 'done' | 'failed' | 'stopped';

/** 任务的权限档：只读、自动（改文件直接改、命令先审）、全自动（除密钥和 .git 外都不问）。 */
export type CommanderPermission = 'readonly' | 'auto' | 'full';

/** 里程碑事件的级别：info 只落盘、只更新右栏；need_user 表示卡住 / 需要用户拍板，要立刻告诉指挥官。 */
export type CommanderTaskEventLevel = 'info' | 'need_user';

/**
 * 任务进度里的一条里程碑：带任务内序号和幂等 id，追加写进任务目录的 events.jsonl。
 * 视图里按时间顺序排，最新的在最后。
 */
export type CommanderTaskEvent = {
  /** 任务内从 1 开始递增的序号。 */
  seq: number;
  /** 幂等键（`<taskId>:<seq>`）：重复投递 / 重读时靠它去重。 */
  id: string;
  taskId: string;
  at: string;
  level: CommanderTaskEventLevel;
  text: string;
};

/** 改动摘要的一行：相对路径和增删行数。 */
export type CommanderTaskChange = { file: string; added: number; removed: number };

/** worker 回的交付单（任务目录里的 RECEIPT.json）：输入有边界、输出有结构。 */
export type CommanderTaskReceipt = {
  /** 改了什么，一句话。 */
  summary: string;
  /** 改过 / 新建的文件（相对工作目录）。 */
  changedFiles: string[];
  /** 做的假设。 */
  assumptions: string[];
  /** 没做成、卡住的地方。 */
  blocked: string[];
  /** 产物路径（比如预览页、报告）。 */
  artifacts: string[];
};

/** 今日用量：token 和 UsageView 同口径（input 不含缓存读写），费用是按模型目录单价估算的美元。 */
export type CommanderUsageView = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** 合计 token：input + output + cacheRead + cacheWrite。 */
  tokens: number;
  /** 估算费用（美元）；今天有记录缺可靠单价（或外部 CLI 没给费用）时缺省，界面显示「—」。 */
  costUsd?: number;
  /** 今天记了几次模型响应（外部 CLI 任务按 1 次计）。 */
  responses: number;
  /** 能不能拿到完整用量：false 表示有外部 CLI 任务没解析到 usage（界面标注不可用）。 */
  available: boolean;
  /** 不完整时的说明（比如「1 个 CLI 任务没解析到用量」）。 */
  note?: string;
};

/** 外部 CLI 任务从输出里解析到的用量（token 口径同上）。 */
export type CommanderTaskUsageView = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** 合计 token。 */
  tokens: number;
  /** 外部 CLI 自报的费用或按模型单价估算的美元；拿不到就缺省。 */
  costUsd?: number;
  /** 解析到用量的时刻（ISO）；今日统计按它的本地日期归日。 */
  at: string;
  /** 任务结束时没解析到用量：tokens 记 0，界面标注不可用。 */
  unavailable?: true;
};

/** 指挥官的今日用量（本地日期 0:00 起）：指挥官自己 + 四个 Agent 分项和合计。 */
export type CommanderTodayUsageView = {
  /** 本地日期 yyyy-MM-dd：这份统计的起算日。 */
  date: string;
  commander: CommanderUsageView;
  agents: Record<CommanderAgentId, CommanderUsageView>;
  total: CommanderUsageView;
};

/** 任务在等用户确认的一张卡片（小黑任务的确认从运行里转过来）。 */
export type CommanderApprovalView = {
  id: string;
  /** 确认卡标题，比如「运行命令」。 */
  title: string;
  /** 要确认的命令或操作。 */
  detail: string;
  /** 风险提示（有就标红）。 */
  risk?: string;
  /** 这条确认能不能「以后都允许」。 */
  rule?: boolean;
  createdAt: string;
};

/** worktree 任务的合回状态：待合回、已合回、有冲突。 */
export type CommanderMergeStatus = 'pending' | 'merged' | 'conflict';

/** 合回结果（挂在任务上）：状态、一句话说明、冲突文件、合并提交。 */
export type CommanderMergeView = {
  status: CommanderMergeStatus;
  /** 合回结果一句话：合到哪个分支、哪个提交（或工作区）；冲突 / 待合回时是原因。 */
  summary?: string;
  /** 冲突 / 重叠文件列表（相对仓库根目录）：真冲突或有重叠没自动合时有。 */
  conflicts?: string[];
  /** 合回成功后的合并提交（没有新改动时没有）。 */
  commit?: string;
  /** 状态更新的时刻。 */
  at?: string;
};

export type CommanderTaskView = {
  id: string;
  title: string;
  /** 任务目标，原样发给 worker 的指令。 */
  goal: string;
  agent: CommanderAgentId;
  /**
   * 任务派给了队伍里的哪个成员（如 `xiaohei-2`）。
   * 只有从带队伍的指挥官会话派出的任务才有；普通会话 @ 派单没有。
   */
  memberId?: string;
  workspaceId: string | null;
  workspaceName?: string;
  status: CommanderTaskStatus;
  permission: CommanderPermission;
  worktree: boolean;
  /** 独立 worktree 的分支名、base 提交、base 分支和目录：任务结束后保留，等合回。 */
  worktreeBranch?: string;
  worktreeBaseSha?: string;
  worktreeBaseBranch?: string;
  worktreeDir?: string;
  /** worktree 任务的合回状态；没有 worktree 的任务没有。 */
  merge?: CommanderMergeView;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  endedAt?: string;
  /** 现在在做什么（右栏任务卡第二行）。 */
  progress?: string;
  /** 完成后的结果摘要。 */
  result?: string;
  /** 失败原因。 */
  error?: string;
  /** 小黑任务对应的会话 id：点任务能跳过去看完整对话。 */
  sessionId?: string;
  /**
   * 发起派单的会话：任务跑完（完成或失败）时把结果发回这个会话，
   * 让小黑把结果转告用户。指挥官会话和普通会话 @ 派单都会带上。
   */
  originSessionId?: string;
  /**
   * 同一轮（一次运行）里派出的任务共用的批次 id：并行派单的进度和结果按它合成一张卡，
   * 这一批都结束后再一次性回传发起会话，由小黑汇总说一句。
   */
  batchId?: string;
  /** 外部 CLI 自己的会话 id。 */
  externalSessionId?: string;
  /** 派单时快照的模型（来自指挥官会话的 commanderModels，没配就是该角色的默认 auto）。 */
  model?: string;
  /** 续聊任务关联的父任务 id：这是对哪个已结束任务的续聊。 */
  parentTaskId?: string;
  /** 改动摘要（任务在 git 仓库里跑过才有）。 */
  changes?: CommanderTaskChange[];
  /** worker 在任务目录里写的交付单（RECEIPT.json）；没写就没有，回传时用 git 改动兜底。 */
  receipt?: CommanderTaskReceipt;
  /** 外部 CLI 任务从输出里解析到的用量（小黑任务没有；它的用量从会话记录按今日统计）。 */
  usage?: CommanderTaskUsageView;
  /** 进度时间线，最新的在最后。 */
  events: CommanderTaskEvent[];
  /** 正在等用户确认的操作。 */
  approval?: CommanderApprovalView;
};

/** 指挥官的一个 worker：名字、本机能不能派单、一句话说明。 */
export type CommanderAgentView = {
  id: CommanderAgentId;
  name: string;
  available: boolean;
  detail: string;
};

export type CommanderView = {
  tasks: CommanderTaskView[];
  agents: CommanderAgentView[];
  /** 指挥官对话所在的会话 id。 */
  sessionId: string;
  /** 今日（本地日期 0:00 起）token / 成本：指挥官自己 + 四个 Agent 和合计。 */
  usage: CommanderTodayUsageView;
};

/** 派单时四类角色各自可选的模型（GET /api/commander/models）。每类第一项是默认的 auto。 */
export type CommanderModelOptions = Record<CommanderAgentId, string[]>;

// ---- 手机远程访问（设置页「手机」一节）----

/** 已配对的一台设备。令牌哈希不出 Host。 */
export type RemoteDeviceView = {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string;
};

export type RemoteStatusView = {
  enabled: boolean;
  port: number;
  /** 本机 Tailscale 网卡现在的地址。没开 Tailscale 是 null。 */
  address: string | null;
  listening: boolean;
  /** 手机该打开的地址。没在监听是 null。 */
  url: string | null;
  /** 手机 App 安装包的下载地址。没构建过安装包、或没在监听是 null。 */
  appUrl: string | null;
  /** 开了却没起来的原因（没找到 Tailscale、端口被占）。 */
  error: string | null;
  devices: RemoteDeviceView[];
  confirmCodeSet: boolean;
  /** 确认码输错太多次被锁定，要在电脑上解锁。 */
  locked: boolean;
};

/** 「添加手机」生成的一次性配对码。pairUrl 是给二维码用的，码在 # 后面，不会发给服务器。 */
export type RemotePairingView = {
  code: string;
  expiresAt: string;
  url: string;
  pairUrl: string;
};

export type UsageView = {
  /** 模型返回的 input_tokens：只含缓存断点之后没缓存的那一小截，不含读缓存和写缓存，所以通常是个位数。 */
  input: number;
  output: number;
  cacheRead: number;
  /** 这次请求新写进缓存的 token。缓存过期后重发整段上下文时，它就是那一大段。旧记录没有。 */
  cacheWrite?: number;
  /**
   * 这次请求占了多少上下文，按 pi 的 calculateContextTokens 算（含输出和写缓存）。
   * 右侧栏的上下文用量取最后一次有效回复的这个值；旧版本留下的条目没有这个字段。
   */
  contextTokens?: number;
};

// ---- 右侧栏：当前空间的分支、变更、skill、工具 ----

/** 相对 HEAD 的状态，和 `git diff HEAD --numstat` 的行数对得上。 */
export type GitFileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';

export type GitFileView = {
  /** 相对仓库根目录。 */
  path: string;
  status: GitFileStatus;
  /** 增删行数；二进制文件和未跟踪的文件没有，为 null。 */
  added: number | null;
  deleted: number | null;
};

export type GitStatusView =
  | {
      ok: true;
      /** detached HEAD 时为 null。 */
      branch: string | null;
      /** HEAD 提交的短 hash；还没有提交时为 null。 */
      head: string | null;
      /** 跟踪的远端分支，如 origin/main；没设时为 null。 */
      upstream: string | null;
      ahead: number;
      behind: number;
      /** 按改动量排好序，最多 GIT_FILE_LIMIT 个；总数看 totalFiles。 */
      files: GitFileView[];
      totalFiles: number;
      /** 全部已跟踪文件的增删行数合计。 */
      added: number;
      deleted: number;
    }
  | { ok: false; error: string };

export type SkillView = {
  name: string;
  description: string;
  /** SKILL.md 的绝对路径。右栏点一下就在预览页里打开，看它写了什么。 */
  path: string;
};

/** 最近一次 `pi mcp list` 里这个服务的样子。state 是 pi 的原词：connected、needs-auth、failed、disabled…… */
export type McpServerStatus = {
  state: string;
  /** 连上时服务提供的工具名（不带 mcp__ 前缀）。 */
  tools: string[];
  error?: string;
  checkedAt: string;
};

/** OAuth 登录的进度。waiting 时 url 是授权页网址（pi 已经在系统浏览器里打开，这个给没弹出来时点）。 */
export type McpLoginView = {
  status: 'idle' | 'waiting' | 'done' | 'failed';
  url?: string;
  message?: string;
  error?: string;
};

export type McpServerView = {
  name: string;
  kind: 'stdio' | 'http';
  /** 本地服务是命令行，远程服务是网址。 */
  target: string;
  enabled: boolean;
  exposure: 'direct' | 'deferred' | 'hidden';
  description?: string;
  /** mcp.json 里这一条的原样内容，编辑框用。 */
  raw: unknown;
  /** 配置本身有问题时的原因。 */
  error?: string;
  /** 还没检查过为 null。 */
  status: McpServerStatus | null;
  login: McpLoginView;
};

export type McpListView = {
  servers: McpServerView[];
  /** mcp.json 的路径，界面上告诉用户可以手改。 */
  file: string;
  /** 文件整体读不了（不是合法 JSON）时的原因；这时不允许保存，免得覆盖用户写的内容。 */
  fileError?: string;
  /** pi 检查时报的、没归到某个服务头上的配置错误。 */
  configErrors: string[];
  /** 有一次检查正在跑。 */
  checking: boolean;
};

/** 粘贴导入的结果：新增、整条替换的服务名，以及校验没过被跳过的和原因。 */
export type McpImportResult = {
  added: string[];
  replaced: string[];
  skipped: { name: string; reason: string }[];
};

export type McpContextItem = {
  name: string;
  kind: 'stdio' | 'http';
  /** 这个目录最近一问里实际连上的工具数；Host 启动后还没在这里问过为 null。 */
  tools: number | null;
  /** 最近一次检查的状态，没查过为 null。 */
  state: string | null;
};

export type ScopeContextView = {
  /** 自由对话没有仓库，为 null。 */
  git: GitStatusView | null;
  /**
   * 这个目录最近一次提问时 pi 写进提示词的 skill。
   * Host 这次启动后还没在这里提问过时为 null：列表只认实际加载的结果，不另外扫目录去猜。
   */
  skills: SkillView[] | null;
  /** 这个空间里 Agent 能用的内置工具名。 */
  tools: string[];
  /** 设置里启用的 MCP 服务。没配过为空数组。 */
  mcp: McpContextItem[];
  /** 会话模型的上下文窗口，右栏进度条的分母；pi 的压缩阈值是它减 reserveTokens。 */
  contextWindow: number;
  /** 当前会话每一问都要带上的固定部分各占多少 token。没传会话、会话还没发过请求时为 null。 */
  breakdown: ContextBreakdownView | null;
};

/**
 * 按字符估的 token 数，再按这个会话第一次回复的实际输入等比校准（context-breakdown.ts）。
 * 对话消息不在这里：界面拿最后一次回复的实际用量减去这几项。
 */
export type ContextBreakdownView = {
  /** 小黑的工作说明、回答风格、工作目录，以及项目里的 AGENTS.md。 */
  systemPrompt: number;
  /** 小黑自带工具的名字、说明和参数定义。 */
  tools: number;
  /** MCP 服务的工具定义，加上按需加载用的 tool_search。按需搜索的服务，工具加载前不占。 */
  mcp: number;
  /** skill 清单（名字、说明、路径）；正文用到时才读，算在对话消息里。 */
  skills: number;
  /** 冻结进会话的记忆和使用规则。 */
  memory: number;
};

/**
 * 「上下文详情」的分项，和右栏的分项一一对应。
 * 对话消息不是每一问都固定带的那几项，但它也占上下文，点开能看原文，所以也算一项。
 */
export type ContextPartKey = 'systemPrompt' | 'tools' | 'mcp' | 'skills' | 'memory' | 'messages';

/** 点开一个分项时 Host 从会话记录里现拼的原文。 */
export type ContextSourceView = {
  part: ContextPartKey;
  /** 这一段是什么、数字怎么来的，详情页顶部显示。 */
  note: string;
  /** 给 CodeMirror 决定用哪个语言的解析器。 */
  filename: string;
  text: string;
  /** 超过大小上限，只给了开头。 */
  truncated: boolean;
};

/** allow-always：允许这一次，并把确认卡片上的规则存进命令白名单。 */
export type ApprovalDecision = 'allow' | 'allow-session' | 'allow-always' | 'deny';

/** 确认模式，和 agent-guard.ts 的同名类型一致。manual 改文件和跑命令都问；auto 仓库里改文件不问，命令先经审查；full 只拦含密钥的路径。 */
export type ApprovalMode = 'manual' | 'auto' | 'full';

/** 侧栏会话的分组方式：按仓库、按更新时间、按运行状态。 */
export type SidebarGroupBy = 'workspace' | 'date' | 'status';

/** 对比视图：并排或者行内。 */
export type DiffLayout = 'split' | 'unified';
/** 预览页「变更」：按目录树还是平铺列出。 */
export type ChangesView = 'tree' | 'list';

/** 外观模式：跟着系统走、始终亮色、始终暗色。 */
export type ThemeMode = 'system' | 'light' | 'dark';

/** 暗色用哪一套配色：中性灰（默认），还是薄荷绿的暗色。 */
export type DarkStyle = 'gray' | 'mint';

/** 外观设置：外观模式、暗色风格、三种字体、代码配色、内置浏览器的网页显示比例，以及预览页里记住的两个显示方式。存在 Host 的 ui-prefs.json。 */
export type AppearancePrefs = {
  /** 亮 / 暗 / 跟随系统。 */
  theme: ThemeMode;
  /** 只在暗色下生效。 */
  darkStyle: DarkStyle;
  typography: Typography;
  codeTheme: string;
  diffLayout: DiffLayout;
  changesView: ChangesView;
  /** 对话里浏览器卡片网页内容的缩放倍数（0.5～1.5，默认 0.8）；只影响显示，不影响 AI 读页面和点击。 */
  browserZoom: number;
  /** 侧栏「浏览器」页的缩放倍数（0.5～1.5，默认 1），用户调过就记住。 */
  browserPageZoom: number;
};

/** 「浏览器」页新标签页上的一个快捷入口。 */
export type BrowserShortcut = {
  /** 要打开的地址，只认 http/https。 */
  url: string;
  /** 卡片上显示的名字；空串时显示域名。 */
  title: string;
};

/** 最近打开过的一个网站（按网站去重，同一网站只留最近一次）。 */
export type BrowserVisit = {
  url: string;
  title: string;
  /** 最后一次访问的时刻（毫秒时间戳）。 */
  visitedAt: number;
};

/** 「浏览器」页新标签页的导航数据：固定的快捷入口和最近打开的网站。存在 Host 的 ui-prefs.json。 */
export type BrowserNav = {
  shortcuts: BrowserShortcut[];
  recent: BrowserVisit[];
};

/** 挂在工具卡片上的一次确认。state 是 pending 时显示按钮。 */
export type ApprovalView = {
  id: string;
  title: string;
  /** 工具名；确认比 tool.started 先到时，界面先拿它给占位卡片起个名字。 */
  toolName?: string;
  /** 命令原文、改动预览等。 */
  detail: string;
  /** 风险提示文案。没有 grantLabel 时属于每次单独确认的高危操作（手机上放行要确认码）；有 grantLabel 时只是附带提醒。 */
  risk?: string;
  /** 「本会话不再询问」按钮的文字；没有时不显示这个按钮。有它时手机上点「允许」或它都不用确认码。 */
  grantLabel?: string;
  /** 「以后都允许」预填的白名单规则（bash 才有）；没有时不显示这个按钮。 */
  rule?: string;
  state: 'pending' | ApprovalDecision;
};

/** 命令白名单里的一条，设置页列出来、可以删。pattern 的写法见 agent-guard.ts 的 commandRuleProblem。 */
export type ApprovalRuleView = {
  id: string;
  pattern: string;
  addedAt: string;
};

/** 贴在输入框里的图。data 是不带前缀的 base64，mimeType 形如 image/png。 */
export type ImageAttachment = {
  /** 图片内容，base64。 */
  data: string;
  mimeType: string;
  /** 原始文件名，粘贴时一般没有；显示用。 */
  name?: string;
};

/**
 * 历史消息里一张图的「引用」：不带图片内容，只说有这么一张。读对话带 images=ref 时用它（桌面端和手机都这样），
 * 缩略图和原图各自单独取，见 /api/sessions/:id/images/:itemId/:index。下标就是它在 imageRefs 里的位置。
 */
export type ImageRef = {
  mimeType: string;
  name?: string;
  /** 原图的字节数，界面上写「点开看原图（1.8 MB）」用。 */
  bytes: number;
};

/** 一条记忆的改动。path 是给人看的虚拟路径，如 /memories/global/prefer-pnpm.md。 */
export type MemoryChangeView = {
  op: 'create' | 'update' | 'delete';
  path: string;
  description: string;
};

/** 想记却超过加载预算的一条；没有 budget 的老记录是旧的摘要限制。 */
export type MemoryBlockedView = {
  path: string;
  description: string;
  used: number;
  limit: number;
  budget?: 'always';
};

// ---- 记忆页：夜里整理的提议、性格心情、长期记忆和日记 ----

/** 一条提议的状态。整理完会自动采用（accepted）写入；自动没成功的留在 pending 等主人决定；rejected 不要了（含自动更新后被撤回的）。 */
export type DreamItemState = 'pending' | 'accepted' | 'rejected' | 'covered' | 'superseded';

type DreamItemBase = {
  id: string;
  /** 为什么提这条，一句话。 */
  reason: string;
  /** 用户原话，照抄。 */
  evidence: string[];
  state: DreamItemState;
  decidedAt?: string;
  /** 整理完自动采用、主人没手动点过。 */
  auto?: true;
  /** 自动采用没成功的原因；留成待定，主人在更新记录里能看到。 */
  autoError?: string;
};

/** 长期记忆的提议。merge 是覆盖 name 那条、删掉 remove 里的几条，一起生效。 */
export type DreamMemoryItemView = DreamItemBase & {
  kind: 'memory';
  op: 'save' | 'delete' | 'merge';
  bucket: 'global' | 'project';
  /** 仓库目录名和给人看的仓库名；global 时都是 null。 */
  projectKey: string | null;
  projectName: string | null;
  name: string;
  type?: 'user' | 'feedback' | 'project' | 'reference';
  description?: string;
  content?: string;
  mode?: 'always' | 'on-demand';
  rule?: string;
  aliases?: readonly string[];
  /** 无法根据用户原话判断新旧哪个生效时，不自动采用。 */
  needsReview?: boolean;
  retryRef?: string;
  before: { description: string; content: string; revision?: string; mode?: 'always' | 'on-demand'; rule?: string } | null;
  remove?: { name: string; description: string; content: string; revision?: string }[];
};

export type DreamPersonaItemView = DreamItemBase & {
  kind: 'persona';
  text: string;
  /** 拿来对比的性格：写过就是那一版，没写过是内置的默认那一版。 */
  before: string | null;
  /** before 是内置的默认性格（主人还没写过）：界面上说明一下，写进去时基准是空。 */
  beforeBuiltin?: boolean;
};

export type DreamMoodItemView = DreamItemBase & {
  kind: 'mood';
  /** 写给哪一天（YYYY-MM-DD）。 */
  day: string;
  text: string;
};

export type DreamItemView = DreamMemoryItemView | DreamPersonaItemView | DreamMoodItemView;

/** 一次整理的结果：更新记录里的一期。 */
export type DreamReportView = {
  id: string;
  createdAt: string;
  /** 这批材料的时间范围（ISO）。 */
  from: string;
  to: string;
  /** night 是夜里自己跑的，manual 是记忆页点「现在整理」。 */
  trigger: 'night' | 'manual';
  summary: string;
  /** 看了多少东西：会话数、问数、其中没记上笔记、要重读的问数。 */
  stats: { sessions: number; turns: number; unnoted: number };
  /** 材料太多放不下时的说明，比如哪些回复片段没带上。 */
  notes?: string[];
  items: DreamItemView[];
};

/** 夜里整理现在的状态。 */
export type DreamStatusView = {
  running: boolean;
  /** 整理到哪了：这个时刻之前的对话都看过了。 */
  processedUntil?: string;
  lastRunAt?: string;
  /** 上一次失败的原因和时刻。成功一次就清掉。 */
  lastError?: string;
  lastErrorAt?: string;
};

export type MemoryEntryView = {
  name: string;
  /** 给人看的虚拟路径，如 /memories/global/prefer-pnpm.md。 */
  path: string;
  /** 真实文件路径：点开在预览页看原文用（仓库外的文件）。 */
  file: string;
  type: 'user' | 'feedback' | 'project' | 'reference';
  description: string;
  content: string;
  updated: string;
  mode: 'always' | 'on-demand';
  rule?: string;
  aliases?: readonly string[];
};

/** 上限只计算常驻规则；按需记忆不占常驻预算。 */
export type MemoryUsageView = { entries: number; alwaysEntries: number; alwaysChars: number; alwaysLimit: number };

export type PersonaChangeView = {
  id: string;
  at: string;
  source: 'user' | 'dream' | 'undo';
  before: string | null;
  after: string | null;
};

/** 记忆页一次拿到的全部内容（日记另取）。 */
export type MemoryOverviewView = {
  status: DreamStatusView;
  /** 最近的更新记录，新的在前。 */
  reports: DreamReportView[];
  /** 还没自动更新上、等着看的条数：侧栏按钮上的数字。 */
  pendingCount: number;
  /** 现在生效的性格；builtin 为 true 时是内置的默认那一版，还没自己写过。 */
  persona: { text: string; updated: string; builtin: boolean };
  personaLimit: number;
  personaHistory: PersonaChangeView[];
  /** 最近一次确认的心情；fresh 为 false 时已经淡掉，新会话不带。 */
  mood: { day: string; text: string; updated: string; fresh: boolean } | null;
  global: { entries: MemoryEntryView[]; usage: MemoryUsageView };
  projects: { key: string; name: string; entries: MemoryEntryView[]; usage: MemoryUsageView; latestDiary: string }[];
  /** 自由对话最近一天的日记。 */
  freeLatestDiary: string;
};

export type DiaryDayView = { day: string; lines: string[] };

/** 浏览器卡片上记的一步操作。 */
export type BrowserActionView = {
  /** 给人看的一句话：导航到某页、点击某个元素…… */
  text: string;
  timestamp: number;
  /** 这一步失败了。 */
  error?: boolean;
};

export type TimelineItem =
  | {
      id: string;
      kind: 'user';
      text: string;
      timestamp: number;
      /** 随这条提问一起发出去的图。没图时没有这个字段。 */
      images?: ImageAttachment[];
      /** 读对话带 images=ref 时用它代替 images：只有引用，图片内容另取。和 images 不会同时出现。 */
      imageRefs?: ImageRef[];
      /** 用 `/名字` 手动调用的 skill。这时 text 只是用户写在后面的话，展开进消息的 SKILL.md 正文不给界面。 */
      skill?: string;
      /**
       * 这条提问在会话记录里的条目 id，从这里分叉时指回它。
       * 实时推送的条目还没落盘时可能没有，刷新后加载历史才带上。
       */
      entryId?: string;
      /** 从这个提问分出去的其他会话，加载历史时才带。最新的在前。 */
      forks?: { sessionId: string; title: string }[];
    }
  | {
      /** 上下文压缩之类不属于任何一方的提示。 */
      id: string;
      kind: 'notice';
      text: string;
      timestamp: number;
      tone?: 'info' | 'error';
      /**
       * 上次任务没跑完就退出了：提示后面给「继续」和「忽略」两个按钮：「继续」把这一轮接着做下去，「忽略」只清掉提示、不跑新的一轮。
       * 只在打开会话时那张提示上有，对话里别的提示都没有这个字段。
       */
      continuePrompt?: true;
    }
  | {
      id: string;
      kind: 'assistant';
      text: string;
      /** 模型的思考内容，多个 thinking 块拼在一起；没思考或被隐去时没有这个字段。 */
      thinking?: string;
      timestamp: number;
      /** 从发出请求到这条回复结束的毫秒数；旧记录没有。 */
      durationMs?: number;
      state: 'streaming' | 'complete' | 'error';
      stopReason?: string;
      usage?: UsageView;
      error?: string;
      /**
       * 这条回复在会话记录里的条目 id，从这里分叉时指回它。
       * 实时推送的条目可能还没落盘，刷新后加载历史才有；分叉入口只在带本轮汇总的那条上用。
       */
      entryId?: string;
      /** 从这条回复分出去的其他会话，加载历史时才带。最新的在前。 */
      forks?: { sessionId: string; title: string }[];
    }
  | {
      /**
       * 一问跑完后后台整理记忆写下的改动。不在 pi 的会话记录里，存在记忆目录的 history/<会话 id>.jsonl，
       * 加载历史时按时间插进时间线。id 就是写入记录的 id，撤销时用它。
       */
      id: string;
      kind: 'memory';
      timestamp: number;
      changes: MemoryChangeView[];
      /** 这一问想记但目录满了没记上的。只有它没有 changes 时，界面不显示「撤销」。 */
      blocked?: MemoryBlockedView[];
      failure?: string;
      state: 'saved' | 'undone';
    }
  | {
      id: string;
      kind: 'tool';
      toolCallId: string;
      name: string;
      timestamp: number;
      state: 'running' | 'complete' | 'error';
      args?: unknown;
      output?: string;
      /** edit 成功后 pi 给出的改动 diff。 */
      diff?: string;
      approval?: ApprovalView;
    }
  | {
      /**
       * 对话里的一张浏览器卡片。一个会话同一时刻只有一张：AI 反复导航就更新它，
       * 一轮跑完收成摘要（state: 'done'），下一轮再用浏览器时新开一张。
       */
      id: string;
      kind: 'browser';
      timestamp: number;
      /** 当前地址；刚打开还没来得及导航时是空字符串。 */
      url: string;
      /** 网页标题，卡片自己报上来。 */
      title?: string;
      /** 已经做过的操作，最新的在最后。 */
      actions: BrowserActionView[];
      /** live 显示网页；done 收成一行摘要，点开可以重新加载。 */
      state: 'live' | 'done';
    };

export type HostEvent =
  | { type: 'run.started'; runId: string; sessionId: string }
  /** 第一句提问之后模型起的会话标题，侧栏直接换掉。 */
  | { type: 'session.title'; sessionId: string; title: string }
  /** 运行中的状态提示，比如重试、压缩。 */
  | { type: 'run.status'; text: string }
  | { type: 'notice'; item: Extract<TimelineItem, { kind: 'notice' }> }
  | { type: 'approval.requested'; toolCallId: string; approval: ApprovalView }
  | { type: 'approval.resolved'; toolCallId: string; approvalId: string; decision: ApprovalDecision }
  | { type: 'message.user'; item: Extract<TimelineItem, { kind: 'user' }> }
  | { type: 'message.started'; item: Extract<TimelineItem, { kind: 'assistant' }> }
  | { type: 'message.delta'; messageId: string; delta: string }
  /** 思考内容的增量，和正文分开拼。 */
  | { type: 'message.thinking'; messageId: string; delta: string }
  | {
      type: 'message.completed';
      messageId: string;
      text: string;
      /** 以这里为准，盖掉流式拼出来的思考内容。 */
      thinking?: string;
      durationMs?: number;
      stopReason: string;
      usage: UsageView;
      error?: string;
      /** 这条回复在会话记录里的条目 id，分叉时指回它。pi 在这个事件发出之后才落盘，实际上拿不到，由 message.entry 补上。 */
      entryId?: string;
    }
  /** 回复落盘之后补上它在会话记录里的条目 id（一轮结束时发），分叉入口靠它出现。 */
  | { type: 'message.entry'; messageId: string; entryId: string }
  | {
      type: 'tool.started';
      item: Extract<TimelineItem, { kind: 'tool' }>;
    }
  | {
      type: 'tool.completed';
      toolCallId: string;
      output: string;
      isError: boolean;
      diff?: string;
    }
  /** 跑完时还有几条插话没送到模型，是最后发出的 count 条（插话按发出顺序送达）。在最终结果之前到。 */
  | { type: 'run.unsent'; runId: string; count: number }
  | { type: 'run.completed'; runId: string }
  | { type: 'run.cancelled'; runId: string }
  | {
      type: 'run.failed';
      runId: string;
      error: string;
      /** 被自动停下（防打转、轮数上限），不是真出错：界面在对话末尾给一个「继续」。 */
      resumable?: true;
    };

/** 「浏览器」页的标签里发生的事，主进程推给渲染进程；contentsId 是标签 webview 的 webContents id。 */
export type BrowserTabEvent =
  | { type: 'open-tab'; contentsId: number; url: string }
  | { type: 'ask'; contentsId: number; text: string };

export type DesktopBridge = {
  pickWorkspace(): Promise<string | null>;
  /** 重新打开收起来的浏览器卡片：让主进程把页面加载回来。 */
  loadBrowser(sessionId: string, url: string): Promise<void>;
  /** 对话里的浏览器卡片挂上后，把它的 webContents id 报给主进程：工具调用靠这个找到页面。 */
  registerBrowser(sessionId: string, webContentsId: number): Promise<void>;
  /**
   * 「浏览器」页里的一个标签挂上后报一次：主进程藏掉内嵌标识，并接管它的新窗口请求和右键菜单。
   * 标签不属于任何会话，小黑的浏览器工具碰不到它。
   */
  attachBrowserTab(webContentsId: number): Promise<void>;
  /** 读标签页当前的可见文字（已截断）。只有用户点了「附带页面正文」才会调。 */
  readBrowserTabText(webContentsId: number): Promise<string>;
  /** 标签页里发生的、要渲染进程处理的事：网页想开新窗口、右键选了「问小黑」。返回取消订阅函数。 */
  onBrowserTabEvent(listener: (event: BrowserTabEvent) => void): () => void;
  /** 主进程把应用里想开新窗口的 http(s) 地址转过来：在「浏览器」页开新标签。返回取消订阅函数。 */
  onOpenWebUrl(listener: (url: string) => void): () => void;
  /** 用系统默认浏览器打开一个 http(s) 链接：按住 ⌘ / Ctrl 点应用里的链接时用。 */
  openExternalLink(url: string): Promise<void>;
  /** 当前窗口是不是打包好的应用；开发时的预览（含浏览器预览）返回 false。 */
  isPackaged(): Promise<boolean>;
  /** 划词窗口点「转到小黑」后，主窗口收到预填到输入框的文本。返回取消订阅函数。 */
  onSelectionHandoff(listener: (draft: string) => void): () => void;
  /**
   * 用户点了定时任务的系统通知：要打开的会话 id。窗口已经关了的话，新窗口一订阅就会收到排队的那条。
   * 返回取消订阅函数。
   */
  onOpenSession(listener: (sessionId: string) => void): () => void;
  getSelectionStatus(): Promise<SelectionStatus>;
  updateSelectionSettings(patch: Partial<SelectionSettings>): Promise<SelectionStatus>;
  /** 划词状态变化（启动、等待授权、失败等）时推送。返回取消订阅函数。 */
  onSelectionStatus(listener: (status: SelectionStatus) => void): () => void;
  /** 打开 系统设置 › 隐私与安全性 › 辅助功能（只有 macOS 有这一步）。 */
  openAccessibilitySettings(): Promise<void>;
  /** 在访达里显示持有辅助功能权限的那个应用，方便拖进权限列表（只有 macOS 有这一步）。 */
  revealPermissionApp(): Promise<void>;
  /** 模型设置。API key 只在主进程里解密，这里拿不到明文。 */
  getModelSettings(): Promise<ModelSettingsView>;
  updateModelSettings(patch: ModelSettingsPatch): Promise<ModelSettingsView>;
  /** 在访达里选中这个目录。只接受已存在的绝对路径目录。 */
  revealInFinder(dir: string): Promise<void>;
  /** 把主窗口摆到最前面并聚焦。通知被点开、需要用户回来看时用，比渲染层的 window.focus() 可靠。 */
  focusWindow(): Promise<void>;
  /** 需要用户介入（比如等审批）时让 Dock 图标跳一下，用户不在小黑前面也能注意到。 */
  requestAttention(): Promise<void>;
  /** 有审批在等用户确认：这时候划词浮窗不要再把主窗口藏起来。 */
  setApprovalPending(pending: boolean): Promise<void>;
  /** 应用字号：主窗口整页缩放（0.9～1.25 倍），红绿灯跟着挪。 */
  setZoom(factor: number): Promise<void>;
  /** 对话里浏览器卡片的网页显示比例：只缩网页内容，卡片和窗口不动。 */
  setBrowserZoom(factor: number): Promise<void>;
  /** 侧栏「浏览器」页的网页显示比例：只影响用户自己开的标签，和对话里的卡片分开。 */
  setBrowserPageZoom(factor: number): Promise<void>;
  /**
   * 窗口按钮（最小化 / 最大化还原 / 关闭）。macOS 用系统自己的红绿灯，没有这些。
   * 返回窗口现在是不是最大化：窗口管理器自己也能改（Win+↑、拖到屏幕顶），页面靠它换图标。
   */
  windowControl(action: 'minimize' | 'toggle-maximize' | 'close'): Promise<boolean>;
  /** 窗口现在是不是最大化（启动时就是最大化的窗口，页面还没收到事件时靠它）。 */
  windowMaximized(): Promise<boolean>;
  /** 窗口被最大化 / 还原时主进程推过来。返回取消订阅函数。 */
  onWindowMaximized(listener: (maximized: boolean) => void): () => void;
  /** 外观模式或暗色风格改了：主进程把系统主题（原生控件、窗口底色）切到同一个模式。 */
  setTheme(theme: ThemeMode, darkStyle: DarkStyle): Promise<void>;
  /** 截图状态：开关、快捷键、OCR 引擎。 */
  getCaptureStatus(): Promise<CaptureStatus>;
  updateCaptureSettings(patch: Partial<CaptureSettings>): Promise<CaptureStatus>;
  /** 截图状态变了（开始截图、失败、快捷键被占用）。返回取消订阅函数。 */
  onCaptureStatus(listener: (status: CaptureStatus) => void): () => void;
  /** 现在就截一次图。 */
  startCapture(): Promise<void>;
  /** 截图工具条点「发给小黑」：主窗口收到一张图。返回取消订阅函数。 */
  onCaptureImage(listener: (image: ImageAttachment) => void): () => void;
  /** 开机启动：现在是不是打开着。 */
  getLaunchAtLogin(): Promise<LaunchAtLoginStatus>;
  /** 改开机启动：马上写系统启动项并存进 ui-prefs.json，返回改完的状态。 */
  setLaunchAtLogin(enabled: boolean): Promise<LaunchAtLoginStatus>;
  /** 启动计时：页面把「脚本开始执行 / 首次渲染 / 首批数据到齐」报给主进程，写进启动日志。 */
  markStartup(label: string): void;
  /** 启动失败页：当前失败发生在哪一步、具体原因、Host 日志尾部。 */
  getStartupState(): Promise<StartupStateView>;
  /** 启动失败页：重试启动 Host。成功时主进程会把窗口换成主界面，返回值只在还失败时有用。 */
  retryStartup(): Promise<StartupStateView>;
  /** 启动失败页：重启整个应用。 */
  relaunchApp(): Promise<void>;
  /** 启动失败页：打开日志目录。 */
  openLogsDir(): Promise<void>;
  /** 应用内更新：当前仓库、版本和上次更新结果。 */
  getAppUpdate(): Promise<AppUpdateView>;
  /** 弹系统目录选择器挑仓库路径；取消返回 null。 */
  pickAppUpdateRepo(): Promise<string | null>;
  /** 改仓库路径：校验是 git 仓库后保存，返回新的状态。 */
  setAppUpdateRepo(repoPath: string): Promise<AppUpdateView>;
  /** 强制访问远端检查更新，不修改工作区；手动「检查更新」走这里。 */
  checkAppUpdate(): Promise<AppUpdateCheck>;
  /** 只重算本地与已有远端引用，进入「关于」时用，不访问网络。 */
  checkLocalAppUpdate(): Promise<AppUpdateCheck>;
  /** 每个自然日最多自动 fetch 一次；今天已查过就只重算本地。 */
  checkDailyAppUpdate(): Promise<AppUpdateCheck>;
  /** 关闭左下角的更新提示：记住这次更新状态的签名，状态变了再提示。 */
  dismissAppUpdate(signature: string): Promise<void>;
  /** 拉最新代码、构建并打包，准备安装。过程中用 onAppUpdateProgress 推阶段。 */
  prepareAppUpdate(): Promise<AppUpdatePrepareResult>;
  /** 启动独立安装进程并退出应用；新版本装好后会自动重启。 */
  installAppUpdate(): Promise<void>;
  /** 更新准备过程中的阶段变化。返回取消订阅函数。 */
  onAppUpdateProgress(listener: (event: AppUpdateProgress) => void): () => void;
};

/** 启动失败页要展示的内容。 */
export type StartupStateView = {
  /** 失败发生在哪一步：启动 Agent Host / 运行中退出 / 启动失败。 */
  phase: string;
  /** 具体原因（超时、进程提前退出、Host 自己报的 fatal）。 */
  message: string;
  /** Host 输出的尾部，主进程留的最多 200 行。 */
  logs: string[];
};

/** 开机启动的状态，设置页「通用」分组用。 */
export type LaunchAtLoginStatus = {
  enabled: boolean;
  /** 当前系统支不支持写启动项；Linux 上为 false，开关灰掉。 */
  supported: boolean;
  /** 是不是打包后的应用：开发模式下启动项指向 Electron 和当前项目目录。 */
  packaged: boolean;
};

// ---- 应用更新 ----

/** 上次更新的结果。安装由独立进程收尾，所以写进 app-update.json，下次启动还能看到。 */
export type AppUpdateLastResult = {
  status: 'installed' | 'failed';
  /** 安装成功后所在的提交短号。 */
  commit?: string;
  /** 安装成功后的自动版本号（如 0.1.132）。 */
  version?: string;
  message?: string;
  at: string;
};

/** 设置页「关于」读到的更新状态。 */
export type AppUpdateView = {
  /** 打包好的应用才能替换安装包；开发模式只显示仓库状态。 */
  packaged: boolean;
  /** 当前生效的仓库路径（~ 已展开）。 */
  repoPath: string;
  /** 没设置过时的默认仓库路径（打包版为空，需手动选）。 */
  defaultRepoPath: string;
  /** 仓库存在且是 git 仓库。false 时 repoProblem 说明原因。 */
  repoValid: boolean;
  repoProblem?: string;
  branch?: string;
  head?: string;
  /** 当前正在运行的小黑构建时对应的提交短号（读不到旧构建信息时为空）。 */
  appCommit?: string;
  /** 当前运行构建的自动版本号；老构建的 build-info.json 没有 version 时为空。 */
  appVersion?: string;
  /** 当前运行构建是不是在带未提交改动时打的包。 */
  appDirty?: boolean;
  /** 本地仓库 HEAD 领先当前运行版本的提交数（appCommit 是 HEAD 祖先时算出）。 */
  appBehindLocal?: number;
  /** 当前运行版本和本地 HEAD 不在同一提交线上（比如切了分支、amend 或 rebase 过）。 */
  appDiverged?: boolean;
  /** 本地 HEAD 领先当前运行版本的提交，新的在前，最多 20 条。 */
  appCommits?: AppUpdateCommit[];
  /** 本地工作区是否有未提交改动（只读本地 git，打开设置页立刻可见）。 */
  dirty?: boolean;
  dirtyFiles?: number;
  /** 工作区未提交改动的指纹（见 worktree-hash.ts）；工作区干净时为空。 */
  worktreeHash?: string;
  /** 工作区改动和当前运行构建打包时的指纹一致：改动已经在运行版本里，不用重新打包。 */
  worktreeSameAsBuild?: boolean;
  lastUpdate?: AppUpdateLastResult;
  /** 打包版会替换到这个位置。 */
  installPath: string;
};

export type AppUpdateCommit = { sha: string; subject: string };

/** 一次「检查更新」的结果。 */
export type AppUpdateCheck = {
  repoPath: string;
  branch: string;
  head: string;
  /** 跟踪的远端分支，如 origin/main。 */
  upstream: string;
  /** 远端有、本地还没有的提交数。 */
  behind: number;
  /** 本地有、远端还没有的提交数。 */
  ahead: number;
  /** 远端新提交，新的在前，最多 20 条。 */
  commits: AppUpdateCommit[];
  /** 当前正在运行的小黑构建时对应的提交短号。 */
  appCommit?: string;
  /** 当前运行构建的自动版本号。 */
  appVersion?: string;
  /** 当前运行构建是否包含未提交改动。 */
  appDirty?: boolean;
  /** 按这次检查的目标算出的自动版本号；有远端更新时按变基后的提交数估算。 */
  targetVersion?: string;
  /** 本地仓库 HEAD 领先当前运行版本的提交数。 */
  appBehindLocal?: number;
  /** 远端 upstream 领先当前运行版本的提交数。 */
  appBehindUpstream?: number;
  /** 当前运行版本和本地 HEAD 不在同一提交线上。 */
  appDiverged?: boolean;
  /** 领先当前运行版本的提交，新的在前，最多 20 条。 */
  appCommits?: AppUpdateCommit[];
  /** 仓库里有没有未提交的改动；有也可以直接更新（自动暂存、恢复并一起打包）。 */
  dirty: boolean;
  dirtyFiles: number;
  /** 工作区未提交改动的指纹（见 worktree-hash.ts）；工作区干净时为空。 */
  worktreeHash?: string;
  /** 工作区改动和当前运行构建打包时的指纹一致：改动已经在运行版本里，不用重新打包。 */
  worktreeSameAsBuild?: boolean;
  /** 这次更新状态的稳定签名；关闭提示后按它记住，状态变了签名跟着变，会重新提示。 */
  signature: string;
  /** 这次更新提示已经被用户关闭过（签名和关闭时一致）。 */
  dismissed?: boolean;
  /** 本地状态本次重算的时间。 */
  checkedAt: string;
  /** 当前仓库和上游最后一次成功 fetch 的时间；今天还没查过时可能更早或为空。 */
  remoteCheckedAt?: string;
};

export type AppUpdatePhase = 'stash' | 'pull' | 'restore' | 'deps' | 'build' | 'pack' | 'install';

export type AppUpdatePhaseState = 'running' | 'done' | 'skipped' | 'failed';

/** 更新准备过程中的一条阶段事件，主进程推给设置页。 */
export type AppUpdateProgress = {
  phase: AppUpdatePhase;
  state: AppUpdatePhaseState;
  /** 这个阶段的补充说明（例如拉了几个提交、跳过依赖的原因）。 */
  detail?: string;
  error?: string;
};

export type AppUpdatePrepareResult = {
  /** 拉取后所在的提交短号。 */
  commit: string;
  /** 这次拉下来的提交数。 */
  pulled: number;
  /** 打包出来的 .app 路径，安装时替换到 installPath。 */
  builtApp: string;
  /** 这次打出来的自动版本号（从新代码的 package.json 和提交数算）。 */
  version?: string;
};

// ---- 模型设置 ----
// 模型都写成「来源/模型 id」，如 magpie/auto/deepseek-v4.1-flash、anthropic/claude-opus-5-5、custom-1/gpt-6.2-sol。

/** 来源类型：内置厂商预设，或自定义来源（含预置的 Magpie）。 */
export type ProviderKind = 'preset' | 'custom';

/** 一个模型来源的连接设置和界面展示信息。 */
export type ProviderSettingsView = {
  id: ProviderId;
  kind: ProviderKind;
  name: string;
  api: ProviderApi;
  baseUrl: string;
  /** 内置预设的默认地址；自定义来源为空。 */
  defaultBaseUrl: string;
  /** 当前生效的 API key 来自设置、来自环境变量，还是没有。 */
  apiKeySource: 'settings' | 'env' | 'none';
  /** key 末 4 位，便于确认填的是哪一个；没有 key 时为空。 */
  apiKeyHint: string;
  /** 地址和 Key 都填了才算配置好。 */
  configured: boolean;
  keyPlaceholder: string;
  consoleUrl?: string;
  note?: string;
};

export type ModelSettingsView = {
  providers: ProviderSettingsView[];
  model: string;
  quickModel: string;
  maxTokens: number;
  /** 每个模型记住的上下文上限（token 数），键是「来源/模型 id」；0 表示不限，跟随模型窗口。没记过的不在表里。 */
  contextLimits: Record<string, number>;
  /** 每个模型记住的思考强度，键是「来源/模型 id」。没记过的模型用 defaultEffortFor。 */
  efforts: Record<string, EffortLevel>;
  /** 勾选过的模型，输入框和设置里的下拉只列这些。 */
  enabledModels: string[];
  /** 回答风格。preset 是当前选的预设，texts 是改过的预设文案。 */
  style: StyleSettings;
  maxTokensRange: { min: number; max: number };
  packaged: boolean;
};

/**
 * 字段缺省表示不改。apiKey 传空字符串表示清除设置里保存的 key；baseUrl 传空字符串表示恢复默认地址（预设）
 * 或清空地址（自定义来源）；name / api 只能改自定义来源。
 */
export type ProviderSettingsPatch = {
  baseUrl?: string;
  apiKey?: string;
  name?: string;
  api?: ProviderApi;
};

/** 新增自定义来源时的初始字段，缺省的用默认值。 */
export type CustomProviderDraft = {
  name?: string;
  api?: ProviderApi;
  baseUrl?: string;
  apiKey?: string;
};

export type ModelSettingsPatch = {
  providers?: Record<string, ProviderSettingsPatch>;
  /** 增删自定义来源（id 由主进程生成，名字、协议、地址、Key 走 providers 或 add）。 */
  customProviders?: {
    add?: CustomProviderDraft;
    remove?: string;
  };
  model?: string;
  quickModel?: string;
  maxTokens?: number;
  /** 只改给出的模型，其他模型记住的上限不动；0 表示取消这个模型的上限。 */
  contextLimits?: Record<string, number>;
  /** 只改给出的模型，其他模型记住的档位不动。 */
  efforts?: Record<string, EffortLevel>;
  enabledModels?: string[];
  /** 整个回答风格替换掉；不传表示不改。 */
  style?: StyleSettings;
};

/** Agent Host 从各来源拉到的模型。 */
export type ProviderCatalogView = {
  provider: ProviderId;
  name: string;
  api: ProviderApi;
  /** 地址和 Key 都填了才去拉列表；没配置的来源只回一条空列表。 */
  configured: boolean;
  /** ratio 是模型倍率（如 0.08X），来源没给时没有。 */
  models: { ref: string; id: string; name: string; ratio?: string }[];
  /** 连不上或接口报错时的原因；有它时 models 为空。 */
  error?: string;
};

export type ModelCatalogView = { providers: ProviderCatalogView[] };

export type SelectionSettings = {
  /** 划词工具栏总开关。 */
  enabled: boolean;
  /** 无障碍接口读不到时模拟 ⌘C / Ctrl+C 取词。会动剪贴板，默认关。 */
  clipboardFallback: boolean;
  /** 鼠标停在工具栏的翻译图标上就自动开始翻译，不用点。 */
  hoverTranslate: boolean;
};

export type SelectionState =
  | 'unsupported'
  | 'off'
  | 'loading'
  | 'waiting-permission'
  | 'running'
  | 'failed';

export type SelectionStatus = SelectionSettings & {
  state: SelectionState;
  /** 当前进程有没有取词权限。Windows 不需要授权，恒为 true。 */
  trusted: boolean;
  error?: string;
  /**
   * 辅助功能列表里该打开的应用名（只有 macOS 有这一步）。打包后就是小黑；开发模式下是启动小黑的那个应用
   * （从进程链往上找最外层的 .app，比如 Claude、iTerm、Electron）。
   */
  permissionApp: string;
  packaged: boolean;
};

// ---- 划词工具栏 ----

export type QuickAction = 'translate' | 'explain' | 'ask' | 'page';

export type QuickTurn = { question: string; answer: string };

export type QuickRequest = {
  action: QuickAction;
  /** 用户选中的文字。action 为 page 时可以是空串：没选文字就是围绕整个页面提问。 */
  text: string;
  /** action 为 page 时必填：用户正在看的网页。地址已去掉查询串和 # 后面的部分。 */
  page?: { url: string; title: string };
  /** 选中文字所在的应用名，作为领域提示。 */
  source?: string;
  /** 选中文字所在窗口的标题（文档名、网页标题），只在 action 为 explain 时用。 */
  windowTitle?: string;
  /**
   * 选中文字所在的那块内容（整条消息、单个代码块），只在 action 为 explain 或 ask 时用；
   * action 为 page 时是页面正文节选。
   * 应用内划词时带上，让模型知道这句在上下文里指什么；外部划词没有这块信息。
   */
  context?: string;
  /** action 为 ask 或 page 时必填。 */
  question?: string;
  /** 划词窗口里之前的问答，最早的在前。 */
  history?: QuickTurn[];
};

export type QuickEvent =
  /** 模型开始思考（还没出正文），前端据此给出明确反馈。 */
  | { type: 'thinking' }
  | { type: 'delta'; text: string }
  | {
      type: 'done';
      model: string;
      stopReason: string;
      /** 从发出请求到第一个正文 token 的毫秒数；没有正文时为 null。 */
      firstTokenMs: number | null;
      totalMs: number;
      /** 模型是否输出了 thinking 块，用来观察关 thinking 是否生效。 */
      thinking: boolean;
    }
  | { type: 'error'; error: string };

/** 主进程推给划词窗口的一次选词。 */
export type SelectionPayload = {
  id: number;
  text: string;
  source: string;
  /** 这次选词时「悬停翻译」开关的状态。 */
  hoverTranslate: boolean;
  /** 选中文字所在窗口的标题，主进程稍后异步补上，拿不到就没有。 */
  windowTitle?: string;
};

/** 主进程补发给划词窗口的上下文：选中文字所在窗口的标题。 */
export type SelectionContext = {
  id: number;
  windowTitle: string;
};

export type SelectionStage = 'toolbar' | 'card';

/** 划词窗口的 preload 暴露的能力。 */
export type SelectionBridge = {
  onShow(listener: (payload: SelectionPayload) => void): () => void;
  /** 选中文字所在窗口的标题异步拿到了。 */
  onContext(listener: (context: SelectionContext) => void): () => void;
  /** 主进程因为外部点击等原因收起了窗口。 */
  onHidden(listener: () => void): () => void;
  /** 按内容大小调整窗口。 */
  resize(width: number, height: number): void;
  /** 进入可输入状态（追问时需要键盘焦点）。 */
  setInteractive(interactive: boolean): void;
  hide(): void;
  copy(text: string): void;
  openInMain(draft: string): void;
  /** 前端关键动作/请求结果上报给主进程，写进 logs/selection.log。 */
  log(message: string): void;
};

// ---- 截图 ----

/** OCR 用哪个引擎。 */
export type CaptureOcrEngine = 'auto' | 'paddle' | 'windows';

export type CaptureSettings = {
  /** 截图总开关。关掉后不注册全局快捷键。 */
  enabled: boolean;
  /** 全局快捷键，Electron accelerator 写法，如 CommandOrControl+Shift+A。 */
  shortcut: string;
  /** 抓屏前把小黑自己的窗口藏起来，截完再放回去。 */
  hideSelf: boolean;
  /** 鼠标移动时自动识别窗口和窗口里的控件。 */
  snap: boolean;
  /** OCR 引擎：auto 先用 PP-OCR，失败了回退系统自带的 OCR。 */
  ocrEngine: CaptureOcrEngine;
};

export type CaptureState = 'unsupported' | 'off' | 'ready' | 'capturing' | 'failed';

export type CaptureStatus = CaptureSettings & {
  state: CaptureState;
  /** 全局快捷键有没有注册上；被别的应用占用时为 false。 */
  shortcutRegistered: boolean;
  /** 现在实际能用的 OCR 引擎；都不可用时是 none。 */
  ocr: 'paddle' | 'windows' | 'none';
  error?: string;
};

/** 一块区域，单位是所在屏幕的 CSS 像素。 */
export type CaptureRect = { x: number; y: number; width: number; height: number };

/** 选区里画的一个红框：坐标相对选区左上角，单位是 CSS 像素。 */
export type CaptureShape = { x: number; y: number; width: number; height: number };

/** 标注红框的描边粗细（CSS 像素）。浮层里画和主进程合成用的是同一个值。 */
export const CAPTURE_MARK_STROKE = 2;

export type CaptureCandidateKind = 'panel' | 'window' | 'screen';

export type CaptureCandidate = {
  rect: CaptureRect;
  kind: CaptureCandidateKind;
  /** 控件名或窗口标题，只用来在提示里显示。 */
  label?: string;
};

export type CaptureFrame = {
  displayId: number;
  /** 浮层窗口（CSS 像素）的大小。 */
  width: number;
  height: number;
  /** 屏幕缩放倍数：CSS 像素 × scaleFactor = 截图里的物理像素。 */
  scaleFactor: number;
  /** 冻结画面的 PNG，物理像素。 */
  png: Uint8Array;
};

export type CaptureAction = 'copy' | 'save' | 'pin' | 'ocr' | 'send';

export type CaptureOcrLine = { text: string; score: number };

export type CaptureOcrResult = {
  engine: 'paddle' | 'windows';
  text: string;
  lines: CaptureOcrLine[];
  /** 识别花了多久（毫秒）。 */
  ms: number;
};

export type CaptureCommitResult = { ok: boolean; message?: string; path?: string };

/** 截图浮层（capture.html）能用到的能力。 */
export type CaptureBridge = {
  /** 拿冻结画面。浮层建好后的第一件事。 */
  frame(): Promise<CaptureFrame>;
  /** 鼠标在哪：主进程回一份候选区域（从最小的控件到整屏）。 */
  hit(x: number, y: number, seq: number): void;
  onCandidates(listener: (payload: { seq: number; list: CaptureCandidate[] }) => void): () => void;
  /** 选好了：按动作处理这一块，shapes 是画在选区里的红框。OCR 的结果通过 onOcr 回来。 */
  commit(action: CaptureAction, rect: CaptureRect, shapes: CaptureShape[]): Promise<CaptureCommitResult>;
  onOcr(listener: (payload: { ok: boolean; result?: CaptureOcrResult; error?: string }) => void): () => void;
  copy(text: string): void;
  /** 把 OCR 结果贴成便签。 */
  pinText(text: string): void;
  /** 把 OCR 结果发给小黑。 */
  sendText(text: string): void;
  cancel(): void;
};

// ---- 贴图 / 便签 ----

export type PinInit = {
  id: number;
  kind: 'image' | 'note';
  /** 图片贴图的内容。 */
  png?: Uint8Array;
  /** 便签的初始文字。 */
  text?: string;
  /** 图片的原始物理像素大小：滚轮放大到 1:1 就停在这。 */
  naturalWidth?: number;
  naturalHeight?: number;
  opacity: number;
  onTop: boolean;
};

/** 贴图窗口（pin.html）能用到的能力。 */
export type PinBridge = {
  init(): Promise<PinInit>;
  /** 拖动：按屏幕坐标的增量挪窗口。 */
  moveBy(dx: number, dy: number): void;
  /** 拖右下角：按增量改窗口大小。 */
  resizeBy(dx: number, dy: number): void;
  /** 滚轮缩放：factor 大于 1 放大。 */
  zoom(factor: number): void;
  setOnTop(onTop: boolean): void;
  setOpacity(opacity: number): void;
  copy(): Promise<boolean>;
  save(): Promise<string | null>;
  ocr(): void;
  onOcr(listener: (payload: { ok: boolean; text?: string; error?: string }) => void): () => void;
  /** 便签里的文字改了。 */
  setText(text: string): void;
  close(): void;
};
