// 指挥官：把任务派给 worker（小黑 / Claude Code / Codex），盯进度、收结果、管确认。
//
// 任务存在 <数据目录>/commander/tasks.json。小黑任务复用现有的会话运行（由 server.ts 通过 host 传进来），
// 三个本机 CLI 直接 spawn，读它们的 stream-json / JSONL 输出。任务状态一变就通知订阅者（指挥官的 SSE）。
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { HttpError } from './http-utils.ts';
import type {
  ApprovalDecision,
  CommanderAgentId,
  CommanderAgentView,
  CommanderPermission,
  CommanderTaskChange,
  CommanderTaskEvent,
  CommanderTaskEventLevel,
  CommanderTaskReceipt,
  CommanderTaskStatus,
  CommanderTaskView,
  CommanderMergeView,
  CommanderTodayUsageView,
  CommanderView,
  HostEvent,
  WorkspaceView,
} from './protocol.ts';
import {
  CommanderUsageTracker,
  addCliUsage,
  emptyTodayUsage,
  finalizeTaskUsage,
  type CliUsage,
  type CliUsageEvent,
} from './commander-usage.ts';
import type { CatalogStore } from './catalog.ts';
import { COMMANDER_SESSION_ID } from './catalog.ts';
import {
  DEFAULT_DISPATCH_MODELS,
  dispatchModelOf,
  memberNameOf,
  membersOfKind,
  parseMemberId,
  pickIdleMember,
  squadMembers,
  squadOf,
  type CommanderDispatchModels,
} from './commander-squad.ts';

const execFileAsync = promisify(execFile);

/** 指挥官对话所在的会话 id（catalog.ensureCommanderSession 建的）。 */
export { COMMANDER_SESSION_ID };

/** 一个 worker 的能力画像：名字 + 一句话擅长什么。提示词、工具描述和界面小字都从这儿生成。 */
export type CommanderAgentProfile = {
  id: CommanderAgentId;
  name: string;
  /** 一句话擅长：什么活派给它。 */
  profile: string;
};

export const COMMANDER_AGENTS: CommanderAgentProfile[] = [
  { id: 'xiaohei', name: '小黑', profile: '应用内新开会话，有记忆、浏览器，会话能在侧栏打开；不确定仓库时先判断' },
  { id: 'claude', name: 'Claude Code', profile: '大改动、多文件重构、架构' },
  { id: 'codex', name: 'Codex', profile: '独立实现、第二意见、只读 review' },
];

/** 「xiaohei（小黑，…）、claude（Claude Code，…）」：提示词和工具描述共用的 worker 说明。 */
function agentRoster(agents: readonly CommanderAgentProfile[] = COMMANDER_AGENTS): string {
  return agents.map((agent) => `${agent.id}（${agent.name}，${agent.profile}）`).join('、');
}

/**
 * 当前队伍的花名册（提示词和工具描述共用）：只列入队的成员，带 memberId 和显示名。
 * 单人队显示原名（小黑），同角色多人显示「小黑 2」。
 */
function squadRoster(squad: readonly string[], withProfile = true): string {
  const profiles = new Map(COMMANDER_AGENTS.map((agent) => [agent.id, agent.profile]));
  return squadMembers(squad)
    .map((member) => {
      const profile = withProfile ? profiles.get(member.kind) : undefined;
      return profile ? `${member.id}（${member.name}，${profile}）` : `${member.id}（${member.name}）`;
    })
    .join('、');
}

/** 任务卡 / 工具回执里的 worker 名：派到具体成员时带上成员显示名和 id。 */
function workerLabel(task: CommanderTaskView, squad?: readonly string[]): string {
  const base = AGENT_NAMES[task.agent];
  if (!task.memberId) return base;
  const name = (squad ? memberNameOf(squad, task.memberId) : undefined) ?? task.memberId;
  return `${name}（${task.memberId}）`;
}

const AGENT_IDS = COMMANDER_AGENTS.map((agent) => agent.id);
const AGENT_NAMES = Object.fromEntries(COMMANDER_AGENTS.map((agent) => [agent.id, agent.name])) as Record<CommanderAgentId, string>;
const PERMISSIONS: CommanderPermission[] = ['readonly', 'auto', 'full'];
/** 进度时间线最多留这么多条，只留最近的。 */
const MAX_EVENTS = 60;
/** 一条进度文字最长多少字。 */
const MAX_EVENT_CHARS = 200;
/** 每个任务一个目录（<数据目录>/commander/tasks/<taskId>/），里面放这三份文件。 */
const BRIEF_FILE = 'BRIEF.md';
const RECEIPT_FILE = 'RECEIPT.json';
/** 里程碑事件日志：每条里程碑追加一行 JSON（seq / id / taskId / at / level / text）。 */
const EVENTS_FILE = 'events.jsonl';
/** 沙箱只允许写工作目录时，worker 把交付单写到这里，读完挪进任务目录并删掉。 */
const FALLBACK_RECEIPT_FILE = '.commander-receipt.json';

const PERMISSION_LABEL: Record<CommanderPermission, string> = {
  readonly: '只读（不改文件）',
  auto: '自动（改文件直接改、命令先审）',
  full: '全自动（除密钥和 .git 外都不问）',
};

/** 写 BRIEF 时需要的任务上下文：工作目录在哪、有没有独立 worktree。 */
export type CommanderBriefContext = {
  /** 任务目录：<数据目录>/commander/tasks/<taskId>/。 */
  taskDir: string;
  /** 任务的工作目录（worktree 时是 worktree 的路径）。 */
  cwd: string;
  workspaceName?: string;
  workspacePath?: string;
  /** 独立 worktree 的分支名（有就是独立 worktree）。 */
  worktreeBranch?: string;
};

export type CommanderRunOutcome = {
  status: 'completed' | 'failed' | 'cancelled';
  reply?: string;
  error?: string;
};

/** 指挥官要用的宿主能力：跑小黑任务、取消运行、回答确认、任务完成后回传结果。由 server.ts 实现。 */
export type CommanderHost = {
  runXiaohei(args: {
    sessionId: string;
    workspace: WorkspaceView | undefined;
    goal: string;
    permission: CommanderPermission;
    onEvent: (event: HostEvent) => void;
  }): Promise<CommanderRunOutcome>;
  cancelRun(runId: string): void;
  answerApproval(runId: string, approvalId: string, decision: ApprovalDecision, rule?: string): Promise<void>;
  /**
   * 一批任务（同一轮派出的）都结束后告诉发起派单的会话，把结果一次性带回对话；
   * 单独派出的任务就是长度 1 的一批。
   */
  tasksFinished?: (tasks: CommanderTaskView[]) => void;
  /**
   * 任务出现 need_user 级别的里程碑（卡住 / 等用户拍板）时立刻告诉发起派单的会话；
   * info 级别的里程碑不走这里（只落盘、只推右栏）。
   */
  taskNeedsUser?: (task: CommanderTaskView, event: CommanderTaskEvent) => void;
};

export type CommanderOptions = {
  dataDir: string;
  catalog: CatalogStore;
  host: CommanderHost;
  /** 找外部 CLI 用的环境变量；测试里可替换。 */
  env?: NodeJS.ProcessEnv;
};

export type CreateCommanderTaskInput = {
  title?: string;
  goal: string;
  agent: CommanderAgentId;
  /** 队伍里指定哪个成员（memberId，如 xiaohei-2）；不写就自动派给该类最空闲的成员。 */
  memberId?: string;
  workspaceId?: string | null;
  permission?: CommanderPermission;
  worktree?: boolean;
  /** 发起派单的会话：任务跑完后把结果发回那个会话。 */
  originSessionId?: string;
  /** 同一轮里派出的任务共用的批次 id（一轮的 runId）：都结束后一起回传。 */
  batchId?: string;
};

export type CommanderFollowupInput = {
  /** 要接着聊的已结束任务。 */
  taskId: string;
  /** 这一轮接着说的话，原样发给 worker。 */
  message: string;
  title?: string;
  /** 发起续聊的会话：续聊任务跑完后把结果发回那个会话。 */
  originSessionId?: string;
  /** 发起续聊这一轮的 runId（同一轮里的任务结果合并回传）。 */
  batchId?: string;
};

type CommanderData = { version: 1; tasks: CommanderTaskView[] };

/** 外部 CLI 单次尝试的结果：sawWork 表示这次尝试已经开始干活（出了文字或工具调用）。 */
type CliAttemptOutcome =
  | { status: 'done'; result: string; sawWork: boolean }
  | { status: 'failed'; error: string; sawWork: boolean }
  | { status: 'cancelled'; sawWork: boolean };

type ActiveRun = {
  taskId: string;
  abort: AbortController;
  /** 小黑任务的运行 id（收到 run.started 后填）。 */
  runId?: string;
  /** 外部 CLI 的子进程。 */
  child?: ChildProcess;
  /** 任务的工作目录（worktree 时是 worktree 的路径）。 */
  cwd?: string;
  /** 取消外部进程：先 SIGTERM，不走就 SIGKILL。 */
  kill?: () => void;
  /** 外部 CLI 已解析到的用量（同一任务续聊重试时把各次加起来），收尾时写到任务上。 */
  usage?: CliUsage;
};

export class Commander {
  readonly #file: string;
  readonly #tasksDir: string;
  readonly #scratch: string;
  /** 已经写过 BRIEF 的任务：上下文留着，同批后来又有新任务时好重写同批列表。 */
  #briefContexts = new Map<string, CommanderBriefContext>();
  /** BRIEF 的写盘串行做：后派的刷新刷新不会跟先跑的写盘抢。 */
  #briefChain: Promise<unknown> = Promise.resolve();
  #tasks: CommanderTaskView[] = [];
  #agents: CommanderAgentView[] = [];
  #runs = new Map<string, ActiveRun>();
  #listeners = new Set<(view: CommanderView) => void>();
  #chain: Promise<void> = Promise.resolve();
  #closed = false;
  /** events.jsonl 的追加串行做：多个任务同时出里程碑时不会交错写坏一行。 */
  #eventChain: Promise<unknown> = Promise.resolve();
  /** 每个任务已经用到的最大里程碑序号：重启后接着 events.jsonl 里已有的往下编，不重号。 */
  #eventSeqs = new Map<string, number>();
  /** 已经唤醒过指挥官的 need_user 里程碑（按事件幂等 id）：同一个只叫一次。 */
  #notifiedMilestones = new Set<string>();
  /** 这一轮已经收尾的批次：收尾后这一批不会再来新任务了。 */
  #closedBatches = new Set<string>();
  /** 已经回传过的批次（或单任务）：同一个只回传一次。 */
  #notifiedBatches = new Set<string>();
  /** 同一条续聊链（根任务）的续聊排队串行，避免两个 resume 同时打到一个会话。 */
  #threadChains = new Map<string, Promise<void>>();
  /** 合回排队串行：两个任务一起合回同一个仓库时不会抢 git 索引锁。 */
  #mergeChain: Promise<void> = Promise.resolve();
  /** 今日用量收集器：增量扫指挥官和任务的会话文件。 */
  readonly #usageTracker: CommanderUsageTracker;
  /** 最近一次算出的今日用量（view() 直接给这个）。 */
  #todayUsage: CommanderTodayUsageView;
  /** 正在算的用量刷新：同时只跑一次，期间又要刷新就完了再跑一次。 */
  #usageRefresh: Promise<void> | undefined;
  #usageRefreshQueued = false;

  constructor(private readonly options: CommanderOptions) {
    this.#file = path.join(options.dataDir, 'commander', 'tasks.json');
    this.#tasksDir = path.join(options.dataDir, 'commander', 'tasks');
    this.#scratch = path.join(options.dataDir, 'commander', 'scratch');
    this.#usageTracker = new CommanderUsageTracker(options.dataDir);
    this.#todayUsage = emptyTodayUsage(AGENT_IDS, new Date());
  }

  /** 读任务文件，把上次没跑完的任务标成失败，检测四个 worker 能不能用。 */
  async init(): Promise<void> {
    await mkdir(this.#scratch, { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.#file, 'utf8')) as Partial<CommanderData>;
      if (parsed.version === 1 && Array.isArray(parsed.tasks)) {
        this.#tasks = parsed.tasks.filter(isTaskView).map((task) => ({ ...task, events: normalizeTaskEvents(task.id, task.events) }));
      }
    } catch {
      // 第一次用、或者文件坏了：当空的重来，不挡启动。
    }
    // 上次退出时还没跑完的：小黑已经重启，运行没了，标成失败让用户能看到。
    let interrupted = false;
    for (const task of this.#tasks) {
      if (task.status === 'queued' || task.status === 'running' || task.status === 'gate') {
        task.status = 'failed';
        task.error = '小黑上次退出时这个任务还没跑完';
        task.endedAt = task.endedAt ?? new Date().toISOString();
        delete task.approval;
        // worktree 还在的话保留下来等合回。
        if (task.worktreeBranch && !task.merge) task.merge = { status: 'pending' };
        task.updatedAt = new Date().toISOString();
        interrupted = true;
      }
    }
    if (interrupted) this.#save();
    // 序号取内存时间线和 events.jsonl 里较大的那个：就算崩溃时日志比 tasks.json 多写了一条，也不会重号。
    for (const task of this.#tasks) {
      const inMemory = task.events.reduce((max, event) => Math.max(max, event.seq), 0);
      const inLog = await lastLoggedEventSeq(this.#taskDir(task.id));
      this.#eventSeqs.set(task.id, Math.max(inMemory, inLog));
    }
    this.#agents = detectAgents(this.options.env ?? process.env);
    // 手动把 worktree 改动同步进主仓库之后，任务还挂着「待合回」：启动时对一下账，直接标成已合回。
    await this.#reconcileSyncedMerges();
    await this.refreshUsage();
  }

  /** 给界面和工具的当前视图：任务（新的在前）+ worker 列表 + 指挥官会话 id + 今日用量。 */
  view(): CommanderView {
    return {
      tasks: this.#tasks.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      agents: this.#agents,
      sessionId: COMMANDER_SESSION_ID,
      usage: this.#todayUsage,
    };
  }

  /**
   * 重算今日用量（本地日期 0:00 起）。会话文件是增量扫的，重复调用只读新追加的部分。
   * 算出来有变化就推给订阅者（SSE）；同时只跑一次，期间再调用会在这一轮完了后补跑一次。
   */
  refreshUsage(): Promise<void> {
    if (this.#usageRefresh) {
      this.#usageRefreshQueued = true;
      return this.#usageRefresh;
    }
    this.#usageRefresh = this.#runUsageRefresh().finally(() => {
      this.#usageRefresh = undefined;
      if (this.#usageRefreshQueued) {
        this.#usageRefreshQueued = false;
        void this.refreshUsage();
      }
    });
    return this.#usageRefresh;
  }

  async #runUsageRefresh(): Promise<void> {
    let next: CommanderTodayUsageView;
    try {
      // 指挥官对话可能有多个子会话（老的固定会话 + 新建的）：自己的用量把所有指挥官会话加起来。
      const sessions = await this.options.catalog.listSessions();
      const commanderSessionIds = sessions.filter((item) => item.commander).map((item) => item.id);
      if (commanderSessionIds.length === 0) commanderSessionIds.push(COMMANDER_SESSION_ID);
      next = await this.#usageTracker.collect({
        tasks: this.#tasks,
        commanderSessionIds,
        agents: AGENT_IDS,
      });
    } catch (error) {
      console.warn(`[commander] 今日用量没算出来：${errorText(error)}`);
      return;
    }
    if (JSON.stringify(next) === JSON.stringify(this.#todayUsage)) return;
    this.#todayUsage = next;
    this.#emit();
  }

  list(): CommanderTaskView[] {
    return this.view().tasks;
  }

  get(taskId: string): CommanderTaskView | undefined {
    return this.#tasks.find((task) => task.id === taskId);
  }

  /** 任务变了就调 listener（指挥官的 SSE 连接）。返回退订函数。 */
  subscribe(listener: (view: CommanderView) => void): () => void {
    this.#listeners.add(listener);
    void this.refreshUsage();
    return () => this.#listeners.delete(listener);
  }

  async create(input: CreateCommanderTaskInput): Promise<CommanderTaskView> {
    const goal = (input.goal ?? '').trim();
    if (!goal) throw new HttpError(400, '任务目标不能为空');
    if (goal.length > 12_000) throw new HttpError(400, '任务目标超过 12000 字');
    const agent = input.agent;
    if (!AGENT_IDS.includes(agent)) throw new HttpError(400, '没有这个 Agent');
    // 队伍：从指挥官会话派单时按那个会话的队伍落到具体成员（指定了就用指定的，没指定派给最空闲的）。
    // 普通会话 @ 派单没有队伍，不记 memberId。
    const originSession = input.originSessionId ? await this.options.catalog.getSession(input.originSessionId) : undefined;
    const squad = originSession?.commander === true ? squadOf(originSession.commanderSquad) : undefined;
    // 派单模型：从指挥官会话的配置里按角色取（没配 / 普通会话 @ 派单都是该角色的默认 auto），快照到任务上。
    const dispatchModels: CommanderDispatchModels | undefined = originSession?.commander === true ? originSession.commanderModels : undefined;
    const model = dispatchModelOf(dispatchModels, agent);
    let memberId: string | undefined;
    if (input.memberId !== undefined && input.memberId !== '') {
      const parsed = parseMemberId(input.memberId);
      if (!parsed) throw new HttpError(400, `没有这个队伍成员：${input.memberId}`);
      if (parsed.kind !== agent) {
        throw new HttpError(400, `成员 ${input.memberId} 是 ${AGENT_NAMES[parsed.kind]}，不是 ${AGENT_NAMES[agent]}`);
      }
      if (squad && !squad.includes(parsed.id)) {
        throw new HttpError(400, `成员 ${parsed.id} 不在当前队伍里，先调整队伍再加人`);
      }
      memberId = parsed.id;
    } else if (squad) {
      if (membersOfKind(squad, agent).length === 0) {
        throw new HttpError(400, `当前队伍里没有 ${AGENT_NAMES[agent]}：先调整队伍，或者改派别的角色`);
      }
      const active = this.#tasks.filter(
        (item) =>
          item.originSessionId === input.originSessionId &&
          (item.status === 'queued' || item.status === 'running' || item.status === 'gate'),
      );
      memberId = pickIdleMember(agent, squad, active);
    }
    const permission = input.permission ?? 'auto';
    if (!PERMISSIONS.includes(permission)) throw new HttpError(400, '没有这个权限档');
    let workspaceId = input.workspaceId ?? null;
    if (!workspaceId && agent === 'xiaohei') {
      // 派给小黑没写仓库：默认落到 my-agent 仓库（没有就最近打开的仓库），
      // 新会话才会进仓库组，而不是掉进自由对话组。
      const workspaces = await this.options.catalog.listWorkspaces();
      workspaceId = (workspaces.find((item) => item.name.toLowerCase() === 'my-agent') ?? workspaces[0])?.id ?? null;
    }
    const workspace = workspaceId ? await this.options.catalog.getWorkspace(workspaceId) : undefined;
    if (workspaceId && !workspace) throw new HttpError(400, '仓库不存在');
    const available = this.#agents.find((item) => item.id === agent);
    if (available && !available.available) throw new HttpError(400, `${AGENT_NAMES[agent]} 现在不能派单：${available.detail}`);
    const title = (input.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || titleFromGoal(goal);
    const now = new Date().toISOString();
    const id = `task-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    // 同一仓库已经有并发写任务在跑，后起的写任务自动隔离到独立 worktree；只读任务不开。
    const autoWorktree =
      Boolean(workspace) &&
      permission !== 'readonly' &&
      isGitRepository(workspace!.path) &&
      this.#tasks.some(
        (item) =>
          item.id !== id &&
          item.workspaceId === workspace!.id &&
          item.permission !== 'readonly' &&
          (item.status === 'queued' || item.status === 'running' || item.status === 'gate'),
      );
    const worktree = Boolean(workspace) && permission !== 'readonly' && (Boolean(input.worktree) || autoWorktree);
    const task: CommanderTaskView = {
      id,
      title,
      goal,
      agent,
      ...(memberId ? { memberId } : {}),
      workspaceId,
      ...(workspace ? { workspaceName: workspace.name } : {}),
      ...(input.originSessionId ? { originSessionId: input.originSessionId } : {}),
      ...(input.batchId ? { batchId: input.batchId } : {}),
      status: 'queued',
      permission,
      model,
      worktree,
      createdAt: now,
      updatedAt: now,
      events: [],
    };
    this.#recordMilestone(task, '已派单', 'info', { at: now });
    if (autoWorktree) this.#recordMilestone(task, '同仓库有并发写任务，自动隔离到独立 worktree', 'info', { at: now });
    this.#tasks.push(task);
    this.#notify();
    this.#save();
    // 同批里已经有任务起跑了：把同批列表补进它们的 BRIEF，让并发的任务看到新来的同伴。
    if (task.batchId) await this.#refreshBatchBriefs(task.batchId);
    // 起跑不挡创建请求：POST 立刻拿到任务，进度走 SSE。
    void this.#start(task.id);
    return task;
  }

  /**
   * 对一个已经结束的任务续聊：新起一个任务，接着它原来的会话把 message 发过去。
   * 同一条续聊链上的续聊排队串行；resume 接不上时运行时会自动回退新会话。
   */
  async followup(input: CommanderFollowupInput): Promise<CommanderTaskView> {
    const parent = this.get(input.taskId);
    if (!parent) throw new HttpError(404, '任务不存在');
    const message = (input.message ?? '').trim();
    if (!message) throw new HttpError(400, '续聊内容不能为空');
    if (message.length > 12_000) throw new HttpError(400, '续聊内容超过 12000 字');
    if (!isTerminal(parent.status)) throw new HttpError(409, '任务还在跑，等它结束再续聊');
    const available = this.#agents.find((item) => item.id === parent.agent);
    if (available && !available.available) throw new HttpError(400, `${AGENT_NAMES[parent.agent]} 现在不能派单：${available.detail}`);
    const now = new Date().toISOString();
    const title = (input.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || clip(`${parent.title} · 续聊`, 80);
    const sessionField = parent.agent === 'xiaohei' ? 'sessionId' : 'externalSessionId';
    const sessionId = ancestorSessionId(parent, this.#tasks, sessionField);
    const worktreeInfo = parent.worktree ? inheritedWorktreeInfo(parent, this.#tasks) : {};
    // 续聊也是新派的单：按发起会话现在的派单模型配置取（会话没了就用父任务的快照，再不行用默认 auto）。
    const originId = input.originSessionId ?? parent.originSessionId;
    const originSession = originId ? await this.options.catalog.getSession(originId) : undefined;
    const model = originSession?.commander === true
      ? dispatchModelOf(originSession.commanderModels, parent.agent)
      : (parent.model ?? dispatchModelOf(undefined, parent.agent));
    const task: CommanderTaskView = {
      id: `task-${randomUUID().replaceAll('-', '').slice(0, 12)}`,
      title,
      goal: message,
      agent: parent.agent,
      ...(parent.memberId ? { memberId: parent.memberId } : {}),
      workspaceId: parent.workspaceId,
      ...(parent.workspaceName ? { workspaceName: parent.workspaceName } : {}),
      ...(input.originSessionId ? { originSessionId: input.originSessionId } : {}),
      ...(input.batchId ? { batchId: input.batchId } : {}),
      parentTaskId: parent.id,
      ...(sessionId ? (parent.agent === 'xiaohei' ? { sessionId } : { externalSessionId: sessionId }) : {}),
      status: 'queued',
      permission: parent.permission,
      model,
      worktree: parent.worktree,
      ...worktreeInfo,
      createdAt: now,
      updatedAt: now,
      events: [],
    };
    this.#recordMilestone(task, `续聊自 ${parent.id}`, 'info', { at: now });
    this.#tasks.push(task);
    this.#notify();
    this.#save();
    // 同一条续聊链（顺着 parentTaskId 找到根任务）排队串行：上一个续聊收尾了再起下一个。
    const root = threadRootId(task, this.#tasks);
    const previous = this.#threadChains.get(root) ?? Promise.resolve();
    const start = () => this.#startFollowup(task.id);
    const tracked = previous.then(start, start).catch(() => undefined);
    this.#threadChains.set(root, tracked);
    void tracked.finally(() => {
      if (this.#threadChains.get(root) === tracked) this.#threadChains.delete(root);
    });
    return task;
  }

  /** 停止一个任务：小黑任务中止这一轮运行，外部 CLI 杀进程。已经结束的任务原样返回。 */
  async stop(taskId: string): Promise<CommanderTaskView> {
    const task = this.get(taskId);
    if (!task) throw new HttpError(404, '任务不存在');
    if (task.status === 'done' || task.status === 'failed' || task.status === 'stopped') return task;
    const active = this.#runs.get(taskId);
    if (active) {
      active.abort.abort();
      if (active.runId) this.options.host.cancelRun(active.runId);
      active.kill?.();
    }
    // 不等运行收尾才改状态：用户点了停止，任务卡片马上就是「已停止」。之后运行收尾时的 #finish 会看到状态已变、跳过。
    await this.#finish(taskId, 'stopped');
    return this.get(taskId)!;
  }

  /** 回答任务里的确认卡片（小黑任务）：转发给这一轮运行。 */
  async answerApproval(taskId: string, approvalId: string, decision: ApprovalDecision, rule?: string): Promise<CommanderTaskView> {
    const task = this.get(taskId);
    if (!task) throw new HttpError(404, '任务不存在');
    if (!task.approval || task.approval.id !== approvalId) throw new HttpError(404, '这个确认已经失效');
    const active = this.#runs.get(taskId);
    if (!active?.runId) throw new HttpError(404, '这个确认已经失效');
    await this.options.host.answerApproval(active.runId, approvalId, decision, rule);
    return this.get(taskId)!;
  }

  /** 删掉一个已经结束的任务（在跑的先拒绝）。 */
  async remove(taskId: string): Promise<void> {
    const task = this.get(taskId);
    if (!task) throw new HttpError(404, '任务不存在');
    if (task.status === 'queued' || task.status === 'running' || task.status === 'gate') {
      throw new HttpError(409, '任务还在跑，先停止再删');
    }
    this.#tasks = this.#tasks.filter((item) => item.id !== taskId);
    this.#eventSeqs.delete(taskId);
    this.#notify();
    this.#save();
  }

  /**
   * 把一个 worktree 任务的改动合回 base 分支：
   * - 主仓库有未提交改动、不在 base 分支上时拒绝，不把这边的合回卷进用户正在改的东西；
   * - worktree 里还没提交的改动先自动提交到 worktree 分支；
   * - 有冲突不自动解决：标成冲突、记下冲突文件并中止这次 merge，主仓库保持干净；
   * - 没冲突就标「已合回」，记下合并提交。
   */
  async merge(taskId: string): Promise<CommanderTaskView> {
    const run = this.#mergeChain.then(() => this.#mergeTask(taskId), () => this.#mergeTask(taskId));
    this.#mergeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async #mergeTask(taskId: string): Promise<CommanderTaskView> {
    const task = this.get(taskId);
    if (!task) throw new HttpError(404, '任务不存在');
    if (task.status === 'queued' || task.status === 'running' || task.status === 'gate') {
      throw new HttpError(409, '任务还在跑，等它结束再合回');
    }
    if (!task.worktree && !task.worktreeBranch) throw new HttpError(400, '这个任务没有独立 worktree，不用合回');
    if (task.merge?.status === 'merged') return task;
    const workspace = task.workspaceId ? await this.options.catalog.getWorkspace(task.workspaceId) : undefined;
    if (!workspace) throw new HttpError(409, '仓库不存在，没法合回');
    const repo = workspace.path;
    const branch = task.worktreeBranch ?? `commander/${shortTaskId(task.id)}`;
    const worktreeDir = task.worktreeDir ?? path.join(repo, '.worktrees', branch.replace(/^commander\//, ''));
    const dirty = await dirtyWorktreeFiles(repo);
    if (dirty === undefined) throw new HttpError(409, '主仓库不是 git 仓库或读不到状态，没法合回');
    if (dirty.length > 0) {
      const shown = clip(dirty.slice(0, 5).join('、'), 200);
      throw new HttpError(409, `主仓库有未提交改动，先提交或收起再合回：${shown}${dirty.length > 5 ? ` 等 ${dirty.length} 个文件` : ''}`);
    }
    const currentBranch = await gitCurrentBranch(repo);
    if (!currentBranch) throw new HttpError(409, '主仓库不在分支上，没法合回');
    if (task.worktreeBaseBranch && currentBranch !== task.worktreeBaseBranch) {
      throw new HttpError(409, `主仓库现在在分支 ${currentBranch}，先切回任务的基础分支 ${task.worktreeBaseBranch} 再合回`);
    }
    const targetBranch = task.worktreeBaseBranch ?? currentBranch;
    const branchCheck = await runGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    if (!branchCheck.ok) throw new HttpError(409, `找不到 worktree 分支 ${branch}，可能已经被删掉了`);
    if (existsSync(worktreeDir)) {
      const committed = await commitWorktreeChanges(worktreeDir, `commander: ${task.title} (${task.id})`);
      if (!committed.ok) throw new HttpError(409, `worktree 里的改动没提交上，合回失败：${committed.error}`);
    }
    const outcome = await mergeBranchIntoCleanRepo(repo, branch, targetBranch);
    if (outcome.kind === 'conflict') return this.#recordMergeConflict(taskId, targetBranch, outcome.conflicts) ?? task;
    if (outcome.kind === 'failed') throw new HttpError(409, `合回失败：${outcome.error}`);
    this.#recordMerged(taskId, outcome.summary, outcome.commit);
    return this.get(taskId) ?? task;
  }

  /** 任务完成时自动试着合回；不抛错，只算出合回结果，由 #finish 和「完成」一起落定。 */
  async #autoMerge(taskId: string): Promise<AutoMergeResult | undefined> {
    const run = this.#mergeChain.then(() => this.#autoMergeTask(taskId), () => this.#autoMergeTask(taskId));
    this.#mergeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * 自动合回的三种结果：
   * - 主仓库干净：和手动合回一样做一次 --no-ff merge，成功标「已合回」，冲突标冲突并叫醒指挥官；
   * - 主仓库有未提交改动、和 worktree 改的文件不重叠：把 worktree 的改动 apply 到主仓库工作区（不提交），标「已合回」；
   * - 改动有重叠 / 分支不在 base 上 / apply 失败：留「待合回」，把冲突文件记在 merge.conflicts 上等人工处理。
   */
  async #autoMergeTask(taskId: string): Promise<AutoMergeResult | undefined> {
    const task = this.get(taskId);
    if (!task) return undefined;
    if (!task.worktree && !task.worktreeBranch) return undefined;
    if (task.merge?.status === 'merged') return undefined;
    const at = new Date().toISOString();
    const leavePending = (summary: string, conflicts?: string[], event?: string): AutoMergeResult => ({
      merge: { status: 'pending', summary, ...(conflicts && conflicts.length > 0 ? { conflicts } : {}), at },
      events: event ? [{ text: event }] : [],
    });
    const merged = (summary: string, commit?: string): AutoMergeResult => ({
      merge: { status: 'merged', summary, ...(commit ? { commit } : {}), at },
      events: [{ text: summary }],
    });
    const conflicted = (targetBranch: string, conflicts: string[]): AutoMergeResult => ({
      merge: conflictMergeView(targetBranch, conflicts, at),
      events: [{ text: `合回冲突：${clip(conflicts.join('、'), 120)}`, level: 'need_user' }],
    });
    try {
      const workspace = task.workspaceId ? await this.options.catalog.getWorkspace(task.workspaceId) : undefined;
      if (!workspace) return leavePending('仓库不存在，没法自动合回');
      const repo = workspace.path;
      const branch = task.worktreeBranch ?? `commander/${shortTaskId(task.id)}`;
      const worktreeDir = task.worktreeDir ?? path.join(repo, '.worktrees', branch.replace(/^commander\//, ''));
      const branchCheck = await runGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
      if (!branchCheck.ok) return leavePending(`找不到 worktree 分支 ${branch}，可能已经被删掉了`);
      if (existsSync(worktreeDir)) {
        const committed = await commitWorktreeChanges(worktreeDir, `commander: ${task.title} (${task.id})`);
        if (!committed.ok) return leavePending(`worktree 里的改动没提交上，自动合回失败：${clip(committed.error, 200)}`);
      }
      const currentBranch = await gitCurrentBranch(repo);
      if (!currentBranch) return leavePending('主仓库不在分支上，等人工合回');
      if (task.worktreeBaseBranch && currentBranch !== task.worktreeBaseBranch) {
        return leavePending(`主仓库现在在分支 ${currentBranch}，先切回任务的基础分支 ${task.worktreeBaseBranch} 再合回`);
      }
      const targetBranch = task.worktreeBaseBranch ?? currentBranch;
      const base = await gitMergeBase(repo, targetBranch, branch);
      if (!base) return leavePending(`找不到 ${targetBranch} 和 ${branch} 的共同祖先，等人工合回`);
      const changed = await branchChangedFiles(repo, base, branch);
      if (!changed) return leavePending('读不到 worktree 分支的改动，等人工合回');
      if (changed.length === 0) return merged(`已合回 ${targetBranch}（没有新改动）`);
      const dirty = await dirtyWorktreeFiles(repo);
      if (dirty === undefined) return leavePending('主仓库不是 git 仓库或读不到状态，等人工合回');
      if (dirty.length === 0) {
        const outcome = await mergeBranchIntoCleanRepo(repo, branch, targetBranch);
        if (outcome.kind === 'conflict') return conflicted(targetBranch, outcome.conflicts);
        if (outcome.kind === 'failed') return leavePending(`自动合回失败：${outcome.error}`);
        return merged(outcome.summary, outcome.commit);
      }
      // 主仓库有用户正在改的东西：只碰不撞的文件，把 worktree 的改动 apply 到工作区（不提交）。
      const overlap = overlappingFiles(changed, dirty);
      if (overlap.length > 0) {
        const summary = `主仓库有未提交改动，这些文件和 worktree 重叠，等人工合回：${clip(overlap.join('、'), 200)}`;
        return leavePending(summary, overlap, `自动合回先跳过：和主仓库未提交改动重叠（${clip(overlap.join('、'), 90)}）`);
      }
      const applied = await applyBranchChanges(repo, base, branch, changed);
      if (!applied.ok) {
        const conflicts = applied.conflicts.length > 0 ? applied.conflicts : changed;
        return leavePending(
          `合到主仓库工作区失败，等人工合回：${clip(applied.error, 200)}`,
          conflicts,
          `自动合回没成功：${clip(applied.error, 90)}`,
        );
      }
      return merged(`已合回 ${targetBranch} 工作区（未提交）`);
    } catch (error) {
      return leavePending(`自动合回出错：${clip(errorText(error), 200)}`);
    }
  }

  /** 记下「已合回」并追加一条里程碑。 */
  #recordMerged(taskId: string, summary: string, commit?: string): void {
    this.#patch(taskId, {
      merge: { status: 'merged', summary, ...(commit ? { commit } : {}), at: new Date().toISOString() },
    });
    const latest = this.get(taskId);
    if (latest) this.#pushEvent(latest, summary);
  }

  /** 记下合回冲突（需要用户处理）并立刻叫醒发起会话的指挥官。 */
  #recordMergeConflict(taskId: string, targetBranch: string, conflicts: string[]): CommanderTaskView | undefined {
    this.#patch(taskId, { merge: conflictMergeView(targetBranch, conflicts) });
    const latest = this.get(taskId);
    if (latest) this.#pushEvent(latest, `合回冲突：${clip(conflicts.join('、'), 120)}`, 'need_user');
    return latest;
  }

  /**
   * 启动时对账：还没合回的 worktree 任务，如果它的改动已经原样同步进了主仓库工作区（用户手动搬过去的），
   * 就直接标成已合回，别一直挂着「待合回」。
   */
  async #reconcileSyncedMerges(): Promise<void> {
    for (const task of this.#tasks) {
      if (!task.worktree && !task.worktreeBranch) continue;
      if (task.merge?.status === 'merged' || task.merge?.status === 'conflict') continue;
      if (task.status === 'queued' || task.status === 'running' || task.status === 'gate') continue;
      const summary = await syncedMergeSummary(task, this.options.catalog);
      if (!summary) continue;
      this.#recordMerged(task.id, summary);
    }
  }

  /** 等任务文件、里程碑日志的写入落盘（测试里用，正常运行不需要）。 */
  async flush(): Promise<void> {
    await this.#mergeChain;
    await this.#eventChain;
    await this.#chain;
  }

  /** 应用退出：停掉所有在跑的任务，等最后一次落盘写完。 */
  async close(): Promise<void> {
    this.#closed = true;
    for (const active of this.#runs.values()) {
      active.abort.abort();
      if (active.runId) this.options.host.cancelRun(active.runId);
      active.kill?.();
    }
    await this.#eventChain;
    await this.#chain;
  }

  async #start(taskId: string): Promise<void> {
    const task = this.get(taskId);
    if (!task || task.status !== 'queued' || this.#closed) return;
    const workspace = task.workspaceId ? await this.options.catalog.getWorkspace(task.workspaceId) : undefined;
    if (task.workspaceId && !workspace) {
      this.#finish(taskId, 'failed', { error: '仓库不存在' });
      return;
    }
    const active: ActiveRun = { taskId, abort: new AbortController() };
    this.#runs.set(taskId, active);
    this.#patch(taskId, { status: 'running', startedAt: new Date().toISOString(), progress: '准备中' });
    try {
      let cwd = workspace?.path ?? this.#scratch;
      let effectiveWorkspace = workspace;
      let effectiveWorkspaceId = task.workspaceId;
      let worktreeBranch: string | undefined;
      if (workspace && task.worktree) {
        const made = await this.#makeWorktree(task, workspace, active);
        if (!made) return;
        cwd = made.dir;
        worktreeBranch = made.branch;
        if (task.agent === 'xiaohei') {
          // 小黑任务要绑一个仓库才能在新目录里干活：worktree 单独当一个不列进侧栏的仓库。
          const worktreeWorkspace = await this.options.catalog.addWorktreeWorkspace(cwd, `${workspace.name} · ${task.title}`);
          effectiveWorkspace = worktreeWorkspace;
          effectiveWorkspaceId = worktreeWorkspace.id;
        }
      }
      active.cwd = cwd;
      this.#patch(taskId, { ...(task.worktree && workspace ? { progress: `独立 worktree · ${path.relative(workspace.path, cwd)}` } : {}) });
      // 起跑前把任务简报写到任务目录，并把 BRIEF / RECEIPT 的路径写进给 worker 的指令。
      const briefPath = await this.#writeBrief(task, {
        taskDir: this.#taskDir(task.id),
        cwd,
        ...(workspace ? { workspaceName: workspace.name, workspacePath: workspace.path } : {}),
        ...(worktreeBranch ? { worktreeBranch } : {}),
      });
      const goal = briefPath ? workerGoal(task, briefPath, cwd) : task.goal;
      if (task.agent === 'xiaohei') await this.#runXiaohei(task, effectiveWorkspace, effectiveWorkspaceId, active, goal);
      else await this.#runCli(task, cwd, active, goal);
    } catch (error) {
      if (active.abort.signal.aborted) await this.#finish(taskId, 'stopped');
      else await this.#finish(taskId, 'failed', { error: errorText(error) });
    } finally {
      this.#runs.delete(taskId);
    }
  }

  /** 起一条续聊任务：复用父任务的会话，接不上时自动回退新会话。由 followup() 按续聊链串行调用。 */
  async #startFollowup(taskId: string): Promise<void> {
    const task = this.get(taskId);
    if (!task || task.status !== 'queued' || this.#closed) return;
    const parent = task.parentTaskId ? this.get(task.parentTaskId) : undefined;
    if (!parent) {
      await this.#finish(taskId, 'failed', { error: '要续聊的任务已经不在了' });
      return;
    }
    const active: ActiveRun = { taskId, abort: new AbortController() };
    this.#runs.set(taskId, active);
    const resumeSessionId = ancestorSessionId(parent, this.#tasks, task.agent === 'xiaohei' ? 'sessionId' : 'externalSessionId');
    this.#patch(taskId, { status: 'running', startedAt: new Date().toISOString(), progress: resumeSessionId ? '续聊中' : '准备中' });
    try {
      const workspace = task.workspaceId ? await this.options.catalog.getWorkspace(task.workspaceId) : undefined;
      if (task.workspaceId && !workspace) {
        await this.#finish(taskId, 'failed', { error: '仓库不存在' });
        return;
      }
      const cwd = parentCwd(parent, workspace, this.#scratch);
      active.cwd = cwd;
      if (task.agent === 'xiaohei') await this.#runXiaoheiFollowup(task, parent, workspace, active, resumeSessionId);
      else await this.#runCliFollowup(task, cwd, active, resumeSessionId);
    } catch (error) {
      if (active.abort.signal.aborted) await this.#finish(taskId, 'stopped');
      else await this.#finish(taskId, 'failed', { error: errorText(error) });
    } finally {
      this.#runs.delete(taskId);
    }
  }

  async #makeWorktree(
    task: CommanderTaskView,
    workspace: WorkspaceView,
    active: ActiveRun,
  ): Promise<{ dir: string; branch: string; baseSha: string; baseBranch?: string } | undefined> {
    const short = shortTaskId(task.id);
    const branch = `commander/${short}`;
    const dir = path.join(workspace.path, '.worktrees', short);
    try {
      const { stdout: headOut } = await execFileAsync('git', ['-C', workspace.path, 'rev-parse', 'HEAD'], { timeout: 8000, encoding: 'utf8' });
      const baseSha = headOut.trim();
      let baseBranch: string | undefined;
      try {
        const { stdout: branchOut } = await execFileAsync('git', ['-C', workspace.path, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 8000, encoding: 'utf8' });
        const name = branchOut.trim();
        if (name && name !== 'HEAD') baseBranch = name;
      } catch {
        // 读不到当前分支（detached HEAD 之类）：不记 base 分支，合回时用当时的当前分支。
      }
      const args = ['-C', workspace.path, 'worktree', 'add', dir, '-b', branch, ...(baseSha ? [baseSha] : [])];
      await execFileAsync('git', args, { timeout: 30_000, encoding: 'utf8' });
      // 别让主仓库的 git status 里多出 .worktrees/ 这个未跟踪目录。
      const exclude = path.join(workspace.path, '.git', 'info', 'exclude');
      try {
        const current = await readFile(exclude, 'utf8').catch(() => '');
        if (!/^\.worktrees\/?$/m.test(current)) {
          await mkdir(path.dirname(exclude), { recursive: true });
          await writeFile(exclude, `${current}${current && !current.endsWith('\n') ? '\n' : ''}.worktrees/\n`, 'utf8');
        }
      } catch {
        // 加不进去只是主仓库里多一行未跟踪目录，不影响任务。
      }
      this.#patch(task.id, {
        worktreeBranch: branch,
        ...(baseSha ? { worktreeBaseSha: baseSha } : {}),
        ...(baseBranch ? { worktreeBaseBranch: baseBranch } : {}),
        worktreeDir: dir,
      });
      this.#pushEvent(task, `建了独立 worktree：.worktrees/${short}（分支 ${branch}）`);
      return { dir, branch, baseSha, ...(baseBranch ? { baseBranch } : {}) };
    } catch (error) {
      const detail = await gitErrorDetail(error);
      if (active.abort.signal.aborted) {
        await this.#finish(task.id, 'stopped');
        return undefined;
      }
      await this.#finish(task.id, 'failed', { error: `建独立 worktree 失败：${detail}` });
      return undefined;
    }
  }

  /** 任务目录：<数据目录>/commander/tasks/<taskId>/。 */
  #taskDir(taskId: string): string {
    return path.join(this.#tasksDir, taskId);
  }

  #briefPath(taskId: string): string {
    return path.join(this.#taskDir(taskId), BRIEF_FILE);
  }

  /** 把 BRIEF.md 写到任务目录（先写临时文件再改名，worker 不会读到半截）。写失败返回 undefined。 */
  async #writeBrief(task: CommanderTaskView, ctx: CommanderBriefContext): Promise<string | undefined> {
    return this.#enqueueBrief(() => this.#writeBriefNow(task, ctx));
  }

  /** 排在队尾执行；一笔失败不影响后面的。 */
  #enqueueBrief<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#briefChain.then(run, run);
    this.#briefChain = next.then(() => undefined, () => undefined);
    return next;
  }

  async #writeBriefNow(task: CommanderTaskView, ctx: CommanderBriefContext): Promise<string | undefined> {
    const file = this.#briefPath(task.id);
    const siblings = task.batchId
      ? this.#tasks.filter((item) => item.id !== task.id && item.batchId === task.batchId).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      : [];
    try {
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, briefText(task, ctx, siblings), 'utf8');
      await rename(tmp, file);
      this.#briefContexts.set(task.id, ctx);
      return file;
    } catch (error) {
      console.warn(`[commander] 任务简报没写成：${errorText(error)}`);
      return undefined;
    }
  }

  /** 同批新派了一个任务：把还在跑（写过 BRIEF）的同批任务的简报重写一遍，补上新的同伴。 */
  async #refreshBatchBriefs(batchId: string): Promise<void> {
    await this.#enqueueBrief(async () => {
      for (const task of this.#tasks) {
        if (task.batchId !== batchId) continue;
        if (task.status === 'done' || task.status === 'failed' || task.status === 'stopped') continue;
        const ctx = this.#briefContexts.get(task.id);
        if (!ctx) continue;
        await this.#writeBriefNow(task, ctx);
      }
    });
  }

  /**
   * 读任务目录里的 RECEIPT.json。沙箱只让写工作目录时，worker 会把交付单写到工作目录的
   * .commander-receipt.json：读走、挪进任务目录、把工作目录里的那份删掉，不留脏文件。
   */
  async #readReceipt(taskId: string, cwd: string | undefined): Promise<{ receipt?: CommanderTaskReceipt; invalid?: boolean }> {
    const primary = path.join(this.#taskDir(taskId), RECEIPT_FILE);
    const direct = await readReceiptFile(primary);
    if (direct.receipt) return { receipt: direct.receipt };
    if (!cwd) return direct.invalid ? { invalid: true } : {};
    const fallback = path.join(cwd, FALLBACK_RECEIPT_FILE);
    const fromCwd = await readReceiptFile(fallback);
    if (!fromCwd.receipt) {
      if (fromCwd.invalid) await unlink(fallback).catch(() => undefined);
      return direct.invalid || fromCwd.invalid ? { invalid: true } : {};
    }
    try {
      await mkdir(path.dirname(primary), { recursive: true });
      await rename(fallback, primary);
    } catch {
      // 跨盘符之类挪不动：把内容写进任务目录，再删掉工作目录里那份。
      await writeFile(primary, JSON.stringify(fromCwd.receipt, null, 2), 'utf8').catch(() => undefined);
      await unlink(fallback).catch(() => undefined);
    }
    return { receipt: fromCwd.receipt };
  }

  async #runXiaohei(
    task: CommanderTaskView,
    workspace: WorkspaceView | undefined,
    workspaceId: string | null,
    active: ActiveRun,
    goal: string,
  ): Promise<void> {
    await this.#runXiaoheiFresh(task, workspace, workspaceId, active, goal);
  }

  /** 新开一个会话跑一轮（普通小黑任务，和续聊接不上时回退的新会话都走这里）。 */
  async #runXiaoheiFresh(
    task: CommanderTaskView,
    workspace: WorkspaceView | undefined,
    workspaceId: string | null,
    active: ActiveRun,
    goal: string,
  ): Promise<void> {
    // 任务会话绑任务上的模型（派单时从指挥官会话的配置快照的，没配就是默认 auto）：不跟应用默认模型走。
    const session = await this.options.catalog.createSession(workspaceId ?? null, task.model ?? XIAOHEI_TASK_MODEL);
    await this.options.catalog.renameSession(session.id, task.title);
    this.#patch(task.id, { sessionId: session.id, progress: '新开了一个对话' });
    this.#pushEvent(task, `新开对话：${task.title}`);
    const outcome = await this.options.host.runXiaohei({
      sessionId: session.id,
      workspace,
      goal,
      permission: task.permission,
      onEvent: (event) => this.#onXiaoheiEvent(task.id, event),
    });
    await this.#finishXiaoheiOutcome(task, active, outcome);
  }

  async #finishXiaoheiOutcome(task: CommanderTaskView, active: ActiveRun, outcome: CommanderRunOutcome): Promise<void> {
    if (active.abort.signal.aborted || outcome.status === 'cancelled') await this.#finish(task.id, 'stopped');
    else if (outcome.status === 'failed') await this.#finish(task.id, 'failed', { error: outcome.error ?? '运行失败' });
    else await this.#finish(task.id, 'done', { result: outcome.reply ?? '' });
  }

  /** 小黑任务续聊：复用原会话再跑一轮；原会话没了 / 没接上且还没干活就自动新开会话。 */
  async #runXiaoheiFollowup(
    task: CommanderTaskView,
    parent: CommanderTaskView,
    workspace: WorkspaceView | undefined,
    active: ActiveRun,
    resumeSessionId: string | undefined,
  ): Promise<void> {
    if (resumeSessionId) {
      const session = await this.options.catalog.getSession(resumeSessionId);
      const sessionWorkspace = session?.workspaceId ? await this.options.catalog.getWorkspace(session.workspaceId) : undefined;
      if (!session || (session.workspaceId && !sessionWorkspace)) {
        this.#pushEvent(task, '原会话找不到了，新开一个对话');
      } else {
        // 老任务会话绑的可能是别的模型，续聊前改绑任务上快照的模型（默认 auto）。
        const taskModel = task.model ?? XIAOHEI_TASK_MODEL;
        if (session.modelId !== taskModel) await this.options.catalog.setSessionModel(session.id, taskModel);
        this.#patch(task.id, { sessionId: session.id, progress: '续聊中' });
        this.#pushEvent(task, `接着之前的对话继续：${session.title || session.id}`);
        let sawWork = false;
        let outcome: CommanderRunOutcome;
        try {
          outcome = await this.options.host.runXiaohei({
            sessionId: session.id,
            workspace: sessionWorkspace,
            goal: task.goal,
            permission: task.permission,
            onEvent: (event) => {
              if (
                event.type === 'tool.started' ||
                event.type === 'approval.requested' ||
                (event.type === 'message.delta' && event.delta.trim().length > 0) ||
                (event.type === 'message.completed' && event.text.trim().length > 0)
              ) {
                sawWork = true;
              }
              this.#onXiaoheiEvent(task.id, event);
            },
          });
        } catch (error) {
          if (active.abort.signal.aborted) {
            await this.#finish(task.id, 'stopped');
            return;
          }
          if (sawWork) throw error;
          outcome = { status: 'failed', error: errorText(error) };
        }
        if (active.abort.signal.aborted || outcome.status === 'cancelled') {
          await this.#finish(task.id, 'stopped');
          return;
        }
        if (outcome.status !== 'failed' || sawWork) {
          await this.#finishXiaoheiOutcome(task, active, outcome);
          return;
        }
        // 续聊没接上、也还没开始干活：自动回退新会话，不卡死。
        this.#pushEvent(task, '续聊失败，改开新会话继续');
        this.#patch(task.id, { sessionId: undefined, progress: '续聊失败，改开新会话' });
      }
    }
    // 回退的新会话：worktree 任务的续聊接着在同一个 worktree 里开。
    let freshWorkspace = workspace;
    let freshWorkspaceId = task.workspaceId;
    if (workspace && task.worktree) {
      const dir = parentCwd(parent, workspace, this.#scratch);
      const worktreeWorkspace = await this.options.catalog.addWorktreeWorkspace(dir, `${workspace.name} · ${task.title}`);
      freshWorkspace = worktreeWorkspace;
      freshWorkspaceId = worktreeWorkspace.id;
    }
    await this.#runXiaoheiFresh(task, freshWorkspace, freshWorkspaceId, active, task.goal);
  }

  /** 小黑运行里的界面事件：把确认、进度、工具翻成任务状态。 */
  #onXiaoheiEvent(taskId: string, event: HostEvent): void {
    const task = this.get(taskId);
    const active = this.#runs.get(taskId);
    if (!task || !active) return;
    switch (event.type) {
      case 'run.started':
        active.runId = event.runId;
        return;
      case 'approval.requested': {
        const approval = event.approval;
        this.#patch(taskId, {
          status: 'gate',
          progress: `等你确认：${approval.title}`,
          approval: {
            id: approval.id,
            title: approval.title,
            detail: approval.detail,
            ...(approval.risk ? { risk: approval.risk } : {}),
            ...(approval.rule ? { rule: true } : {}),
            createdAt: new Date().toISOString(),
          },
        });
        this.#pushEvent(task, `等你确认：${approval.title}`, 'need_user');
        return;
      }
      case 'approval.resolved':
        this.#patch(taskId, { status: 'running', progress: '继续运行', approval: undefined });
        this.#pushEvent(task, event.decision === 'deny' ? '拒绝了这次操作' : '允许了这次操作');
        return;
      case 'run.status':
        if (event.text) this.#patch(taskId, { progress: event.text });
        return;
      case 'tool.started': {
        const label = describeTool(event.item.name, event.item.args);
        this.#patch(taskId, { progress: label });
        this.#pushEvent(task, label);
        return;
      }
      default:
        return;
    }
  }

  async #runCli(task: CommanderTaskView, cwd: string, active: ActiveRun, goal: string): Promise<void> {
    const outcome = await this.#runCliOnce(task, cwd, active, goal);
    await this.#finishCliOutcome(task, active, outcome);
  }

  /** 外部 CLI 任务续聊：先 --resume 原会话；接不上且还没开始干活就自动回退新会话。 */
  async #runCliFollowup(task: CommanderTaskView, cwd: string, active: ActiveRun, resumeSessionId: string | undefined): Promise<void> {
    if (resumeSessionId) {
      const outcome = await this.#runCliOnce(task, cwd, active, task.goal, resumeSessionId);
      if (active.abort.signal.aborted || outcome.status === 'cancelled') {
        await this.#finish(task.id, 'stopped');
        return;
      }
      if (outcome.status === 'done' || outcome.sawWork) {
        await this.#finishCliOutcome(task, active, outcome);
        return;
      }
      // 续聊没接上（会话没了、参数不认之类），还没开始干活：自动回退新会话，不卡死。
      this.#pushEvent(task, '续聊失败，改开新会话继续');
      this.#patch(task.id, { externalSessionId: undefined, progress: '续聊失败，改开新会话' });
    }
    const outcome = await this.#runCliOnce(task, cwd, active, task.goal);
    await this.#finishCliOutcome(task, active, outcome);
  }

  async #finishCliOutcome(task: CommanderTaskView, active: ActiveRun, outcome: CliAttemptOutcome): Promise<void> {
    if (active.abort.signal.aborted || outcome.status === 'cancelled') await this.#finish(task.id, 'stopped');
    else if (outcome.status === 'failed') await this.#finish(task.id, 'failed', { error: outcome.error });
    else await this.#finish(task.id, 'done', { result: outcome.result });
  }

  /** 起一次外部 CLI（resume 传了就是接着原会话），把输出翻成任务进度，返回这次尝试的结果。 */
  async #runCliOnce(
    task: CommanderTaskView,
    cwd: string,
    active: ActiveRun,
    goal: string,
    resume?: string,
  ): Promise<CliAttemptOutcome> {
    const spec = cliSpec(task.agent, task.permission, goal, cwd, this.options.env ?? process.env, resume, task.model);
    if (!spec) return { status: 'failed', error: `没找到 ${AGENT_NAMES[task.agent]} 命令`, sawWork: false };
    const child = spawn(spec.command, spec.args, {
      cwd,
      env: { ...process.env, ...spec.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    active.child = child;
    active.kill = () => killTree(child);
    let spawnError: string | undefined;
    child.on('error', (error) => {
      spawnError = error.message;
      this.#pushEvent(task, `启动失败：${error.message}`);
    });

    let pending = '';
    let stderr = '';
    let result: string | undefined;
    let lastText = '';
    let failed: string | undefined;
    let sawWork = false;
    const usageCollector: CliUsageCollector = { responses: new Map(), anonymous: [] };

    const handleLine = (line: string) => {
      const parsed = parseCliLine(task.agent, line, task.model);
      if (!parsed) return;
      if (parsed.usage) collectCliUsage(usageCollector, parsed.usage);
      if (parsed.session) this.#patch(task.id, { externalSessionId: parsed.session });
      if (parsed.tool) {
        sawWork = true;
        this.#patch(task.id, { progress: parsed.tool });
        this.#pushEvent(task, parsed.tool);
      }
      if (parsed.text) {
        sawWork = true;
        lastText = parsed.text;
        this.#patch(task.id, { progress: clip(parsed.text, 140) });
        this.#pushEvent(task, clip(parsed.text, MAX_EVENT_CHARS));
      }
      if (parsed.error) failed = parsed.error;
      if (parsed.isError && parsed.result) failed = parsed.result;
      if (parsed.result !== undefined) result = parsed.result;
    };
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      pending += chunk;
      let index = pending.indexOf('\n');
      while (index >= 0) {
        handleLine(pending.slice(0, index));
        pending = pending.slice(index + 1);
        index = pending.indexOf('\n');
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4000);
    });

    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    if (pending.trim()) handleLine(pending);
    // 记下这次尝试解析到的用量（续聊回退新会话时两次尝试的用量都算）。
    const attemptUsage = resolveCliUsage(usageCollector);
    if (attemptUsage) active.usage = addCliUsage(active.usage, attemptUsage);
    if (active.abort.signal.aborted) return { status: 'cancelled', sawWork };
    const text = (result ?? lastText ?? '').trim();
    if (failed || exit.code !== 0) {
      const error = failed ?? spawnError ?? stderrTail(stderr) ?? text ?? `进程退出（${exit.code ?? exit.signal ?? '未知'}）`;
      return { status: 'failed', error, sawWork };
    }
    return { status: 'done', result: text, sawWork };
  }

  async #finish(taskId: string, status: CommanderTaskStatus, extra: { result?: string; error?: string } = {}): Promise<void> {
    const task = this.get(taskId);
    if (!task) return;
    if (task.status === 'done' || task.status === 'failed' || task.status === 'stopped') return;
    const active = this.#runs.get(taskId);
    // 先读交付单（可能要把工作目录里的兜底文件挪走），再跑 git diff，别把它算成改动。
    const { receipt, invalid: badReceipt } = await this.#readReceipt(taskId, active?.cwd);
    const changes = active?.cwd ? await gitChanges(active.cwd, task.worktreeBaseSha) : undefined;
    const now = new Date().toISOString();
    const patch: Partial<CommanderTaskView> = { status, endedAt: now, approval: undefined };
    // worktree 任务结束后保留工作目录和分支，等合回。
    if (task.worktree && task.worktreeBranch && !task.merge) patch.merge = { status: 'pending' };
    if (status === 'done') {
      patch.progress = '完成';
      patch.result = clip((extra.result ?? '').trim(), 6000) || undefined;
      this.#pushEvent(task, '完成');
    } else if (status === 'failed') {
      patch.progress = '失败';
      patch.error = clip((extra.error ?? '任务失败').trim(), 2000) || '任务失败';
      this.#pushEvent(task, `失败：${clip(patch.error, 120)}`);
    } else {
      patch.progress = '已停止';
      this.#pushEvent(task, '已停止');
    }
    if (badReceipt && status !== 'stopped') this.#pushEvent(task, 'RECEIPT.json 格式不对，用改动摘要兜底');
    if (receipt) patch.receipt = receipt;
    if (changes && changes.length > 0) patch.changes = changes;
    // 外部 CLI 任务：把输出里解析到的用量记在任务上（解析不到记 unavailable）；小黑任务的用量从会话记录按今日统计。
    if (task.agent !== 'xiaohei') patch.usage = finalizeTaskUsage(active?.usage, now);
    // 完成的自动试着合回，合回状态和「完成」一起落定。
    const auto = status === 'done' && task.worktree ? await this.#autoMerge(taskId) : undefined;
    if (auto) patch.merge = auto.merge;
    this.#patch(taskId, patch);
    this.#briefContexts.delete(taskId);
    if (auto) {
      for (const event of auto.events) this.#pushEvent(this.get(taskId) ?? task, event.text, event.level ?? 'info');
    }
    // 任务结束了（完成 / 失败 / 被停）：同一批都结束、这一轮也收尾了，就一次性回传。
    this.#notifyBatch(this.get(taskId) ?? task);
  }

  /**
   * 一轮结束了：这一轮派出的任务集合到此为止，后面不会再有同批的新任务。
   * 如果这一轮派出去的任务都已经结束，就在这里一次性回传结果。
   */
  closeBatch(batchId: string): void {
    if (!batchId) return;
    const batch = this.#tasks.filter((task) => task.batchId === batchId);
    // 这一轮没派过单：不用记，免得白攒一堆 runId。
    if (batch.length === 0) return;
    this.#closedBatches.add(batchId);
    this.#notifyBatch(batch[0]!);
  }

  /**
   * 看看这个任务所在的批次是不是可以回传了：
   * - 没有 batchId 的任务（老数据、手动新建的）：结束就回传一条；
   * - 有 batchId 的：这一轮已经收尾（closeBatch）、同批都到了终态、且不是全部被停掉，
   *   才把整批一起回传，避免并行派出的几个任务一条一条插进对话。
   */
  #notifyBatch(task: CommanderTaskView): void {
    if (!task.originSessionId) return;
    if (!task.batchId) {
      if (task.status === 'stopped' || this.#notifiedBatches.has(task.id)) return;
      this.#notifiedBatches.add(task.id);
      this.#emitTasksFinished([task]);
      return;
    }
    if (!this.#closedBatches.has(task.batchId) || this.#notifiedBatches.has(task.batchId)) return;
    const batch = this.#tasks
      .filter((item) => item.batchId === task.batchId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (batch.length === 0) return;
    // 还有没结束的（排队、在跑、等确认）：等最后一个结束再说。
    if (!batch.every((item) => item.status === 'done' || item.status === 'failed' || item.status === 'stopped')) return;
    // 全部是用户自己叫停的：不用回传。
    if (batch.every((item) => item.status === 'stopped')) return;
    this.#notifiedBatches.add(task.batchId);
    this.#emitTasksFinished(batch);
  }

  #emitTasksFinished(tasks: CommanderTaskView[]): void {
    try {
      this.options.host.tasksFinished?.(tasks.map((task) => ({ ...task, events: [...task.events] })));
    } catch (error) {
      console.warn(`[commander] 回传任务结果失败：${errorText(error)}`);
    }
  }

  #patch(taskId: string, patch: Partial<CommanderTaskView>): void {
    const task = this.get(taskId);
    if (!task) return;
    const record = task as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete record[key];
      else record[key] = value;
    }
    task.updatedAt = new Date().toISOString();
    this.#notify();
    this.#save();
  }

  /**
   * 往任务时间线追加一条里程碑：带序号（从 1 递增）+ 幂等 id（`<taskId>:<seq>`），
   * 同时追加一行到任务目录的 events.jsonl。连续重复的同一句话直接跳过。
   */
  #recordMilestone(
    task: CommanderTaskView,
    text: string,
    level: CommanderTaskEventLevel = 'info',
    options: { at?: string } = {},
  ): CommanderTaskEvent | undefined {
    const clean = clip(text.replace(/\s+/g, ' ').trim(), MAX_EVENT_CHARS);
    if (!clean) return undefined;
    const last = task.events.at(-1);
    if (last && last.text === clean) return undefined;
    const inMemory = task.events.reduce((max, event) => Math.max(max, event.seq ?? 0), 0);
    const seq = Math.max(this.#eventSeqs.get(task.id) ?? 0, inMemory) + 1;
    this.#eventSeqs.set(task.id, seq);
    const event: CommanderTaskEvent = {
      seq,
      id: `${task.id}:${seq}`,
      taskId: task.id,
      at: options.at ?? new Date().toISOString(),
      level,
      text: clean,
    };
    const next = [...task.events, event];
    task.events = next.length > MAX_EVENTS ? next.slice(next.length - MAX_EVENTS) : next;
    this.#appendEventFile(event);
    return event;
  }

  /** 往任务目录的 events.jsonl 追加一行；写盘排队串行，写不进去不影响任务本身。 */
  #appendEventFile(event: CommanderTaskEvent): void {
    const file = path.join(this.#taskDir(event.taskId), EVENTS_FILE);
    const line = `${JSON.stringify({
      seq: event.seq,
      id: event.id,
      taskId: event.taskId,
      at: event.at,
      level: event.level,
      text: event.text,
    })}\n`;
    this.#eventChain = this.#eventChain
      .then(async () => {
        await mkdir(path.dirname(file), { recursive: true });
        await appendFile(file, line, 'utf8');
      })
      .catch((error: unknown) => {
        console.warn(`[commander] 里程碑没写进 events.jsonl：${errorText(error)}`);
      });
  }

  #pushEvent(task: CommanderTaskView, text: string, level: CommanderTaskEventLevel = 'info'): void {
    const event = this.#recordMilestone(task, text, level);
    if (!event) return;
    this.#notify();
    this.#save();
    this.#wakeOnMilestone(task, event);
  }

  /**
   * 只有 need_user 级别的里程碑（卡住 / 等用户拍板）才立刻叫醒发起会话的指挥官，
   * 同一个里程碑（按幂等 id）只叫一次；info 级别只落盘 + 推右栏，不打扰。
   */
  #wakeOnMilestone(task: CommanderTaskView, event: CommanderTaskEvent): void {
    if (event.level !== 'need_user' || !task.originSessionId) return;
    if (this.#notifiedMilestones.has(event.id)) return;
    this.#notifiedMilestones.add(event.id);
    try {
      this.options.host.taskNeedsUser?.({ ...task, events: [...task.events] }, { ...event });
    } catch (error) {
      console.warn(`[commander] 里程碑提醒没发出去：${errorText(error)}`);
    }
  }

  #notify(): void {
    // 任务一变顺手重算今日用量：会话用量可能跟着增长（小黑任务、外部 CLI 的 usage 也在收尾时写上）。
    if (!this.#closed) void this.refreshUsage();
    this.#emit();
  }

  #emit(): void {
    if (this.#listeners.size === 0) return;
    const view = this.view();
    for (const listener of [...this.#listeners]) {
      try {
        listener(view);
      } catch {
        // 一个连接写不出去不能连累任务本身。
      }
    }
  }

  #save(): void {
    if (this.#closed) return;
    const snapshot = JSON.stringify({ version: 1, tasks: this.#tasks } satisfies CommanderData);
    this.#chain = this.#chain
      .then(async () => {
        await mkdir(path.dirname(this.#file), { recursive: true });
        const tmp = `${this.#file}.tmp`;
        await writeFile(tmp, snapshot, 'utf8');
        await rename(tmp, this.#file);
      })
      .catch((error: unknown) => {
        console.warn(`[commander] 任务没存上：${errorText(error)}`);
      });
  }
}

// ---- 任务工具（指挥官会话里给小黑用的）----

export type CommanderToolkit = {
  workspaces: { id: string; name: string; path: string }[];
  /** 当前会话 id：派出的任务跑完后把结果回传到这个会话。 */
  sessionId?: string;
  /** 是不是指挥官会话：是的话用指挥官角色说明，不是的话用普通会话的派单说明。 */
  isCommander?: boolean;
  /** 当前会话的仓库名（普通会话派单时默认派到当前仓库，提示词里写出来）。 */
  currentWorkspace?: string;
  /** 当前指挥官会话的队伍（成员 id 列表）；普通会话没有。 */
  squad?: string[];
  dispatch(input: {
    title?: string;
    goal: string;
    agent: CommanderAgentId;
    /** 队伍里指定哪个成员（memberId，如 xiaohei-2）；不写就自动派给该类最空闲的成员。 */
    memberId?: string;
    workspace?: string;
    permission?: CommanderPermission;
    worktree?: boolean;
  }): Promise<CommanderTaskView>;
  /** 对一个已结束的任务续聊：接着它原来的会话把 message 发过去。 */
  followup(input: { taskId: string; message: string; title?: string }): Promise<CommanderTaskView>;
  list(): Promise<CommanderTaskView[]>;
  stop(taskId: string): Promise<CommanderTaskView>;
};

/** 指挥官会话的四个工具：派单、续聊、看任务、停任务。 */
export function createCommanderTools(toolkit: CommanderToolkit): ToolDefinition[] {
  const repoList = toolkit.workspaces.length > 0
    ? toolkit.workspaces.map((workspace) => `${workspace.name}（id: ${workspace.id}）`).join('、')
    : '（还没有绑定的仓库）';
  // 队伍花名册：只列入队的成员；普通会话（没有队伍）不拼这一段。
  const squad = toolkit.squad && toolkit.squad.length > 0 ? toolkit.squad : undefined;
  const rosterNote = squad ? `当前队伍成员（member 传成员 id，如 xiaohei-2）：${squadRoster(squad)}。不传 member 就自动派给该角色最空闲的成员；队伍里没有的角色不能派。` : '';
  const toolResult = (text: string, isError: boolean) => ({ content: [{ type: 'text' as const, text }], details: {}, isError });
  return [
    defineTool({
      name: 'commander_dispatch',
      label: '派单',
      description:
        `把一个任务派给 worker 去做，立刻返回任务 id，进度和结果用 commander_tasks 查。` +
        `agent 选一个（什么活派谁）：${agentRoster()}。` +
        (rosterNote ? `${rosterNote}` : '') +
        `可用的仓库：${repoList}；workspace 传仓库名或 id；不传时：普通会话默认用当前仓库，其余默认用 my-agent 仓库。` +
        `permission 不传按 auto：readonly 只读、auto 改文件直接改、full 全自动不问。worktree 为 true 时在独立 worktree 里做；` +
        `同一仓库有并发写任务时，后起的写任务会自动隔离到独立 worktree（只读任务不开）。` +
        `同一轮里可以连着调用多次（并行派给多个 Agent），它们的结果会合成一条一起回来。`,
      parameters: Type.Object({
        goal: Type.String({ description: '任务目标，越具体越好，原样发给 worker 当指令', maxLength: 12000 }),
        agent: Type.Union([Type.Literal('xiaohei'), Type.Literal('claude'), Type.Literal('codex')]),
        member: Type.Optional(
          Type.String({ description: '队伍里指定某个成员（成员 id，如 xiaohei-2）；不写就自动派给该角色最空闲的成员', maxLength: 40 }),
        ),
        title: Type.Optional(Type.String({ description: '短标题（可选，不写从目标里截）', maxLength: 80 })),
        workspace: Type.Optional(Type.String({ description: '仓库名或仓库 id；不传时普通会话用当前仓库，其余默认 my-agent 仓库' })),
        permission: Type.Optional(Type.Union([Type.Literal('readonly'), Type.Literal('auto'), Type.Literal('full')])),
        worktree: Type.Optional(Type.Boolean({ description: '是否在独立 worktree 里做' })),
      }),
      executionMode: 'sequential',
      execute: async (_id, params) => {
        try {
          const { member, ...rest } = params as Parameters<CommanderToolkit['dispatch']>[0] & { member?: string };
          const task = await toolkit.dispatch({ ...rest, ...(member ? { memberId: member } : {}) });
          return toolResult(`已派单：${task.id}「${task.title}」→ ${workerLabel(task, squad)}，状态 ${task.status}。结果会自动发回这个会话，不用等也不要轮询。`, false);
        } catch (error) {
          return toolResult(errorText(error), true);
        }
      },
    }),
    defineTool({
      name: 'commander_followup',
      label: '续聊任务',
      description:
        '对一个已经结束的任务续聊：复用它原来的会话（上下文不丢）把 message 发过去，而不是重新派一单。' +
        'taskId 从 commander_tasks 或派单结果里拿。同一个任务的续聊会排队串行；resume 接不上会自动回退新会话。' +
        '续聊出来的是新任务（带 parentTaskId），结果会自动发回这个会话，不用等也不要轮询。',
      parameters: Type.Object({
        taskId: Type.String({ description: '要续聊的任务 id，例如 task-abc123' }),
        message: Type.String({ description: '续聊要说的话，原样发给 worker', maxLength: 12000 }),
      }),
      executionMode: 'sequential',
      execute: async (_id, params) => {
        try {
          const task = await toolkit.followup({ taskId: params.taskId, message: params.message });
          return toolResult(
            `已续聊：${task.id}「${task.title}」→ ${workerLabel(task, squad)}（接着 ${task.parentTaskId ?? '原任务'} 的会话），状态 ${task.status}。结果会自动发回这个会话，不用等也不要轮询。`,
            false,
          );
        } catch (error) {
          return toolResult(errorText(error), true);
        }
      },
    }),
    defineTool({
      name: 'commander_tasks',
      label: '查看任务',
      description: '列出指挥官派出去的任务：id、标题、worker、状态、进度、结果、改动或失败原因。回答「任务到哪了」先调它。',
      parameters: Type.Object({}),
      executionMode: 'parallel',
      execute: async () => {
        try {
          const tasks = await toolkit.list();
          if (tasks.length === 0) return toolResult('还没有派过任务。', false);
          const lines = tasks.map((task) => {
            const parts = [`${task.id}「${task.title}」→ ${workerLabel(task, squad)} · ${task.status}`];
            if (task.progress) parts.push(`进度：${task.progress}`);
            if (task.result) parts.push(`结果：${clip(task.result, 600)}`);
            if (task.error) parts.push(`失败：${clip(task.error, 300)}`);
            if (task.changes && task.changes.length > 0) parts.push(`改动：${changesSummary(task.changes)}`);
            else if (task.receipt && task.receipt.changedFiles.length > 0) parts.push(`改动：${clip(task.receipt.changedFiles.join('、'), 400)}`);
            if (task.receipt?.blocked.length) parts.push(`阻塞：${clip(task.receipt.blocked.join('；'), 300)}`);
            if (task.receipt?.artifacts.length) parts.push(`产物：${clip(task.receipt.artifacts.join('、'), 300)}`);
            if (task.worktree) parts.push(`worktree：${task.worktreeBranch ?? '独立目录'} · ${mergeNote(task)}`);
            if (task.parentTaskId) parts.push(`续聊自：${task.parentTaskId}`);
            if (task.sessionId) parts.push(`会话：${task.sessionId}`);
            return `- ${parts.join(' | ')}`;
          });
          return toolResult(lines.join('\n'), false);
        } catch (error) {
          return toolResult(errorText(error), true);
        }
      },
    }),
    defineTool({
      name: 'commander_stop',
      label: '停止任务',
      description: '停止一个正在跑的任务（taskId 从 commander_tasks 或派单结果里拿）。',
      parameters: Type.Object({ taskId: Type.String({ description: '任务 id，例如 task-abc123' }) }),
      executionMode: 'sequential',
      execute: async (_id, params) => {
        try {
          const task = await toolkit.stop(params.taskId);
          return toolResult(`已停止：${task.id}「${task.title}」，状态 ${task.status}。`, false);
        } catch (error) {
          return toolResult(errorText(error), true);
        }
      },
    }),
  ];
}

/** 任务卡片 / commander_tasks 里的一句话合回状态。 */
function mergeNote(task: CommanderTaskView): string {
  const merge = task.merge;
  if (merge?.status === 'merged') return merge.summary ? clip(merge.summary, 240) : '已合回';
  if (merge?.status === 'conflict') {
    const files = merge.conflicts?.length ? `：${clip(merge.conflicts.join('、'), 400)}` : '';
    return `冲突${files}（交回指挥官处理）`;
  }
  if (isTerminal(task.status)) {
    const files = merge?.conflicts?.length ? `：${clip(merge.conflicts.join('、'), 400)}` : '';
    return `待合回${files}`;
  }
  return '隔离中';
}

/** commander_tasks 的一行改动摘要：最多列 6 个文件，再多写总数。 */
function changesSummary(changes: CommanderTaskChange[]): string {
  const shown = changes.slice(0, 6).map((change) => `${change.file} +${change.added} -${change.removed}`);
  const more = changes.length > shown.length ? ` 等 ${changes.length} 个文件` : '';
  return clip(`${shown.join('、')}${more}`, 400);
}

/** 指挥官会话的提示词段：给模型的角色说明 + 队伍花名册（有队伍时）+ 可派仓库。 */
export function commanderPrompt(workspaces: { id: string; name: string; path: string }[], squad?: readonly string[]): string {
  const repoList = workspaces.length > 0
    ? workspaces.map((workspace) => `- ${workspace.name}（id: ${workspace.id}，${workspace.path}）`).join('\n')
    : '（还没有绑定的仓库）';
  // 有队伍（新的指挥官会话）：按队伍花名册派，能指定到成员；旧的无参数调用（普通会话 / 老测试）还是四类 worker 说明。
  const hasSquad = Boolean(squad && squad.length > 0);
  const rosterLine = hasSquad
    ? `当前队伍的成员（可派的 worker，什么活派谁）：${squadRoster(squad!, true)}。`
    : `可派的 worker（什么活派谁）：${agentRoster()}。`;
  const dispatchLine = hasSquad
    ? '派单用 commander_dispatch：agent 选角色（xiaohei / claude / codex），member 传成员 id（如 xiaohei-2）指定到人，不传 member 就自动派给该角色里最空闲的成员；队伍里没有的角色不能派。查进度用 commander_tasks，停止用 commander_stop；已经结束的任务要接着改，用 commander_followup(taskId, message) 在原会话里续聊，不要重新派单。用户说「@小黑 2 做 xxx」就是派给 member xiaohei-2；没说派给谁就按上面的擅长和忙闲挑。'
    : '派单用 commander_dispatch，查进度用 commander_tasks，停止用 commander_stop；已经结束的任务要接着改，用 commander_followup(taskId, message) 在原会话里续聊，不要重新派单。用户说「@Claude Code 做 xxx」就是派给 Claude Code；没说派给谁就按上面的擅长挑。';
  return [
    '你是指挥官：用户只跟你说话，你负责把任务拆开、派给合适的 worker、盯着进度、把结果汇总回来。',
    rosterLine,
    dispatchLine,
    '派单前把目标写具体，原样交给 worker。派完用一句话告诉用户派给了谁（哪个成员）、为什么，不要复述整段任务。',
    '要同时验证多个 Agent、或一件事可以并行分给几个 Agent 时，在同一轮里连着调用多次 commander_dispatch：同一轮派出的任务会合成一张并行卡，结果全部回来后系统会把它们合成一条发回这个会话，到时你只汇总说一句就行。',
    '派完就结束这一轮：不要轮询 commander_tasks 等结果，也不要 sleep 或跑命令去等——任务跑完（完成或失败）后系统会自动把结果发回这个会话，到时候你再转告用户。只有用户主动问「现在怎么样了」时才用 commander_tasks 查进度。',
    '任务中途卡住或需要用户拍板时，系统会立刻发一条 [任务需要你] 提醒到这个会话：用一两句话告诉用户卡在哪、需要他做什么，不要据此派新任务。',
    '可用的仓库（派单时 workspace 传仓库名或 id；不传时普通会话用当前仓库，其余默认 my-agent 仓库）：',
    repoList,
  ].join('\n');
}

/**
 * 普通会话里的派单说明：用户用 @名字 指定了 worker 时，用 commander_dispatch 派出去，不自己动手。
 * 没说 @ 的时候不加这一段——普通会话里小黑还是自己干活。
 */
export function commanderDelegatePrompt(workspaces: { id: string; name: string; path: string }[], currentWorkspace?: string): string {
  const repoList = workspaces.length > 0
    ? workspaces.map((workspace) => `- ${workspace.name}（id: ${workspace.id}，${workspace.path}）`).join('\n')
    : '（还没有绑定的仓库）';
  const where = currentWorkspace
    ? `workspace 不写就默认用当前会话的仓库「${currentWorkspace}」；用户明确说了别的仓库时传仓库名或 id。`
    : '现在是自由对话（没有仓库），workspace 不写默认用 my-agent 仓库；用户说了仓库就传仓库名或 id。';
  return [
    '派单给其他 Agent：用户消息里用 @名字 指定了 worker（@Claude Code、@Codex）时，用 commander_dispatch 把任务派给那个 worker，不要自己动手做——用户就是要让那个 worker 去做。',
    `worker：${agentRoster(COMMANDER_AGENTS.filter((agent) => agent.id !== 'xiaohei'))}。@小黑 就是你自己：用户 @小黑 时直接在当前会话自己做，不用派单。`,
    where,
    '用户没写 @ 名字时，照常自己回答或自己干活，不要主动派单。',
    '已经结束的任务要接着改（用户说「让它再改一下」「接着刚才那个」）时，用 commander_followup(taskId, message) 在那个任务的原会话里续聊，不要重新派单；taskId 可以先 commander_tasks 查。',
    '派完用一句话告诉用户派给了谁、任务 id 是多少，去「指挥官」看进度；然后结束这一轮——不要轮询 commander_tasks 等结果，也不要 sleep 或跑命令去等，任务跑完后系统会自动把结果发回这个会话，到时候你再转告用户。同一轮里派给多个 Agent 的任务会合成一张并行卡，结果全部回来后合并成一条通知发回来，你只汇总说一句。只有用户主动问进度时才用 commander_tasks 查，停止用 commander_stop。',
    '可用的仓库：',
    repoList,
  ].join('\n');
}

// ---- 外部 CLI ----

export type CliSpec = { command: string; args: string[]; env: Record<string, string> };

/** 在 PATH、~/.local/bin、Homebrew 和 nvm 里找一个命令；找不到返回 undefined。 */
export function findCli(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = env.HOME || homedir();
  const dirs = [
    ...(env.PATH ?? '').split(path.delimiter),
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  try {
    const nvm = path.join(home, '.nvm', 'versions', 'node');
    for (const version of readdirSync(nvm)) dirs.push(path.join(nvm, version, 'bin'));
  } catch {
    // 没装 nvm 就算了。
  }
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * 派单默认模型（三个角色默认都走 auto）：
 * 每个指挥官会话可以在队伍卡里单独改（session.commanderModels，见 commander-squad.ts）；
 * 这几个常量是没配时的默认值：
 * - codex：~/.codex/model_catalog.json 里的 auto 模型 id（context_window 1000000）
 * - claude：Claude Code 自己的 auto 写法，`[1m]` 是它认的 1M 上下文写法
 * - xiaohei：应用的默认模型（任务会话绑的会话模型）
 * 指挥官自己的模型不在这里：它跟着会话走，用户在输入框里选。
 */
export const CODEX_MODEL = DEFAULT_DISPATCH_MODELS.codex;
export const CLAUDE_MODEL = DEFAULT_DISPATCH_MODELS.claude;
export const XIAOHEI_TASK_MODEL = DEFAULT_DISPATCH_MODELS.xiaohei;

/**
 * 派给外部 CLI 的思考档位：两家都能收到 max，派单时显式传（claude `--effort`、codex `-c model_reasoning_effort`），
 * 不跟各自本机的全局档位走；模型不支持 max 时 CLI 会回退到它自己的默认档。
 */
export const CLI_EFFORT = 'max';

/** 把任务翻译成要 spawn 的命令和参数。找不到命令返回 undefined。 */
export function cliSpec(
  agent: CommanderAgentId,
  permission: CommanderPermission,
  goal: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  /** 续聊时要接上的会话 id（resume）；不传就是新会话。 */
  resume?: string,
  /** 这次派单用的模型（任务上快照的）；不传就用该角色的默认 auto。 */
  model?: string,
): CliSpec | undefined {
  const chosen = model?.trim() || undefined;
  if (agent === 'claude') {
    const bin = findCli('claude', env);
    if (!bin) return undefined;
    const args = ['-p', goal];
    if (resume) args.push('--resume', resume);
    // --effort 显式传 max（不读 ~/.claude/settings.json 的 effortLevel）；--model 默认带 [1m] 后缀要 1M 上下文。
    args.push('--output-format', 'stream-json', '--verbose', '--model', chosen ?? CLAUDE_MODEL, '--effort', CLI_EFFORT);
    if (permission === 'readonly') args.push('--permission-mode', 'plan');
    else if (permission === 'auto') args.push('--permission-mode', 'acceptEdits');
    else args.push('--dangerously-skip-permissions');
    return { command: bin, args, env: {} };
  }
  if (agent === 'codex') {
    const bin = findCli('codex', env);
    if (!bin) return undefined;
    const codexModel = chosen ?? CODEX_MODEL;
    // codex 的 resume 子命令不认 -C / -s / -c / --dangerously-bypass-approvals-and-sandbox，这些要放在 exec 前面。
    const effort = `model_reasoning_effort="${CLI_EFFORT}"`;
    const args = resume
      ? ['-C', cwd, '-c', effort]
      : ['exec', '--json', '--skip-git-repo-check', '-C', cwd, '-m', codexModel, '-c', effort];
    if (permission === 'readonly') args.push('-s', 'read-only');
    else if (permission === 'auto') args.push('-s', 'workspace-write', '-c', 'approval_policy="never"');
    else args.push('--dangerously-bypass-approvals-and-sandbox');
    if (resume) args.push('exec', 'resume', '--json', '--skip-git-repo-check', '-m', codexModel, resume, goal);
    else args.push(goal);
    return { command: bin, args, env: {} };
  }
  return undefined;
}

export type CliEvent = {
  session?: string;
  text?: string;
  tool?: string;
  result?: string;
  isError?: boolean;
  error?: string;
  /** 这一行带的用量（result / turn.completed 是合计或轮次增量，assistant 是单次响应）。 */
  usage?: CliUsageEvent;
};

type CliUsageCollector = {
  /** 整次运行的合计（result 这类）；后来的覆盖先前的。 */
  total?: CliUsage;
  /** 逐轮累加的增量（codex 的 turn.completed）。 */
  delta?: CliUsage;
  /** 单次模型响应，按响应 id 去重（Claude Code 同一个响应的多个分片 id 相同）。 */
  responses: Map<string, CliUsage>;
  /** 没有 id 的响应：每行都算一次。 */
  anonymous: CliUsage[];
};

function collectCliUsage(collector: CliUsageCollector, event: CliUsageEvent): void {
  if (event.kind === 'total') {
    collector.total = event.usage;
    return;
  }
  if (event.kind === 'delta') {
    collector.delta = addCliUsage(collector.delta, event.usage);
    return;
  }
  if (event.id) {
    if (!collector.responses.has(event.id)) collector.responses.set(event.id, event.usage);
  } else {
    collector.anonymous.push(event.usage);
  }
}

/** 一次 CLI 尝试最终采用的用量：合计优先，其次逐轮增量，最后是去重后的单次响应之和。 */
function resolveCliUsage(collector: CliUsageCollector): CliUsage | undefined {
  if (collector.total) return collector.total;
  if (collector.delta) return collector.delta;
  let sum: CliUsage | undefined;
  for (const usage of collector.responses.values()) sum = addCliUsage(sum, usage);
  for (const usage of collector.anonymous) sum = addCliUsage(sum, usage);
  return sum;
}

/** 解析外部 CLI 的一行输出（stream-json / JSONL）。不认识的行返回 undefined。model 是这次任务用的模型（codex 用量靠它算钱）。 */
export function parseCliLine(agent: CommanderAgentId, line: string, model?: string): CliEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return undefined;
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (agent === 'codex') return parseCodexEvent(data, model);
  return parseClaudeLikeEvent(data);
}

/** Claude Code 的 stream-json 事件结构。 */
function parseClaudeLikeEvent(data: Record<string, unknown>): CliEvent | undefined {
  const type = data.type;
  if (type === 'system' && data.subtype === 'init' && typeof data.session_id === 'string') {
    return { session: data.session_id };
  }
  if (type === 'assistant') {
    const message = data.message as { content?: unknown; id?: unknown; model?: unknown; usage?: unknown } | undefined;
    const blocks = Array.isArray(message?.content) ? (message.content as Record<string, unknown>[]) : [];
    const out: CliEvent = {};
    for (const block of blocks) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) out.text = block.text.trim();
      else if (block.type === 'tool_use' && typeof block.name === 'string') out.tool = `调用 ${block.name}${toolInputDetail(block.input)}`;
    }
    const usage = claudeUsage(message?.usage, typeof message?.model === 'string' ? message.model : undefined);
    if (usage) out.usage = { kind: 'response', ...(typeof message?.id === 'string' ? { id: message.id } : {}), usage };
    return Object.keys(out).length > 0 ? out : undefined;
  }
  if (type === 'result') {
    const result = typeof data.result === 'string' ? data.result.trim() : undefined;
    const errors = Array.isArray(data.errors)
      ? data.errors.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
      : [];
    const isError = data.is_error === true;
    const out: CliEvent = {};
    if (result !== undefined) out.result = result;
    if (isError) {
      out.isError = true;
      out.error = result || errors.join('；') || '任务失败';
    }
    const usage = claudeResultUsage(data);
    if (usage) out.usage = { kind: 'total', usage };
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

/** stream-json 里的 usage 字段（input_tokens 等）→ 应用口径；四项全 0 当没有。 */
function claudeUsage(raw: unknown, model?: string, costUsd?: number): CliUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const table = raw as Record<string, unknown>;
  const input = usageCount(table.input_tokens);
  const output = usageCount(table.output_tokens);
  const cacheRead = usageCount(table.cache_read_input_tokens);
  const cacheWrite = usageCount(table.cache_creation_input_tokens);
  if (input + output + cacheRead + cacheWrite <= 0) return undefined;
  const cost =
    typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(cost !== undefined ? { costUsd: cost } : {}),
    ...(model ? { model } : {}),
  };
}

/** claude 的 result 行：优先用 data.usage + total_cost_usd，缺了从 modelUsage 汇总。 */
function claudeResultUsage(data: Record<string, unknown>): CliUsage | undefined {
  const modelUsageRaw = data.modelUsage && typeof data.modelUsage === 'object' ? data.modelUsage : undefined;
  const modelUsage = modelUsageRaw ? Object.entries(modelUsageRaw as Record<string, unknown>) : [];
  const model = modelUsage[0]?.[0];
  let costUsd =
    typeof data.total_cost_usd === 'number' && Number.isFinite(data.total_cost_usd) && data.total_cost_usd >= 0
      ? data.total_cost_usd
      : undefined;
  if (costUsd === undefined && modelUsage.length > 0) {
    let sum = 0;
    let complete = true;
    for (const [, entry] of modelUsage) {
      const value = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).costUSD : undefined;
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) sum += value;
      else complete = false;
    }
    if (complete) costUsd = sum;
  }
  const direct = claudeUsage(data.usage, model, costUsd);
  if (direct) return direct;
  if (modelUsage.length === 0) return undefined;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  for (const [, entry] of modelUsage) {
    if (!entry || typeof entry !== 'object') continue;
    const table = entry as Record<string, unknown>;
    input += usageCount(table.inputTokens);
    output += usageCount(table.outputTokens);
    cacheRead += usageCount(table.cacheReadInputTokens);
    cacheWrite += usageCount(table.cacheCreationInputTokens);
  }
  if (input + output + cacheRead + cacheWrite <= 0) return undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(model ? { model } : {}),
  };
}

function parseCodexEvent(data: Record<string, unknown>, model?: string): CliEvent | undefined {
  if (data.type === 'thread.started' && typeof data.thread_id === 'string') return { session: data.thread_id };
  if (data.type === 'turn.completed') {
    const usage = codexTurnUsage(data.usage, model);
    return usage ? { usage: { kind: 'delta', usage } } : undefined;
  }
  if (data.type === 'turn.failed') {
    const error = data.error as { message?: unknown } | undefined;
    return { error: typeof error?.message === 'string' ? error.message : '任务失败' };
  }
  if (data.type === 'item.completed' && data.item && typeof data.item === 'object') {
    const item = data.item as Record<string, unknown>;
    if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
      return { text: item.text.trim(), result: item.text.trim() };
    }
    if (item.type === 'command_execution' && typeof item.command === 'string') {
      return { tool: `运行 ${clip(item.command, 120)}` };
    }
    if (item.type === 'file_change' && typeof item.path === 'string') {
      return { tool: `改 ${item.path}` };
    }
    if (item.type === 'error' && typeof item.message === 'string') {
      // codex 启动时会报配置里的旧字段警告，不是任务出错。
      if (/^Codex is ignoring\b/.test(item.message) || item.message.includes('loading hooks from both')) return undefined;
      return { error: item.message };
    }
  }
  return undefined;
}

/** codex 的 turn.completed.usage：input_tokens 含缓存命中，换算成应用口径（input 不含缓存）。 */
/** codex 的 turn.completed.usage：input_tokens 含缓存命中，换算成应用口径（input 不含缓存）。 */
function codexTurnUsage(raw: unknown, model?: string): CliUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const table = raw as Record<string, unknown>;
  const inputTotal = usageCount(table.input_tokens);
  const cacheRead = Math.min(inputTotal, usageCount(table.cached_input_tokens ?? table.cache_read_input_tokens));
  const cacheWrite = usageCount(table.cache_creation_input_tokens);
  const output = usageCount(table.output_tokens);
  const input = Math.max(0, inputTotal - cacheRead);
  if (input + output + cacheRead + cacheWrite <= 0) return undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    model: model?.trim() || CODEX_MODEL,
  };
}

function usageCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function toolInputDetail(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const table = input as Record<string, unknown>;
  const detail = table.command ?? table.file_path ?? table.path ?? table.pattern ?? table.query;
  if (typeof detail === 'string' && detail.trim()) return `：${clip(detail.trim(), 100)}`;
  return '';
}

/** 小黑工具调用的一句话说明（任务进度用）。 */
export function describeTool(name: string, args: unknown): string {
  const table = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  const detail = table.command ?? table.path ?? table.file_path ?? table.pattern ?? table.query ?? table.url;
  const suffix = typeof detail === 'string' && detail.trim() ? `：${clip(detail.trim(), 100)}` : '';
  if (name === 'bash') return `运行命令${suffix}`;
  if (name === 'edit' || name === 'write') return `改文件${suffix}`;
  if (name === 'read') return `看文件${suffix}`;
  if (name === 'search_web') return '联网搜索';
  if (name === 'browser_open' || name === 'browser_navigate') return `打开网页${suffix}`;
  if (name === 'commander_dispatch') return '派单';
  if (name === 'commander_followup') return '续聊任务';
  return `调用 ${name}${suffix}`;
}

function detectAgents(env: NodeJS.ProcessEnv): CommanderAgentView[] {
  const available: Record<CommanderAgentId, boolean> = {
    xiaohei: true,
    claude: Boolean(findCli('claude', env)),
    codex: Boolean(findCli('codex', env)),
  };
  // detail 用能力一句话；不可用时写找不到的命令。
  return COMMANDER_AGENTS.map((agent) => ({
    id: agent.id,
    name: agent.name,
    available: available[agent.id],
    detail: available[agent.id] ? agent.profile : `本机没找到 ${agent.id} 命令`,
  }));
}

/** 任务简报（BRIEF.md）正文：目标、仓库、权限、worktree、同批并行任务和交付单的写法。 */
export function briefText(task: CommanderTaskView, ctx: CommanderBriefContext, siblings: CommanderTaskView[]): string {
  const agent = COMMANDER_AGENTS.find((item) => item.id === task.agent);
  const worker = agent ? `${agent.name}（${task.agent}）` : task.agent;
  const lines: string[] = [
    `# 任务简报 · ${task.id}`,
    '',
    `- 任务：${task.title}`,
    `- Worker：${worker}`,
    `- 权限档：${task.permission}（${PERMISSION_LABEL[task.permission]}）`,
  ];
  if (ctx.workspaceName && ctx.workspacePath) lines.push(`- 仓库：${ctx.workspaceName}（${ctx.workspacePath}）`);
  else lines.push('- 仓库：无（scratch 临时目录）');
  lines.push(`- 工作目录：${ctx.cwd}`);
  if (ctx.worktreeBranch) lines.push(`- 独立 worktree：分支 ${ctx.worktreeBranch}，改动只留在这个目录里，不要合并回主仓库`);
  lines.push('');
  lines.push('## 目标');
  lines.push('');
  lines.push(task.goal.trim());
  lines.push('');
  lines.push('## 同批并行任务');
  lines.push('');
  if (siblings.length === 0) {
    lines.push('这一轮没有同批并行任务，只做上面这一件事。');
  } else {
    lines.push('同一轮派出的任务可能同时在改同一个仓库：只改自己目标里的文件，别动别人范围内的文件。');
    lines.push('');
    for (const sibling of siblings) {
      const name = COMMANDER_AGENTS.find((item) => item.id === sibling.agent)?.name ?? sibling.agent;
      const files = filesInGoal(sibling.goal);
      const scope = `目标摘要：${clip(collapse(sibling.goal), 160)}`;
      lines.push(`- ${name}「${sibling.title}」（${sibling.id}）：${scope}${files.length > 0 ? `（涉及文件：${files.join('、')}）` : ''}`);
    }
  }
  lines.push('');
  lines.push('## 结束时写交付单');
  lines.push('');
  lines.push(`做完（或做不下去）时，把交付单写到 \`${path.join(ctx.taskDir, RECEIPT_FILE)}\`，UTF-8 JSON：`);
  lines.push('');
  lines.push('```json');
  lines.push('{');
  lines.push('  "summary": "改了什么，一句话",');
  lines.push('  "changedFiles": ["相对工作目录的文件路径"],');
  lines.push('  "assumptions": ["你做的假设"],');
  lines.push('  "blocked": ["没做成、卡住的地方"],');
  lines.push('  "artifacts": ["产物路径，比如 preview/x.html"]');
  lines.push('}');
  lines.push('```');
  lines.push('');
  lines.push('- `summary` 必填，其余字段没有就写空数组 `[]`。');
  if (task.permission === 'readonly') {
    lines.push('- 当前是只读档，写不了文件的话不用写这个文件，把摘要和卡住的地方写在回复里就行。');
  } else {
    lines.push(`- 沙箱只允许写工作目录时，写到 \`${path.join(ctx.cwd, FALLBACK_RECEIPT_FILE)}\`，我读完会挪进任务目录并删掉。`);
  }
  lines.push('- 没写这个文件时，会用 git diff 兜底，但摘要和假设就没有了。');
  return lines.join('\n');
}

/** 发给 worker 的指令：原目标前面加 BRIEF 路径，后面加交付单的写法。 */
export function workerGoal(task: CommanderTaskView, briefPath: string, cwd: string): string {
  const taskDir = path.dirname(briefPath);
  const lines = [
    `先读任务简报（目标、仓库、权限、同批并行任务和文件范围都在里面）：${briefPath}`,
    '',
    task.goal.trim(),
    '',
    `结束时把交付单写到 ${path.join(taskDir, RECEIPT_FILE)}，UTF-8 JSON：`,
    '{"summary":"改了什么，一句话","changedFiles":["改过的文件"],"assumptions":["你做的假设"],"blocked":["没做成、卡住的地方"],"artifacts":["产物路径"]}',
    'summary 必填，其余字段没有就空数组。',
  ];
  if (task.permission === 'readonly') {
    lines.push('当前是只读档，写不了文件的话不用写 RECEIPT.json，把摘要和卡住的地方写在回复里。');
  } else {
    lines.push(`如果沙箱只允许写工作目录，就写到 ${path.join(cwd, FALLBACK_RECEIPT_FILE)}，我读完会删掉。`);
  }
  return lines.join('\n');
}

/** 解析 RECEIPT.json 的内容：字段缺了 / 类型不对就归一成空；全空或不是 JSON 对象返回 undefined。 */
export function parseReceipt(text: string): CommanderTaskReceipt | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const table = data as Record<string, unknown>;
  const textField = (value: unknown, max: number): string => (typeof value === 'string' ? clip(collapse(value), max) : '');
  const listField = (value: unknown, maxItems: number, maxChars: number): string[] => {
    if (!Array.isArray(value)) return [];
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => clip(item.trim(), maxChars))
      .filter(Boolean)
      .slice(0, maxItems);
  };
  const receipt: CommanderTaskReceipt = {
    summary: textField(table.summary, 1000),
    changedFiles: listField(table.changedFiles, 100, 300),
    assumptions: listField(table.assumptions, 30, 300),
    blocked: listField(table.blocked, 30, 300),
    artifacts: listField(table.artifacts, 30, 300),
  };
  const empty =
    !receipt.summary &&
    receipt.changedFiles.length === 0 &&
    receipt.assumptions.length === 0 &&
    receipt.blocked.length === 0 &&
    receipt.artifacts.length === 0;
  return empty ? undefined : receipt;
}

async function readReceiptFile(file: string): Promise<{ receipt?: CommanderTaskReceipt; invalid?: boolean }> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return {};
  }
  const receipt = parseReceipt(text);
  return receipt ? { receipt } : { invalid: true };
}

/** 从任务目标里挑出提到的文件路径（同批并行任务的「涉及文件」）。 */
function filesInGoal(goal: string): string[] {
  const found = goal.match(/(?:[A-Za-z0-9_.@-]+\/)+[A-Za-z0-9_.@-]+|[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|css|html|yml|yaml|toml|sh|py|go|java|rs)\b/g) ?? [];
  return [...new Set(found.filter((item) => !item.includes('://') && !item.startsWith('http')))].slice(0, 6);
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** 任务跑完后看工作目录里改了什么：相对 HEAD 的 numstat + 未跟踪文件的行数。 */
export async function gitChanges(cwd: string, baseRef = 'HEAD'): Promise<CommanderTaskChange[] | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'diff', '--numstat', baseRef], { timeout: 8000, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    const changes: CommanderTaskChange[] = [];
    for (const line of stdout.split('\n')) {
      if (!line.trim()) continue;
      const [added, removed, ...rest] = line.split('\t');
      const file = rest.join('\t');
      if (!file) continue;
      changes.push({
        file,
        added: added === '-' ? 0 : Number(added) || 0,
        removed: removed === '-' ? 0 : Number(removed) || 0,
      });
    }
    const { stdout: untracked } = await execFileAsync('git', ['-C', cwd, 'ls-files', '--others', '--exclude-standard'], { timeout: 8000, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    for (const file of untracked.split('\n')) {
      const clean = file.trim();
      if (!clean) continue;
      changes.push({ file: clean, added: await countLines(path.join(cwd, clean)), removed: 0 });
    }
    return changes;
  } catch {
    return undefined;
  }
}

async function countLines(file: string): Promise<number> {
  try {
    const { stat } = await import('node:fs/promises');
    const info = await stat(file);
    if (!info.isFile() || info.size > 1024 * 1024) return 0;
    const text = await readFile(file, 'utf8');
    if (!text) return 0;
    const lines = text.split('\n');
    // 文件末尾有换行时最后一段是空串，不算一行。
    return text.endsWith('\n') ? lines.length - 1 : lines.length;
  } catch {
    return 0;
  }
}

/** 杀掉外部 CLI 及其子进程（它可能自己又起了子进程）。 */
function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (child.pid) process.kill(-child.pid, 'SIGTERM');
    else child.kill('SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch { /* 已经退了 */ }
  }
  const timer = setTimeout(() => {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {
      // 已经退了。
    }
  }, 3000);
  timer.unref();
  child.once('close', () => clearTimeout(timer));
}

function isTerminal(status: CommanderTaskStatus): boolean {
  return status === 'done' || status === 'failed' || status === 'stopped';
}

/** 顺着续聊链（parentTaskId）找到根任务 id：同一条续聊链的续聊用它排队串行。 */
function threadRootId(task: CommanderTaskView, tasks: CommanderTaskView[]): string {
  let current = task;
  const seen = new Set<string>([current.id]);
  while (current.parentTaskId) {
    const parentId = current.parentTaskId;
    if (seen.has(parentId)) return parentId;
    const next = tasks.find((item) => item.id === parentId);
    if (!next) return parentId;
    seen.add(next.id);
    current = next;
  }
  return current.id;
}

/** 顺着续聊链往上找最近的一个会话 id（父任务没记就用祖先的）。 */
function ancestorSessionId(
  task: CommanderTaskView,
  tasks: CommanderTaskView[],
  field: 'sessionId' | 'externalSessionId',
): string | undefined {
  let current: CommanderTaskView | undefined = task;
  const seen = new Set<string>();
  while (current) {
    if (seen.has(current.id)) return undefined;
    seen.add(current.id);
    const value = current[field];
    if (value) return value;
    current = current.parentTaskId ? tasks.find((item) => item.id === current!.parentTaskId) : undefined;
  }
  return undefined;
}

/** 续聊任务的工作目录：沿用父任务的工作目录（worktree 任务接着在同一个 worktree 里干）。 */
function parentCwd(parent: CommanderTaskView, workspace: WorkspaceView | undefined, scratch: string): string {
  if (workspace && parent.worktree) {
    if (parent.worktreeDir) return parent.worktreeDir;
    const branchShort = parent.worktreeBranch?.replace(/^commander\//, '') ?? shortTaskId(parent.id);
    return path.join(workspace.path, '.worktrees', branchShort);
  }
  return workspace?.path ?? scratch;
}

/** 续聊任务继承父任务的 worktree 分支、base 和目录（同一条续聊链共用同一个 worktree）。 */
function inheritedWorktreeInfo(parent: CommanderTaskView, tasks: CommanderTaskView[]): Partial<CommanderTaskView> {
  let current: CommanderTaskView | undefined = parent;
  const seen = new Set<string>();
  while (current) {
    if (seen.has(current.id)) break;
    seen.add(current.id);
    if (current.worktreeBranch || current.worktreeDir) {
      return {
        ...(current.worktreeBranch ? { worktreeBranch: current.worktreeBranch } : {}),
        ...(current.worktreeBaseSha ? { worktreeBaseSha: current.worktreeBaseSha } : {}),
        ...(current.worktreeBaseBranch ? { worktreeBaseBranch: current.worktreeBaseBranch } : {}),
        ...(current.worktreeDir ? { worktreeDir: current.worktreeDir } : {}),
      };
    }
    current = current.parentTaskId ? tasks.find((item) => item.id === current!.parentTaskId) : undefined;
  }
  // 老数据没有分支字段：按父任务的短 id 推出默认分支名，合回时按它找分支和目录。
  return parent.worktree ? { worktreeBranch: `commander/${shortTaskId(parent.id)}` } : {};
}

function shortTaskId(taskId: string): string {
  return taskId.replace(/^task-/, '').slice(0, 8) || taskId.slice(0, 8);
}

/** 工作区是不是 git 仓库（自动 worktree 隔离只在 git 仓库里做）。 */
function isGitRepository(dir: string): boolean {
  return existsSync(path.join(dir, '.git'));
}

type GitRunResult = { ok: boolean; stdout: string; stderr: string; code: number | null; error?: string };

/** 跑一条 git 命令：失败（包括 merge 冲突）不抛错，把 stdout/stderr 带回来交给调用方判断。 */
function runGit(cwd: string, args: string[], timeout = 15_000): Promise<GitRunResult> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { timeout, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const code = typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : null;
        resolve({ ok: false, stdout: stdout ?? '', stderr: stderr ?? '', code, error: error.message });
      } else {
        resolve({ ok: true, stdout: stdout ?? '', stderr: stderr ?? '', code: 0 });
      }
    });
  });
}

function gitFailureDetail(result: { stdout: string; stderr: string; error?: string }): string {
  return [result.stderr.trim(), result.stdout.trim(), result.error ?? ''].map((item) => item.trim()).filter(Boolean).join(' / ') || 'git 命令失败';
}

/** 解析 `git status --porcelain=v1 -z` 的输出成相对路径列表（重命名取新路径，原路径跳过）。 */
function parseStatusZ(output: string): string[] {
  const tokens = output.split('\0');
  const files: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const entry = tokens[index]!;
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const file = entry.slice(3).trim();
    if (file) files.push(file);
    // 重命名 / 复制：后面还跟着原来的路径，跳过它。
    if (xy.includes('R') || xy.includes('C')) index += 1;
  }
  return files;
}

/** 主仓库里未提交的改动（含未跟踪文件）；.worktrees/ 是自己建的隔离目录，不算。 */
async function dirtyWorktreeFiles(repo: string): Promise<string[] | undefined> {
  const result = await runGit(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (!result.ok) return undefined;
  return parseStatusZ(result.stdout).filter((file) => file !== '.worktrees' && !file.startsWith('.worktrees/'));
}

/** 一个分支相对 base 改了哪些文件（不识别重命名：删除和新增都列出来，好判断和主仓库改动的重叠）。 */
async function branchChangedFiles(repo: string, base: string, branch: string): Promise<string[] | undefined> {
  const result = await runGit(repo, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=ACMRDTUXB', base, branch]);
  if (!result.ok) return undefined;
  return [...new Set(result.stdout.split('\0').map((file) => file.trim()).filter(Boolean))];
}

/** 两边都改到的文件：路径相同，或一边的文件 / 目录包住另一边。 */
function overlappingFiles(left: readonly string[], right: readonly string[]): string[] {
  const hits: string[] = [];
  for (const a of left) {
    if (right.some((b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`))) hits.push(a);
  }
  return hits;
}

async function gitMergeBase(repo: string, branchA: string, branchB: string): Promise<string | undefined> {
  const result = await runGit(repo, ['merge-base', branchA, branchB]);
  return result.ok && result.stdout.trim() ? result.stdout.trim() : undefined;
}

type CleanMergeOutcome =
  | { kind: 'merged'; summary: string; commit?: string }
  | { kind: 'conflict'; conflicts: string[] }
  | { kind: 'failed'; error: string };

/** 自动合回算出来的结果：写到任务上的 merge 视图 + 要补的里程碑。 */
type AutoMergeResult = {
  merge: CommanderMergeView;
  events: { text: string; level?: CommanderTaskEventLevel }[];
};

/** 合回冲突的 merge 视图（手动 / 自动合回共用）。 */
function conflictMergeView(targetBranch: string, conflicts: string[], at = new Date().toISOString()): CommanderMergeView {
  return {
    status: 'conflict',
    summary: `合回 ${targetBranch} 有冲突，已暂停：${clip(conflicts.join('、'), 300)}`,
    conflicts,
    at,
  };
}

/** 主仓库干净时做一次真正的 --no-ff merge；有冲突会中止 merge，主仓库保持干净。 */
async function mergeBranchIntoCleanRepo(repo: string, branch: string, targetBranch: string): Promise<CleanMergeOutcome> {
  const identity = await gitIdentityArgs(repo);
  const before = await gitHead(repo);
  const merged = await runGit(repo, [...identity, 'merge', '--no-ff', '--no-edit', branch], 60_000);
  if (!merged.ok) {
    const conflicts = await conflictFiles(repo);
    if (conflicts.length > 0) {
      await runGit(repo, ['merge', '--abort']);
      return { kind: 'conflict', conflicts };
    }
    await abortMergeIfAny(repo);
    return { kind: 'failed', error: clip(gitFailureDetail(merged), 300) };
  }
  const after = await gitHead(repo);
  const changed = Boolean(before && after && before !== after);
  const summary = changed ? `已合回 ${targetBranch}（${after!.slice(0, 8)}）` : `已合回 ${targetBranch}（没有新改动）`;
  return { kind: 'merged', summary, ...(changed && after ? { commit: after } : {}) };
}

/** 读 git 对象（`git show <ref>:<file>`）的原始字节；不存在或读不到返回 undefined。 */
function gitFileAt(repo: string, ref: string, file: string): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', repo, 'show', `${ref}:${file}`],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 15_000 },
      (error, stdout) => resolve(error ? undefined : (stdout as unknown as Buffer)),
    );
  });
}

/** 读文件原始字节；不存在或读不到返回 undefined。 */
async function readOptional(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file);
  } catch {
    return undefined;
  }
}

function sameContent(left: Buffer | undefined, right: Buffer | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.equals(right);
}

/**
 * worktree 工作区的文件是不是已经原样出现在主仓库工作区里（用户手动同步过），
 * 并且至少有一个文件真的相对 base 改过（防止把没改过的文件当成已同步）。
 */
async function changesSyncedToWorkspace(repo: string, worktreeDir: string, base: string, files: readonly string[]): Promise<boolean> {
  let touched = false;
  for (const raw of files) {
    const file = raw.replace(/^\.\//, '').trim();
    if (!file || file.startsWith('..') || path.isAbsolute(file)) return false;
    const fromWorktree = await readOptional(path.join(worktreeDir, file));
    const fromMain = await readOptional(path.join(repo, file));
    if (!sameContent(fromWorktree, fromMain)) return false;
    const fromBase = await gitFileAt(repo, base, file);
    if (!sameContent(fromWorktree, fromBase)) touched = true;
  }
  return touched;
}

/** 判断一个还没合回的 worktree 任务的改动是否已经手动同步进主仓库工作区；是就返回一句已合回说明。 */
async function syncedMergeSummary(task: CommanderTaskView, catalog: CatalogStore): Promise<string | undefined> {
  try {
    const workspace = task.workspaceId ? await catalog.getWorkspace(task.workspaceId) : undefined;
    if (!workspace) return undefined;
    const repo = workspace.path;
    const branch = task.worktreeBranch ?? `commander/${shortTaskId(task.id)}`;
    const worktreeDir = task.worktreeDir ?? path.join(repo, '.worktrees', branch.replace(/^commander\//, ''));
    if (!existsSync(worktreeDir)) return undefined;
    const target = task.worktreeBaseBranch ?? (await gitCurrentBranch(repo)) ?? '工作区';
    const base = await gitMergeBase(repo, target, branch);
    if (!base) return undefined;
    const listed = task.receipt?.changedFiles?.length ? task.receipt.changedFiles : (task.changes ?? []).map((change) => change.file);
    const files = [...new Set(listed)];
    if (files.length === 0) return undefined;
    const synced = await changesSyncedToWorkspace(repo, worktreeDir, base, files);
    return synced ? `已合回 ${target} 工作区（改动已在主仓库）` : undefined;
  } catch {
    return undefined;
  }
}

async function gitDiffBuffer(dir: string, args: string[]): Promise<{ ok: true; data: Buffer } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    execFile('git', ['-C', dir, ...args], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }, (error, stdout, stderr) => {
      if (error) {
        const detail = `${Buffer.isBuffer(stderr) ? stderr.toString('utf8').trim() : ''} ${error.message}`.trim();
        resolve({ ok: false, error: detail });
      } else {
        resolve({ ok: true, data: stdout as unknown as Buffer });
      }
    });
  });
}

/** 把 worktree 分支相对 base 的改动 apply 到主仓库工作区（不动 index、不提交）；失败时给出冲突文件。 */
async function applyBranchChanges(
  repo: string,
  base: string,
  branch: string,
  changed: readonly string[],
): Promise<{ ok: true } | { ok: false; error: string; conflicts: string[] }> {
  const diff = await gitDiffBuffer(repo, ['diff', '--binary', '--no-renames', base, branch]);
  if (!diff.ok) return { ok: false, error: diff.error, conflicts: [] };
  if (diff.data.length === 0) return { ok: true };
  const patchFile = path.join(tmpdir(), `commander-${randomUUID()}.patch`);
  try {
    await writeFile(patchFile, diff.data);
    const check = await runGit(repo, ['apply', '--check', '--whitespace=nowarn', patchFile]);
    if (!check.ok) {
      const detail = gitFailureDetail(check);
      return { ok: false, error: detail, conflicts: applyConflictFiles(detail, changed) };
    }
    const applied = await runGit(repo, ['apply', '--whitespace=nowarn', patchFile]);
    if (!applied.ok) {
      const detail = gitFailureDetail(applied);
      return { ok: false, error: detail, conflicts: applyConflictFiles(detail, changed) };
    }
    return { ok: true };
  } finally {
    await unlink(patchFile).catch(() => undefined);
  }
}

/** 从 git apply 的报错里认出没打上的文件；认不出来就把分支改过的文件都列上。 */
function applyConflictFiles(detail: string, changed: readonly string[]): string[] {
  const hit = changed.filter((file) => detail.includes(file));
  return hit.length > 0 ? hit : [...changed];
}

async function gitCurrentBranch(repo: string): Promise<string | undefined> {
  const result = await runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!result.ok) return undefined;
  const name = result.stdout.trim();
  return name && name !== 'HEAD' ? name : undefined;
}

async function gitHead(repo: string): Promise<string | undefined> {
  const result = await runGit(repo, ['rev-parse', 'HEAD']);
  return result.ok ? result.stdout.trim() || undefined : undefined;
}

/** 仓库没配 user.name / user.email 时，给自动 commit / merge 补一个身份，别因为这台机器没配就合不回去。 */
async function gitIdentityArgs(cwd: string): Promise<string[]> {
  const [name, email] = await Promise.all([
    runGit(cwd, ['config', '--get', 'user.name']),
    runGit(cwd, ['config', '--get', 'user.email']),
  ]);
  const args: string[] = [];
  if (!name.ok || !name.stdout.trim()) args.push('-c', 'user.name=指挥官');
  if (!email.ok || !email.stdout.trim()) args.push('-c', 'user.email=commander@xiaohei.local');
  return args;
}

/** 把 worktree 里还没提交的改动提交到 worktree 分支上（合回前先收进分支）。 */
async function commitWorktreeChanges(dir: string, message: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const status = await runGit(dir, ['status', '--porcelain', '--untracked-files=normal']);
  if (!status.ok) return { ok: false, error: gitFailureDetail(status) };
  if (!status.stdout.trim()) return { ok: true };
  const add = await runGit(dir, ['add', '-A']);
  if (!add.ok) return { ok: false, error: gitFailureDetail(add) };
  const identity = await gitIdentityArgs(dir);
  const commit = await runGit(dir, [...identity, 'commit', '-m', message]);
  if (!commit.ok) return { ok: false, error: gitFailureDetail(commit) };
  return { ok: true };
}

async function conflictFiles(repo: string): Promise<string[]> {
  const result = await runGit(repo, ['diff', '--name-only', '--diff-filter=U']);
  if (result.ok && result.stdout.trim()) {
    return [...new Set(result.stdout.split('\n').map((line) => line.trim()).filter(Boolean))];
  }
  const status = await runGit(repo, ['status', '--porcelain']);
  if (!status.ok) return [];
  return status.stdout
    .split('\n')
    .filter((line) => /^(DD|AU|UD|UA|DU|AA|UU)\s/.test(line))
    .map((line) => line.slice(3).trim())
    .filter(Boolean);
}

async function abortMergeIfAny(repo: string): Promise<void> {
  const mergeHead = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
  if (mergeHead.ok) await runGit(repo, ['merge', '--abort']);
}

/** 读 events.jsonl 里最后一条的 seq（文件没有 / 坏了返回 0）：重启后序号靠它接着往下编。 */
async function lastLoggedEventSeq(taskDir: string): Promise<number> {
  try {
    const text = await readFile(path.join(taskDir, EVENTS_FILE), 'utf8');
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index--) {
      try {
        const parsed = JSON.parse(lines[index]!) as { seq?: unknown };
        if (typeof parsed.seq === 'number' && Number.isFinite(parsed.seq) && parsed.seq > 0) return parsed.seq;
      } catch {
        // 坏行跳过，继续往前找。
      }
    }
  } catch {
    // 还没写过 events.jsonl。
  }
  return 0;
}

/** 老数据里的进度没有序号 / 幂等 id / 级别：按顺序补上（1..n，level 默认 info）。 */
function normalizeTaskEvents(taskId: string, events: unknown): CommanderTaskEvent[] {
  if (!Array.isArray(events)) return [];
  const list: CommanderTaskEvent[] = [];
  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as { seq?: unknown; id?: unknown; at?: unknown; level?: unknown; text?: unknown };
    const text = typeof item.text === 'string' ? item.text : '';
    if (!text) continue;
    const seq = typeof item.seq === 'number' && Number.isFinite(item.seq) && item.seq > 0 ? item.seq : list.length + 1;
    list.push({
      seq,
      id: typeof item.id === 'string' && item.id ? item.id : `${taskId}:${seq}`,
      taskId,
      at: typeof item.at === 'string' ? item.at : new Date().toISOString(),
      level: item.level === 'need_user' ? 'need_user' : 'info',
      text,
    });
  }
  return list;
}

function isTaskView(value: unknown): value is CommanderTaskView {
  if (!value || typeof value !== 'object') return false;
  const task = value as Record<string, unknown>;
  return typeof task.id === 'string' && typeof task.title === 'string' && typeof task.goal === 'string' && typeof task.agent === 'string';
}

function titleFromGoal(goal: string): string {
  const first = goal.split('\n').find((line) => line.trim()) ?? goal;
  const clean = first.replace(/\s+/g, ' ').trim();
  return clean.length > 24 ? `${clean.slice(0, 24)}…` : clean;
}

function clip(text: string, max: number): string {
  const clean = text.trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function stderrTail(stderr: string): string | undefined {
  const lines = stderr.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return undefined;
  return clip(lines.slice(-4).join(' / '), 600);
}

async function gitErrorDetail(error: unknown): Promise<string> {
  if (error && typeof error === 'object') {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string' && stderr.trim()) return clip(stderr.trim().split('\n').slice(-2).join(' / '), 300);
  }
  return errorText(error);
}

function errorText(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}
