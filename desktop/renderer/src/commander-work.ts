// 侧栏会话行尾的工作状态（纯函数）：会话派出去的指挥官任务还在干活时亮绿点，
// 等你确认时亮琥珀点，最近一轮都收工了打完成勾（有失败打感叹号）。
// 任务的数据来自 App 的 commanderView（SSE 实时更新），按发起派单的会话（originSessionId）归。
import type { CommanderTaskView } from '../../../src/desktop/protocol.ts';

/** 有任务没结束：running 是绿点（在跑 / 排队），waiting 是琥珀点（等你确认）。 */
export type WorkLiveMark = 'running' | 'waiting';

/** 一行会话的任务状态；两样都没有就是这个会话还没派过单。 */
export type WorkMarks = {
  /** 还有任务在跑 / 排队，或者有任务等你确认。 */
  live?: WorkLiveMark;
  /** 最近一轮都收工了：kind 是 done / failed，at 是那一刻（毫秒）。 */
  done?: { kind: 'done' | 'failed'; at: number };
};

/** 任务结束（或最后更新）的时刻，毫秒；坏时间当 0。 */
function taskTime(task: CommanderTaskView): number {
  const stamp = Date.parse(task.endedAt ?? task.updatedAt ?? task.createdAt ?? '');
  return Number.isFinite(stamp) ? stamp : 0;
}

/**
 * 按发起会话汇总任务状态，给侧栏行尾的状态图标用：
 * - 还有任务没结束：有等确认的算 waiting（更要紧），否则 running；
 * - 都收工了：只看最近一轮（最新任务所在的那一批，没批次就是它自己）——
 *   这一轮有失败是 failed，有完成的是 done，全是自己停的就不给标记。
 */
export function sessionWorkMarks(tasks: readonly CommanderTaskView[]): Record<string, WorkMarks> {
  const bySession = new Map<string, CommanderTaskView[]>();
  for (const task of tasks) {
    const origin = task.originSessionId;
    if (!origin) continue;
    const list = bySession.get(origin);
    if (list) list.push(task);
    else bySession.set(origin, [task]);
  }
  const marks: Record<string, WorkMarks> = {};
  for (const [sessionId, list] of bySession) {
    if (list.some((task) => task.status === 'gate')) {
      marks[sessionId] = { live: 'waiting' };
      continue;
    }
    if (list.some((task) => task.status === 'running' || task.status === 'queued')) {
      marks[sessionId] = { live: 'running' };
      continue;
    }
    // 最近一轮：最新派出的那个任务所在的批次。
    const newest = list.reduce((latest, task) => (task.createdAt > latest.createdAt ? task : latest), list[0]!);
    const round = newest.batchId ? list.filter((task) => task.batchId === newest.batchId) : [newest];
    const at = Math.max(...round.map(taskTime)) || Date.now();
    if (round.some((task) => task.status === 'failed')) {
      marks[sessionId] = { done: { kind: 'failed', at } };
    } else if (round.some((task) => task.status === 'done')) {
      marks[sessionId] = { done: { kind: 'done', at } };
    }
  }
  return marks;
}

/**
 * 看过的完成勾收掉：seen 是会话 → 已经看过的那个完成时刻（毫秒，只在这次运行里记）。
 * 同一轮收工的勾看过就不再显示；之后又有新的一轮收工（时刻变了）会重新亮起来。
 * 在跑 / 等你确认的标记不受影响。
 */
export function hideSeenWorkDone(
  marks: Readonly<Record<string, WorkMarks>>,
  seen: Readonly<Record<string, number>>,
): Record<string, WorkMarks> {
  const shown: Record<string, WorkMarks> = {};
  for (const [sessionId, mark] of Object.entries(marks)) {
    if (mark.done && seen[sessionId] === mark.done.at) continue;
    shown[sessionId] = mark;
  }
  return shown;
}
