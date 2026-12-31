import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CommanderTaskView, TimelineItem } from './protocol.ts';
import {
  formatTaskDuration,
  groupTasksByBatch,
  liveTaskGroups,
  taskDurationMs,
  taskGroupOfReport,
  taskIdsInReport,
} from '../../desktop/renderer/src/task-groups.ts';

function task(id: string, patch: Partial<CommanderTaskView> = {}): CommanderTaskView {
  return {
    id,
    title: `任务 ${id}`,
    goal: '发一句 hello',
    agent: 'xiaohei',
    workspaceId: null,
    status: 'running',
    permission: 'auto',
    worktree: false,
    createdAt: '2026-12-29T10:00:00.000Z',
    updatedAt: '2026-12-29T10:00:00.000Z',
    events: [],
    ...patch,
  };
}

const report = (ids: string[]): string =>
  `[并行任务] 你这一轮派出的 ${ids.length} 个任务都结束了：\n${ids.map((id) => `- 小黑「任务 ${id}」（${id}）完成：好的`).join('\n')}`;

describe('并行派单的任务分组', () => {
  it('同一批（同一个 batchId）的任务归一组，按派出时间排序并统计各状态', () => {
    const tasks = [
      task('task-aaaa', { batchId: 'b1', createdAt: '2026-12-29T10:00:02.000Z', status: 'done', originSessionId: 'commander' }),
      task('task-bbbb', { batchId: 'b1', createdAt: '2026-12-29T10:00:01.000Z', status: 'running', originSessionId: 'commander' }),
      task('task-cccc', { batchId: 'b1', createdAt: '2026-12-29T10:00:03.000Z', status: 'failed', originSessionId: 'commander' }),
      task('task-dddd', { batchId: 'b2', createdAt: '2026-12-29T10:00:04.000Z', status: 'stopped', originSessionId: 'other' }),
      task('task-eeee', { status: 'done', originSessionId: 'commander' }), // 老任务没有 batchId
    ];
    const groups = groupTasksByBatch(tasks);
    assert.equal(groups.length, 2);
    const first = groups[0]!;
    assert.equal(first.batchId, 'b1');
    assert.equal(first.originSessionId, 'commander');
    assert.deepEqual(first.tasks.map((item) => item.id), ['task-bbbb', 'task-aaaa', 'task-cccc']);
    assert.deepEqual(
      { total: first.total, active: first.active, done: first.done, failed: first.failed, stopped: first.stopped },
      { total: 3, active: 1, done: 1, failed: 1, stopped: 0 },
    );
    assert.equal(groups[1]!.batchId, 'b2');
  });

  it('从 [并行任务] 通知里的任务 id 找回整批；单个任务或认不出来就不出卡片', () => {
    const tasks = [
      task('task-aaaa', { batchId: 'b1', status: 'done' }),
      task('task-bbbb', { batchId: 'b1', status: 'failed' }),
      task('task-cccc', { batchId: 'b1', status: 'done' }),
    ];
    assert.deepEqual(taskIdsInReport(report(['task-aaaa', 'task-bbbb'])), ['task-aaaa', 'task-bbbb']);
    const group = taskGroupOfReport(report(['task-aaaa', 'task-bbbb']), tasks);
    assert.ok(group);
    assert.equal(group.batchId, 'b1');
    assert.equal(group.total, 3, '展示整批，不只是通知里提到的那两个');
    // 单任务的两种老通知不走并行卡
    assert.equal(taskGroupOfReport('[任务完成] 你派给 小黑 的任务「x」（task-aaaa）已经完成。\n结果：\n好', tasks), undefined);
    assert.equal(taskGroupOfReport('[任务失败] 你派给 小黑 的任务「x」（task-bbbb）失败了。\n原因：错', tasks), undefined);
    // 任务列表里找不到（被删了 / 还没拉到）就回退到文字卡片
    assert.equal(taskGroupOfReport(report(['task-zzzz', 'task-yyyy']), tasks), undefined);
  });

  it('还在跑的并行组挂在对话末尾；通知出现（已认领）后不再重复展示', () => {
    const tasks = [
      task('task-aaaa', { batchId: 'b1', status: 'done', originSessionId: 'commander' }),
      task('task-bbbb', { batchId: 'b1', status: 'running', originSessionId: 'commander' }),
      task('task-cccc', { batchId: 'b1', status: 'done', originSessionId: 'commander' }),
      task('task-dddd', { batchId: 'b2', status: 'running', originSessionId: 'other' }),
      task('task-eeee', { batchId: 'b3', status: 'running', originSessionId: 'commander' }), // 只有一个任务，不算并行组
    ];
    const items: TimelineItem[] = [{ id: 'u1', kind: 'user', text: '发 hello', timestamp: 1 }];
    const live = liveTaskGroups(tasks, 'commander', items);
    assert.deepEqual(live.map((group) => group.batchId), ['b1']);
    assert.equal(live[0]!.active, 1);

    const reported: TimelineItem[] = [...items, { id: 'u2', kind: 'user', text: report(['task-aaaa', 'task-bbbb', 'task-cccc']), timestamp: 2 }];
    assert.deepEqual(liveTaskGroups(tasks, 'commander', reported), []);
    // 任务全结束的组也不挂在末尾（通知会把它带进对话）
    const allDone = tasks.map((item) => (item.id === 'task-bbbb' ? { ...item, status: 'done' as const } : item));
    assert.deepEqual(liveTaskGroups(allDone, 'commander', items), []);
  });

  it('任务用时：十秒内带一位小数，再长按秒、分说', () => {
    assert.equal(taskDurationMs(task('t', { startedAt: '2026-12-29T10:00:00.000Z', endedAt: '2026-12-29T10:00:00.400Z' })), 400);
    assert.equal(taskDurationMs(task('t', { startedAt: '2026-12-29T10:00:00.000Z' })), undefined);
    assert.equal(formatTaskDuration(400), '0.4 秒');
    assert.equal(formatTaskDuration(3600), '3.6 秒');
    assert.equal(formatTaskDuration(12_400), '12 秒');
    assert.equal(formatTaskDuration(90_000), '1 分 30 秒');
    assert.equal(formatTaskDuration(3_600_000), '1 小时 0 分');
  });
});
