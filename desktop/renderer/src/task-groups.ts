// 并行派单的任务分组（纯函数）：同一轮（同一个 batchId）派出的多个任务合成一张卡。
// 对话里只在两个地方用它：结果通知按任务 id 找回它那一批（画成一张卡），
// 以及还在跑的批次挂在对话末尾显示实时进度。
import type { CommanderTaskView, TimelineItem } from '../../../src/desktop/protocol.ts';

export type TaskGroup = {
  batchId: string;
  /** 发起派单的会话（同一批的任务都在同一个会话里派出）。 */
  originSessionId?: string;
  /** 按派出先后排好的任务。 */
  tasks: CommanderTaskView[];
  total: number;
  /** 还在跑（排队 / 运行 / 等确认）的个数。 */
  active: number;
  done: number;
  failed: number;
  stopped: number;
};

/** 任务结果通知的前缀：单任务的老格式两种，并行批次用 `[并行任务]`。 */
export function isTaskReport(text: string): boolean {
  return text.startsWith('[任务完成]') || text.startsWith('[任务失败]') || text.startsWith('[并行任务]');
}

/** 通知文本里提到的任务 id（`task-xxxx`）。 */
export function taskIdsInReport(text: string): string[] {
  return [...new Set(text.match(/task-[a-z0-9]+/g) ?? [])];
}

function makeGroup(batchId: string, list: CommanderTaskView[]): TaskGroup {
  const tasks = [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const group: TaskGroup = {
    batchId,
    tasks,
    total: tasks.length,
    active: 0,
    done: 0,
    failed: 0,
    stopped: 0,
  };
  const origin = tasks[0]?.originSessionId;
  if (origin) group.originSessionId = origin;
  for (const task of tasks) {
    if (task.status === 'done') group.done += 1;
    else if (task.status === 'failed') group.failed += 1;
    else if (task.status === 'stopped') group.stopped += 1;
    else group.active += 1;
  }
  return group;
}

/** 按 batchId 分组（没有 batchId 的老任务不算），按第一批任务的派出时间排序。 */
export function groupTasksByBatch(tasks: readonly CommanderTaskView[]): TaskGroup[] {
  const map = new Map<string, CommanderTaskView[]>();
  for (const task of tasks) {
    if (!task.batchId) continue;
    const list = map.get(task.batchId);
    if (list) list.push(task);
    else map.set(task.batchId, [task]);
  }
  return [...map.entries()]
    .map(([batchId, list]) => makeGroup(batchId, list))
    .sort((a, b) => a.tasks[0]!.createdAt.localeCompare(b.tasks[0]!.createdAt));
}

/**
 * 一条 `[并行任务]` 通知对应的那一批任务（至少两个）。
 * 用通知里列出的任务 id 去任务列表里找回批次；找不到（任务被删了、老数据）就返回 undefined，回到普通文字卡片。
 */
export function taskGroupOfReport(text: string, tasks: readonly CommanderTaskView[]): TaskGroup | undefined {
  if (!text.startsWith('[并行任务]')) return undefined;
  const ids = new Set(taskIdsInReport(text));
  if (ids.size === 0) return undefined;
  const group = groupTasksByBatch(tasks).find((item) => item.tasks.some((task) => ids.has(task.id)));
  return group && group.total >= 2 ? group : undefined;
}

/**
 * 还挂在对话末尾显示的并行组：同一个会话里派出的、至少两个任务、还有任务在跑、
 * 并且对话里还没出现认领它们的 `[并行任务]` 通知（通知一来就换成定位到对话里的那张卡）。
 */
export function liveTaskGroups(
  tasks: readonly CommanderTaskView[],
  sessionId: string | undefined,
  items: readonly TimelineItem[],
): TaskGroup[] {
  if (!sessionId) return [];
  const reported = new Set<string>();
  for (const item of items) {
    if (item.kind === 'user' && isTaskReport(item.text)) {
      for (const id of taskIdsInReport(item.text)) reported.add(id);
    }
  }
  return groupTasksByBatch(tasks).filter(
    (group) =>
      group.originSessionId === sessionId &&
      group.total >= 2 &&
      group.active > 0 &&
      !group.tasks.some((task) => reported.has(task.id)),
  );
}

/** 任务从开始到结束用了多久；没开始或没结束返回 undefined。 */
export function taskDurationMs(task: CommanderTaskView): number | undefined {
  if (!task.startedAt || !task.endedAt) return undefined;
  const ms = Date.parse(task.endedAt) - Date.parse(task.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/** 任务用时：一分钟内说秒（十秒内带一位小数，像 0.4 秒），再长按分、时、分说。 */
export function formatTaskDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds < 9.95 ? seconds.toFixed(1) : Math.round(seconds)} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  if (minutes < 60) return rest > 0 ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}
