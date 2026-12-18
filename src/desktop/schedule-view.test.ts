import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  deniedTitle,
  durationLabel,
  inboxEntries,
  isScheduledRun,
  resultLabel,
  runLine,
  runsOfTask,
  showsInSidebar,
  whenLabel,
} from '../../desktop/renderer/src/schedule-view.ts';
import type { ScheduledRunMeta, SessionView } from './protocol.ts';

let counter = 0;
function session(extra: Partial<SessionView> = {}, schedule?: Partial<ScheduledRunMeta>): SessionView {
  counter += 1;
  return {
    id: `session-${counter}`,
    workspaceId: null,
    title: '标题',
    createdAt: `2026-12-10T0${counter % 10}:00:00.000Z`,
    updatedAt: '2026-12-10T09:00:00.000Z',
    ...(schedule ? { schedule: { taskId: 'sched-1', taskName: '巡检', plannedAt: '2026-12-10T01:00:00.000Z', result: 'found', ...schedule } } : {}),
    ...extra,
  };
}

describe('isScheduledRun', () => {
  it('定时任务开出来的会话都算（接管的也留在这一组）；普通会话不算', () => {
    assert.equal(isScheduledRun(session()), false);
    assert.equal(isScheduledRun(session({}, { takenOver: true })), true);
    assert.equal(isScheduledRun(session({}, {})), true);
  });
});

describe('showsInSidebar', () => {
  it('普通会话、被接管的和已经有结果的定时会话都列出来', () => {
    assert.equal(showsInSidebar(session()), true);
    assert.equal(showsInSidebar(session({}, { takenOver: true })), true);
    assert.equal(showsInSidebar(session({}, { result: 'found' })), true);
  });

  it('还在跑、没有结果的定时会话先不列，跑完才出现', () => {
    const running = { activeRun: { runId: 'run-1', startedAt: '2026-12-10T01:00:00.000Z' } };
    assert.equal(showsInSidebar(session(running, { result: undefined })), false);
    assert.equal(showsInSidebar(session(running, { result: 'done' })), true);
    // 没有 activeRun 也没有结果（比如 Host 在中途退出过）：列出来，让人看得到。
    assert.equal(showsInSidebar(session({}, { result: undefined })), true);
  });

  it('接管后的定时会话再跑一轮（有 activeRun）也照常列', () => {
    const running = { activeRun: { runId: 'run-2', startedAt: '2026-12-10T01:00:00.000Z' } };
    assert.equal(showsInSidebar(session(running, { takenOver: true, result: undefined })), true);
  });
});

describe('inboxEntries', () => {
  it('只收有结果、没归档、没接管的定时会话；普通会话和「无发现」（已归档）都不在', () => {
    const found = session({ finishedAt: '2026-12-10T01:05:00.000Z' }, { result: 'found' });
    const none = session({ archivedAt: '2026-12-10T01:05:00.000Z' }, { result: 'none' });
    const taken = session({}, { takenOver: true });
    const plain = session();
    const failed = session({}, { result: 'failed', plannedAt: '2026-12-09T01:00:00.000Z' });
    const entries = inboxEntries([plain, none, taken, found, failed]);
    assert.deepEqual(entries.map((entry) => entry.session.id), [found.id, failed.id], '最新的在前');
    assert.equal(entries[0]?.unread, true);
    assert.equal(entries[1]?.unread, false);
  });

  it('还在跑的（没有结果）先不进收件箱；跑完才出现', () => {
    const running = session({ activeRun: { runId: 'run-1', startedAt: '2026-12-10T01:00:00.000Z' } }, { result: undefined });
    assert.deepEqual(inboxEntries([running]), []);
    const finished = session({}, { result: 'done' });
    assert.equal(inboxEntries([finished]).length, 1);
  });

  it('「做完没看」的条目标 unread；点开看过（清掉 finishedAt）就不再标', () => {
    const a = session({ finishedAt: 'x' }, { result: 'found' });
    const read = { ...a, finishedAt: undefined };
    assert.equal(inboxEntries([a])[0]?.unread, true);
    assert.equal(inboxEntries([read])[0]?.unread, false);
  });
});

describe('runsOfTask', () => {
  it('取这个任务的运行，含已归档的和被接管的，最新的在前，限量', () => {
    const old = session({ archivedAt: 'x' }, { plannedAt: '2026-12-08T01:00:00.000Z', result: 'none' });
    const mid = session({}, { plannedAt: '2026-12-09T01:00:00.000Z', takenOver: true });
    const latest = session({}, { plannedAt: '2026-12-10T01:00:00.000Z' });
    const other = session({}, { taskId: 'sched-2' });
    const plain = session();
    const runs = runsOfTask([old, other, mid, plain, latest], 'sched-1');
    assert.deepEqual(runs.map((item) => item.id), [latest.id, mid.id, old.id]);
    assert.equal(runsOfTask([old, mid, latest], 'sched-1', 2).length, 2);
  });
});

describe('文案', () => {
  it('一句话结果：有摘要用摘要，没有用结果名，没结果是在跑', () => {
    assert.equal(runLine({ taskId: 't', taskName: 'n', plannedAt: 'x', result: 'found', summary: '2 个用例失败' }), '2 个用例失败');
    assert.equal(runLine({ taskId: 't', taskName: 'n', plannedAt: 'x', result: 'failed' }), '失败');
    assert.equal(runLine({ taskId: 't', taskName: 'n', plannedAt: 'x' }), '正在运行');
    assert.equal(resultLabel('none'), '无发现');
    assert.equal(resultLabel(undefined), '正在运行');
  });

  it('被拒提示：有原因就逐条列出，没有就是原来的说明', () => {
    const base = { taskId: 't', taskName: 'n', plannedAt: 'x' };
    assert.equal(deniedTitle(base), '无人值守时，需要确认的操作被直接拒绝');
    const title = deniedTitle({ ...base, deniedSamples: ['执行命令：npm test｜审查没做成：20 秒没回来', '读取 ~/.ssh/id_rsa｜敏感路径'] });
    assert.match(title, /执行命令：npm test｜审查没做成：20 秒没回来/);
    assert.match(title, /读取 ~\/\.ssh\/id_rsa｜敏感路径/);
  });

  it('耗时', () => {
    assert.equal(durationLabel(undefined), '');
    assert.equal(durationLabel(400), '不到 1 秒');
    assert.equal(durationLabel(48_000), '48 秒');
    assert.equal(durationLabel(134_000), '2 分 14 秒');
    assert.equal(durationLabel(60_000), '1 分 0 秒');
  });
});

describe('whenLabel', () => {
  const now = new Date(2026, 11, 10, 14, 40); // 周四
  it('今天、昨天、一周内的周几、更早的月日；按日历天，不按 24 小时', () => {
    assert.equal(whenLabel(new Date(2026, 11, 10, 9, 0).toISOString(), now), '今天 09:00');
    assert.equal(whenLabel(new Date(2026, 11, 9, 23, 50).toISOString(), now), '昨天 23:50');
    assert.equal(whenLabel(new Date(2026, 11, 7, 10, 0).toISOString(), now), '周一 10:00');
    assert.equal(whenLabel(new Date(2026, 11, 1, 10, 0).toISOString(), now), '12-01 10:00');
  });

  it('时间在未来（系统时钟被往回调过）：写完整月日，不说「今天」去误导；写坏的返回空串', () => {
    assert.equal(whenLabel(new Date(2026, 11, 11, 9, 0).toISOString(), now), '12-11 09:00');
    assert.equal(whenLabel(new Date(2026, 11, 15, 13, 30).toISOString(), now), '12-15 13:30');
    assert.equal(whenLabel('nope', now), '');
  });
});
