// 指挥官右栏「指挥链」的数据整理（纯函数）：四张 Agent 卡的状态 / 当前任务 / 今日用量、
// 指挥官卡的状态与合计，以及详情面板里默认看哪个任务。
// 数据来自 App 的 commanderView（SSE 实时更新），今天的边界按浏览器本地日期 0:00 算。
import type {
  CommanderAgentId,
  CommanderAgentView,
  CommanderTaskView,
  CommanderTodayUsageView,
  CommanderUsageView,
} from '../../../src/desktop/protocol.ts';
import { DEFAULT_COMMANDER_SQUAD, squadMembers } from '../../../src/desktop/commander-squad.ts';
import { compactNumber } from './format.ts';
import { FALLBACK_COMMANDER_AGENTS } from './commander-rail.ts';

export const CHAIN_AGENT_IDS: readonly CommanderAgentId[] = ['xiaohei', 'claude', 'codex'];

export const CHAIN_AGENT_NAMES: Record<CommanderAgentId, string> = {
  xiaohei: '小黑',
  claude: 'Claude Code',
  codex: 'Codex',
};

/** Agent 卡片 / 详情头上的角色小标签。 */
export const CHAIN_AGENT_ROLES: Record<CommanderAgentId, string> = {
  xiaohei: '应用内 · 有记忆',
  claude: '大改动 · 重构',
  codex: '独立实现 · review',
};

/** 一张 Agent 卡的状态：待命、排队中、运行中、等你确认、已完成、失败、已停止、不可用。 */
export type ChainAgentState = 'idle' | 'queued' | 'running' | 'gate' | 'done' | 'failed' | 'stopped' | 'unavailable';

/** 数据链连线的色调：运行中（带流动点）/ 已完成 / 等你确认（琥珀色）/ 待命（灰色）。 */
export type ChainTone = 'idle' | 'running' | 'done' | 'paused';

export type ChainAgent = {
  id: CommanderAgentId;
  name: string;
  role: string;
  /** Host 给的能力说明；不可用时是找不到命令的原因。 */
  detail: string;
  available: boolean;
  state: ChainAgentState;
  statusText: string;
  tone: ChainTone;
  /** 当前任务：有进行中的取进行中的（等确认 > 运行 > 排队），没有就取今天最后结束的那个。 */
  task?: CommanderTaskView;
  /** 当前任务一句话；空闲 / 未入队 / 不可用时是空态文案。 */
  taskLine: string;
  usage: CommanderUsageView;
  /** 今天派给它的任务数（按派出时间算今天）。 */
  todayCount: number;
  /** 这类角色在队伍里的成员（最多 4 个）；空数组 = 未入队。 */
  members: ChainMember[];
};

/** 指挥链卡内一个成员（实例）的状态。 */
export type ChainMember = {
  /** 成员 id：`<角色>-<序号>`。 */
  id: string;
  /** 显示名：单人队用原名，多人带序号（小黑 2）。 */
  name: string;
  index: number;
  state: ChainAgentState;
  statusText: string;
  /** 该成员当前进行中的任务数。 */
  activeCount: number;
  task?: CommanderTaskView;
};

export type CommanderCardState = {
  statusText: string;
  /** 正在思考 / 在统筹（绿点 + working 状态）。 */
  working: boolean;
  /** 有任务等你确认（琥珀色状态）。 */
  paused: boolean;
  footLine: string;
};

/** 空的今日用量（没连上 SSE 或 Host 没给 usage 时兜底）。 */
export function emptyUsageView(): CommanderUsageView {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    tokens: 0,
    costUsd: 0,
    responses: 0,
    available: true,
  };
}

/** 本地日期 yyyy-MM-dd。 */
export function localDayKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 没有 usage 时的今日用量（四个 Agent 都是 0，日期用本地今天）。 */
export function emptyTodayUsage(now = new Date()): CommanderTodayUsageView {
  const agents = {} as Record<CommanderAgentId, CommanderUsageView>;
  for (const id of CHAIN_AGENT_IDS) agents[id] = emptyUsageView();
  return { date: localDayKey(now), commander: emptyUsageView(), agents, total: emptyUsageView() };
}

export function isActiveTask(task: CommanderTaskView): boolean {
  return task.status === 'queued' || task.status === 'running' || task.status === 'gate';
}

export function taskStateOf(task: CommanderTaskView): ChainAgentState {
  if (task.status === 'gate') return 'gate';
  if (task.status === 'running') return 'running';
  if (task.status === 'queued') return 'queued';
  if (task.status === 'done') return 'done';
  if (task.status === 'failed') return 'failed';
  return 'stopped';
}

export function taskStatusText(task: CommanderTaskView): string {
  if (task.status === 'gate') return '等你确认';
  if (task.status === 'running') return '运行中';
  if (task.status === 'queued') return '排队中';
  if (task.status === 'done') return '已完成';
  if (task.status === 'failed') return '失败';
  return '已停止';
}

export function chainStateText(state: ChainAgentState): string {
  switch (state) {
    case 'gate':
      return '等你确认';
    case 'running':
      return '运行中';
    case 'queued':
      return '排队中';
    case 'done':
      return '已完成';
    case 'failed':
      return '失败';
    case 'stopped':
      return '已停止';
    case 'unavailable':
      return '不可用';
    default:
      return '待命';
  }
}

/** 状态对应的连线色调：等确认是琥珀色，运行 / 排队走绿色，完成是静态绿，其余灰色。 */
export function chainToneOf(state: ChainAgentState): ChainTone {
  if (state === 'gate') return 'paused';
  if (state === 'running' || state === 'queued') return 'running';
  if (state === 'done') return 'done';
  return 'idle';
}

function dayKeyOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const stamp = Date.parse(value);
  if (!Number.isFinite(stamp)) return undefined;
  return localDayKey(new Date(stamp));
}

function taskStampOf(task: CommanderTaskView): string {
  return task.endedAt ?? task.updatedAt ?? task.startedAt ?? task.createdAt;
}

/** 某个 Agent 的全部任务，新的在前。 */
export function tasksForAgent(tasks: readonly CommanderTaskView[], agentId: CommanderAgentId): CommanderTaskView[] {
  return tasks.filter((task) => task.agent === agentId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function activePriority(task: CommanderTaskView): number {
  if (task.status === 'gate') return 3;
  if (task.status === 'running') return 2;
  if (task.status === 'queued') return 1;
  return 0;
}

/** 某个 Agent 的当前任务：进行中的优先（等确认 > 运行 > 排队，新的优先），否则今天最后结束的那个。 */
export function defaultTaskForAgent(
  tasks: readonly CommanderTaskView[],
  agentId: CommanderAgentId,
  now = new Date(),
): CommanderTaskView | undefined {
  const mine = tasksForAgent(tasks, agentId);
  const active = mine
    .filter(isActiveTask)
    .sort((a, b) => activePriority(b) - activePriority(a) || b.createdAt.localeCompare(a.createdAt))[0];
  if (active) return active;
  const today = localDayKey(now);
  return mine.find((task) => dayKeyOf(taskStampOf(task)) === today);
}

/** 今天派出的任务（按 createdAt 的本地日期）。 */
export function tasksCreatedToday(tasks: readonly CommanderTaskView[], now = new Date()): CommanderTaskView[] {
  const today = localDayKey(now);
  return tasks.filter((task) => dayKeyOf(task.createdAt) === today);
}

/** 四张 Agent 卡的数据；squad 是当前会话的队伍（不传按默认四人算）。 */
export function chainAgentCards(
  agents: readonly CommanderAgentView[],
  tasks: readonly CommanderTaskView[],
  usage: CommanderTodayUsageView | undefined,
  now = new Date(),
  squad: readonly string[] = DEFAULT_COMMANDER_SQUAD,
): ChainAgent[] {
  const list = agents.length > 0 ? agents : FALLBACK_COMMANDER_AGENTS;
  const today = localDayKey(now);
  const todayTasks = tasksCreatedToday(tasks, now);
  const defs = squadMembers(squad);
  return list.map((agent) => {
    const mine = tasksForAgent(tasks, agent.id);
    const active = mine
      .filter(isActiveTask)
      .sort((a, b) => activePriority(b) - activePriority(a) || b.createdAt.localeCompare(a.createdAt));
    const current =
      active[0] ?? mine.find((task) => dayKeyOf(taskStampOf(task)) === today);
    const mineDefs = defs.filter((def) => def.kind === agent.id);
    const firstId = mineDefs[0]?.id;
    // 每个成员自己的状态：老任务没有 memberId，算在同类第一个成员名下（默认四人时就只有一位）。
    const members: ChainMember[] = mineDefs.map((def) => {
      const own = mine.filter((task) => task.memberId === def.id || (!task.memberId && def.id === firstId));
      const ownActive = own
        .filter(isActiveTask)
        .sort((a, b) => activePriority(b) - activePriority(a) || b.createdAt.localeCompare(a.createdAt));
      const ownTask = ownActive[0] ?? own.find((task) => dayKeyOf(taskStampOf(task)) === today);
      const ownState: ChainAgentState = ownTask ? taskStateOf(ownTask) : agent.available ? 'idle' : 'unavailable';
      return {
        id: def.id,
        name: def.name,
        index: def.index,
        state: ownState,
        statusText: chainStateText(ownState),
        activeCount: ownActive.length,
        ...(ownTask ? { task: ownTask } : {}),
      };
    });
    let state: ChainAgentState;
    if (current) state = taskStateOf(current);
    else state = agent.available ? 'idle' : 'unavailable';
    let statusText = chainStateText(state);
    let taskLine = current
      ? current.title
      : agent.available
        ? '等指挥官派单'
        : agent.detail;
    // 这类角色不在队伍里（0 人）：不出现在可派名单里，卡上标未入队。
    if (mineDefs.length === 0 && !current) {
      statusText = agent.available ? '未入队' : '不可用';
      taskLine = agent.available ? '未入队 · 点「调整」加进队伍' : agent.detail;
    }
    return {
      id: agent.id,
      name: agent.name,
      role: CHAIN_AGENT_ROLES[agent.id],
      detail: agent.detail,
      available: agent.available,
      state,
      statusText,
      tone: chainToneOf(state),
      ...(current ? { task: current } : {}),
      taskLine,
      usage: usage?.agents[agent.id] ?? emptyUsageView(),
      todayCount: todayTasks.filter((task) => task.agent === agent.id).length,
      members,
    };
  });
}

/** 指挥官卡的状态和底下的一句话。 */
export function commanderCardState(
  tasks: readonly CommanderTaskView[],
  running: boolean,
  now = new Date(),
): CommanderCardState {
  if (running) {
    return { statusText: '思考中…', working: true, paused: false, footLine: '正在理解你的话…' };
  }
  const today = tasksCreatedToday(tasks, now);
  const active = tasks.filter(isActiveTask);
  const gates = active.filter((task) => task.status === 'gate');
  const inFlight = active.filter((task) => task.status === 'running' || task.status === 'queued');
  if (gates.length > 0) {
    const others = inFlight.length > 0 ? `，${inFlight.length} 单在跑` : '';
    return {
      statusText: '等你确认',
      working: false,
      paused: true,
      footLine: `${gates.length} 单等你确认${others}`,
    };
  }
  if (inFlight.length > 0) {
    const agentCount = new Set(inFlight.map((task) => task.agent)).size;
    return {
      statusText: `统筹中 · ${inFlight.length} 单在跑`,
      working: true,
      paused: false,
      footLine: `盯着 ${agentCount} 个 agent`,
    };
  }
  const done = today.filter((task) => task.status === 'done');
  const settledToday = today.length > 0 && today.every((task) => !isActiveTask(task));
  if (settledToday && done.length > 0) {
    return {
      statusText: '已汇总',
      working: false,
      paused: false,
      footLine: `今日 ${done.length}/${today.length} 单已回`,
    };
  }
  return { statusText: '待命', working: false, paused: false, footLine: '等你的下一句话' };
}

export type TodayTaskStats = {
  total: number;
  done: number;
  failed: number;
  stopped: number;
  gate: number;
  running: number;
};

/** 今日派单概况：今天派出的任务各状态计数（排队 + 在跑算 running）。 */
export function todayTaskStats(tasks: readonly CommanderTaskView[], now = new Date()): TodayTaskStats {
  const stats: TodayTaskStats = { total: 0, done: 0, failed: 0, stopped: 0, gate: 0, running: 0 };
  for (const task of tasksCreatedToday(tasks, now)) {
    stats.total += 1;
    if (task.status === 'done') stats.done += 1;
    else if (task.status === 'failed') stats.failed += 1;
    else if (task.status === 'stopped') stats.stopped += 1;
    else if (task.status === 'gate') stats.gate += 1;
    else stats.running += 1;
  }
  return stats;
}

/** token 数：1.2K / 71.4M（和界面上其它数字一样折成 K / M）。 */
export function formatUsageTokens(tokens: number): string {
  return compactNumber(Math.max(0, Math.round(tokens)));
}

/** 费用：美元两位小数；很小的非零费用保留四位，免得显示成 $0.00；拿不到就显示 —。 */
export function formatUsageCost(costUsd: number | undefined): string {
  if (costUsd === undefined || !Number.isFinite(costUsd)) return '—';
  const value = Math.max(0, costUsd);
  if (value === 0) return '$0.00';
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

/** 卡片 / 详情上的「今日 12.3K tok · $0.05」：不可用时费用显示「不可用」。 */
export type UsageMetric = {
  tokensText: string;
  costText: string;
  unavailable: boolean;
  note?: string;
};

export function usageMetric(usage: CommanderUsageView | undefined): UsageMetric {
  const value = usage ?? emptyUsageView();
  const unavailable = !value.available;
  const note = value.note;
  const zero = value.tokens === 0 && value.responses === 0;
  const costText = unavailable && zero ? '不可用' : formatUsageCost(value.costUsd);
  return {
    tokensText: formatUsageTokens(value.tokens),
    costText,
    unavailable,
    ...(note ? { note } : {}),
  };
}

/** 某个分项占今日合计 token 的比例（0-100，四舍五入）。 */
export function usagePercent(totalTokens: number, tokens: number): number {
  if (totalTokens <= 0 || tokens <= 0) return 0;
  return Math.round((tokens / totalTokens) * 100);
}

/** 事件 / 任务时间：本地 HH:mm:ss（只显示时分秒，够看步骤流）。 */
export function formatClock(at: string | undefined): string {
  if (!at) return '';
  const stamp = Date.parse(at);
  if (!Number.isFinite(stamp)) return '';
  const date = new Date(stamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 今日用量悬停说明：有 note 用 note；有记录但费用缺省（缺模型单价）时补一句。 */
export function usageHint(usage: CommanderUsageView | undefined): string | undefined {
  if (!usage) return undefined;
  if (usage.note) return usage.note;
  if (usage.responses > 0 && usage.costUsd === undefined) return '部分记录缺模型单价，费用算不出来';
  return undefined;
}

/** 权限档的短文字（详情里的任务信息行用）。 */
export function permissionText(permission: CommanderTaskView['permission']): string {
  if (permission === 'readonly') return '只读';
  if (permission === 'full') return '全自动';
  return '自动';
}
