// 指挥官右栏（小队 + 任务）的数据整理（纯函数）。
// 把 SSE 推来的 worker 列表和任务列表整理成小队行、进行中 / 已结束的任务条目；
// 同一批（同一个 batchId）派出的并行任务合成一张「并行 · N 个 Agent」卡，单个任务各占一张小卡。
import type {
  CommanderAgentId,
  CommanderAgentView,
  CommanderTaskStatus,
  CommanderTaskView,
} from '../../../src/desktop/protocol.ts';
import { formatTaskDuration, taskDurationMs } from './task-groups.ts';

/** SSE 还没连上时的三个固定 worker（和 Host 的 COMMANDER_AGENTS 一致）。 */
export const FALLBACK_COMMANDER_AGENTS: readonly CommanderAgentView[] = [
  { id: 'xiaohei', name: '小黑', available: true, detail: '应用内新开会话，有记忆、浏览器，会话能在侧栏打开；不确定仓库时先判断' },
  { id: 'claude', name: 'Claude Code', available: true, detail: '大改动、多文件重构、架构' },
  { id: 'codex', name: 'Codex', available: true, detail: '独立实现、第二意见、只读 review' },
];

/** 右栏宽度（px）：和 styles/commander.css 的 --commander-rail-width 保持一致；App 的浮层右移也用它。 */
export const COMMANDER_RAIL_WIDTH = 356;

/** 小队里一个 Agent 的状态：空闲、排队、在跑、等你确认、不可用。 */
export type SquadState = 'idle' | 'queued' | 'running' | 'gate' | 'unavailable';

export type SquadRow = {
  id: CommanderAgentId;
  name: string;
  available: boolean;
  /** Host 给的一句话说明（能力画像；不可用时是找不到命令的原因）。 */
  detail: string;
  state: SquadState;
  /** 当前任务的标题；空闲或不可用时没有。 */
  taskTitle?: string;
  /** 同一 Agent 同时有多个进行中的任务时大于 1。 */
  activeCount: number;
  /** 第二行：有任务时是「空间 · 标题」，空闲 / 不可用时是能力说明。 */
  line: string;
  /** 右侧状态：在跑 / 排队中 / 等你确认 / 空闲 / 不可用。 */
  statusText: string;
};

/** 一个进行中 / 已结束的任务条目：并行组是一整批，单个任务就一个。 */
export type RailTaskEntry = {
  key: string;
  kind: 'group' | 'single';
  /** 按派出时间排好的任务；并行组里是整批。 */
  tasks: CommanderTaskView[];
  /** 还有任务在排队 / 在跑 / 等确认。 */
  active: boolean;
  total: number;
  /** 进行中的任务数（排队 + 在跑 + 等确认）。 */
  running: number;
  gates: number;
  settled: number;
  done: number;
  failed: number;
  stopped: number;
  /** 这一条里最后更新的时间，用来排序。 */
  updatedAt: string;
};

/** 同一 Agent 有多个进行中的任务时先显示哪个：等确认的最要紧，其次在跑，最后排队。 */
const STATUS_PRIORITY: Record<CommanderTaskStatus, number> = {
  gate: 5,
  running: 4,
  queued: 3,
  failed: 2,
  done: 1,
  stopped: 0,
};

function isActiveStatus(status: CommanderTaskStatus): boolean {
  return status === 'queued' || status === 'running' || status === 'gate';
}

function firstLine(text: string | undefined): string {
  return (
    (text ?? '')
      .trim()
      .split('\n')
      .find((line) => line.trim())
      ?.trim() ?? ''
  );
}

/** 小队：四个 Agent 各一行，有进行中的任务就把当前任务和状态挂上去。 */
export function buildSquad(
  agents: readonly CommanderAgentView[],
  tasks: readonly CommanderTaskView[],
): SquadRow[] {
  const list = agents.length > 0 ? agents : FALLBACK_COMMANDER_AGENTS;
  return list.map((agent) => {
    const active = tasks
      .filter((task) => task.agent === agent.id && isActiveStatus(task.status))
      .sort(
        (a, b) =>
          STATUS_PRIORITY[b.status] - STATUS_PRIORITY[a.status] || b.createdAt.localeCompare(a.createdAt),
      );
    const current = active[0];
    if (!current) {
      const state: SquadState = agent.available ? 'idle' : 'unavailable';
      return {
        id: agent.id,
        name: agent.name,
        available: agent.available,
        detail: agent.detail,
        state,
        activeCount: 0,
        line: agent.detail,
        statusText: agent.available ? '空闲' : '不可用',
      };
    }
    const state: SquadState =
      current.status === 'gate' ? 'gate' : current.status === 'running' ? 'running' : 'queued';
    const statusText =
      state === 'gate'
        ? '等你确认'
        : state === 'queued'
          ? '排队中'
          : active.length > 1
            ? `在跑 ${active.length} 个`
            : '在跑';
    const space = current.workspaceName?.trim() || '自由对话';
    return {
      id: agent.id,
      name: agent.name,
      available: agent.available,
      detail: agent.detail,
      state,
      taskTitle: current.title,
      activeCount: active.length,
      line: `${space} · ${current.title}`,
      statusText,
    };
  });
}

function makeEntry(key: string, kind: RailTaskEntry['kind'], list: readonly CommanderTaskView[]): RailTaskEntry {
  const tasks = [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const entry: RailTaskEntry = {
    key,
    kind,
    tasks,
    active: false,
    total: tasks.length,
    running: 0,
    gates: 0,
    settled: 0,
    done: 0,
    failed: 0,
    stopped: 0,
    updatedAt: '',
  };
  for (const task of tasks) {
    if (task.status === 'gate') {
      entry.gates += 1;
      entry.running += 1;
    } else if (task.status === 'running' || task.status === 'queued') {
      entry.running += 1;
    } else {
      entry.settled += 1;
      if (task.status === 'done') entry.done += 1;
      else if (task.status === 'failed') entry.failed += 1;
      else entry.stopped += 1;
    }
    const stamp = [task.updatedAt, task.endedAt ?? '', task.createdAt].sort().at(-1) ?? '';
    if (stamp > entry.updatedAt) entry.updatedAt = stamp;
  }
  entry.active = entry.running > 0;
  return entry;
}

/**
 * 任务栏的两段：进行中、已结束。
 * 同一批里至少两个任务才算并行组（一张卡）；只有一个任务的批次当成普通单任务。
 * 两段都按最后更新时间倒序，正在动的那组排在最前面。
 */
export function buildRailTasks(tasks: readonly CommanderTaskView[]): {
  active: RailTaskEntry[];
  ended: RailTaskEntry[];
} {
  const batches = new Map<string, CommanderTaskView[]>();
  const singles: CommanderTaskView[] = [];
  for (const task of tasks) {
    if (!task.batchId) {
      singles.push(task);
      continue;
    }
    const list = batches.get(task.batchId);
    if (list) list.push(task);
    else batches.set(task.batchId, [task]);
  }
  const entries: RailTaskEntry[] = [];
  for (const [batchId, list] of batches) {
    if (list.length >= 2) entries.push(makeEntry(`group-${batchId}`, 'group', list));
    else singles.push(list[0]!);
  }
  for (const task of singles) entries.push(makeEntry(`task-${task.id}`, 'single', [task]));
  const byUpdated = (a: RailTaskEntry, b: RailTaskEntry): number => b.updatedAt.localeCompare(a.updatedAt);
  return {
    active: entries.filter((entry) => entry.active).sort(byUpdated),
    ended: entries.filter((entry) => !entry.active).sort(byUpdated),
  };
}

/** 并行组的标题：几个任务同名就用这个名字，不同名用第一个加「等 N 个任务」。 */
export function railGroupTitle(entry: RailTaskEntry): string {
  const titles = [...new Set(entry.tasks.map((task) => task.title))];
  const first = entry.tasks[0]?.title ?? '并行任务';
  return titles.length <= 1 ? first : `${first} 等 ${entry.total} 个任务`;
}

/** 并行组第二行：几个在跑、几个已回、有没有等确认或失败。 */
export function railGroupSummary(entry: RailTaskEntry): string {
  const runningNoGate = entry.running - entry.gates;
  if (entry.gates > 0) {
    return runningNoGate > 0 ? `${entry.gates} 个等你确认，${runningNoGate} 个在跑` : `${entry.gates} 个等你确认`;
  }
  if (entry.running > 0) {
    return entry.settled === 0 ? `${entry.running} 个都在跑` : `${entry.settled} 个已回，${entry.running} 个在跑`;
  }
  if (entry.failed === 0 && entry.stopped === 0) return `✓ ${entry.total}/${entry.total} 已回`;
  const parts = [`${entry.settled}/${entry.total} 已结束`];
  if (entry.failed > 0) parts.push(`${entry.failed} 个失败`);
  if (entry.stopped > 0) parts.push(`${entry.stopped} 个已停止`);
  return parts.join(' · ');
}

/** 单任务第二行：完成 / 失败带一句结果，在跑带一句进度。 */
export function railTaskSummary(task: CommanderTaskView): string {
  if (task.status === 'gate') {
    const what = task.approval?.title || firstLine(task.progress) || '有个操作等你确认';
    return `等你确认 · ${what}`;
  }
  if (task.status === 'done') {
    const result = firstLine(task.result);
    return result ? `✓ 完成 · ${result}` : '✓ 完成';
  }
  if (task.status === 'failed') {
    const reason = firstLine(task.error);
    return reason ? `✗ 失败 · ${reason}` : '✗ 失败';
  }
  if (task.status === 'stopped') return '已停止';
  if (task.status === 'queued') return '排队中';
  return firstLine(task.progress) || '已派出，等它回话';
}

/** 单任务右上角：进行中显示它在哪个空间跑，已结束显示用时。 */
export function railTaskRight(task: CommanderTaskView): string {
  if (isActiveStatus(task.status)) return task.workspaceName?.trim() || '自由对话';
  const duration = taskDurationMs(task);
  return duration === undefined ? '已结束' : formatTaskDuration(duration);
}

/** 右栏任务卡上的 worktree 状态：隔离中 / 待合回 / 已合回 / 冲突。 */
export type RailWorktreeState = {
  kind: 'isolated' | 'pending' | 'merged' | 'conflict';
  /** 状态标签，比如「worktree 隔离」「待合回」「已合回」「冲突 · 2 个文件」。 */
  label: string;
  /** worktree 分支名（老任务没有就是 undefined）。 */
  branch?: string;
  /** 冲突文件（相对仓库根）。 */
  conflicts: string[];
  /** 合回结果 / 冲突提示。 */
  detail?: string;
  /** 能不能点「合回」。 */
  canMerge: boolean;
};

/** 一个任务在右栏上的 worktree / 合回状态；没有 worktree 的任务返回 undefined。 */
export function railWorktreeState(task: CommanderTaskView): RailWorktreeState | undefined {
  if (!task.worktree && !task.worktreeBranch) return undefined;
  const branch = task.worktreeBranch;
  const common = branch ? { branch } : {};
  if (task.merge?.status === 'merged') {
    return {
      kind: 'merged',
      label: '已合回',
      ...common,
      conflicts: [],
      ...(task.merge.summary ? { detail: task.merge.summary } : {}),
      canMerge: false,
    };
  }
  if (task.merge?.status === 'conflict') {
    const conflicts = task.merge.conflicts ?? [];
    return {
      kind: 'conflict',
      label: conflicts.length > 0 ? `冲突 · ${conflicts.length} 个文件` : '冲突',
      ...common,
      conflicts,
      ...(task.merge.summary ? { detail: task.merge.summary } : {}),
      canMerge: false,
    };
  }
  if (isActiveStatus(task.status)) {
    return { kind: 'isolated', label: 'worktree 隔离', ...common, conflicts: [], canMerge: false };
  }
  return {
    kind: 'pending',
    label: '待合回',
    ...common,
    conflicts: task.merge?.conflicts ?? [],
    ...(task.merge?.summary ? { detail: task.merge.summary } : {}),
    canMerge: true,
  };
}
