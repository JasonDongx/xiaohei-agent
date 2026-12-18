import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ScheduledTask } from '../schedule.ts';
import { noticeText } from './schedule-notice.ts';

const task = (extra: Partial<ScheduledTask> = {}): ScheduledTask => ({
  id: 'sched-1',
  name: '每日 CI 巡检',
  prompt: '看一下',
  workspaceId: null,
  when: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' },
  permission: 'readonly',
  quiet: true,
  enabled: true,
  failStreak: 0,
  createdAt: '2026-12-10T00:00:00.000Z',
  ...extra,
});

describe('noticeText', () => {
  it('有发现：标题带任务名，正文是摘要，点击打开那个会话', () => {
    assert.deepEqual(noticeText({ kind: 'found', task: task(), catchUp: false, sessionId: 'session-1', summary: '2 个用例失败' }), {
      title: '每日 CI 巡检：有发现',
      body: '2 个用例失败',
      sessionId: 'session-1',
    });
  });

  it('失败：带连续失败次数和自动停用的提醒', () => {
    const text = noticeText({ kind: 'failed', task: task({ failStreak: 2 }), catchUp: false, sessionId: 'session-2', summary: '失败：模型请求超时' });
    assert.equal(text.title, '每日 CI 巡检：运行失败');
    assert.match(text.body, /模型请求超时（连续失败 2 次，到 3 次会自动停用）/);
    assert.equal(text.sessionId, 'session-2');
  });

  it('已停用：说明原因和怎么恢复；仓库没了和连续失败的说法不同', () => {
    const failures = noticeText({ kind: 'stopped', task: task({ enabled: false, disabledReason: 'failures' }) });
    assert.equal(failures.title, '「每日 CI 巡检」已自动停用');
    assert.match(failures.body, /连续失败 3 次.*重新启用/);
    const missing = noticeText({ kind: 'stopped', task: task({ enabled: false, disabledReason: 'workspace-missing' }) });
    assert.match(missing.body, /仓库已经不在了/);
  });

  it('补跑开始：说明错过了什么，没有会话可点', () => {
    const text = noticeText({ kind: 'catch-up-started', task: task(), plannedAt: new Date(2026, 11, 10, 9, 0) });
    assert.equal(text.title, '小黑在补跑「每日 CI 巡检」');
    assert.match(text.body, /工作日 09:00/);
    assert.equal(text.sessionId, undefined);
  });

  it('正文压成一行并截断，没有摘要时有兜底', () => {
    const long = noticeText({ kind: 'done', task: task(), catchUp: false, summary: `第一行\n第二行 ${'长'.repeat(200)}` });
    assert.ok(!long.body.includes('\n'));
    assert.ok(long.body.length <= 120);
    assert.ok(long.body.endsWith('…'));
    assert.equal(noticeText({ kind: 'found', task: task(), catchUp: false }).body, '打开看看');
  });
});
