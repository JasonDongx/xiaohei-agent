import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CommanderTaskView } from './protocol.ts';
import { hideSeenWorkDone, sessionWorkMarks } from '../../desktop/renderer/src/commander-work.ts';

function task(id: string, patch: Partial<CommanderTaskView> = {}): CommanderTaskView {
  return {
    id,
    title: `任务 ${id}`,
    goal: '做点事',
    agent: 'xiaohei',
    workspaceId: null,
    status: 'done',
    permission: 'auto',
    worktree: false,
    createdAt: '2026-12-31T10:00:00.000Z',
    updatedAt: '2026-12-31T10:00:00.000Z',
    events: [],
    ...patch,
  };
}

describe('侧栏会话行尾的工作状态（commander-work）', () => {
  it('没派过单的会话没有标记', () => {
    assert.deepEqual(sessionWorkMarks([]), {});
    assert.deepEqual(sessionWorkMarks([task('t1', { originSessionId: undefined })]), {});
  });

  it('有任务在跑 / 排队：绿点', () => {
    assert.deepEqual(sessionWorkMarks([task('t1', { originSessionId: 's1', status: 'running' })]), {
      s1: { live: 'running' },
    });
    assert.deepEqual(sessionWorkMarks([task('t1', { originSessionId: 's1', status: 'queued' })]), {
      s1: { live: 'running' },
    });
  });

  it('有任务等你确认：琥珀点，比在跑更要紧', () => {
    const marks = sessionWorkMarks([
      task('t1', { originSessionId: 's1', status: 'running' }),
      task('t2', { originSessionId: 's1', status: 'gate' }),
    ]);
    assert.deepEqual(marks, { s1: { live: 'waiting' } });
  });

  it('最近一轮都收工：完成勾，时刻取这一轮最后结束的时间', () => {
    const marks = sessionWorkMarks([
      task('t1', {
        originSessionId: 's1',
        status: 'done',
        batchId: 'b1',
        endedAt: '2026-12-31T10:05:00.000Z',
      }),
      task('t2', {
        originSessionId: 's1',
        status: 'done',
        batchId: 'b1',
        createdAt: '2026-12-31T10:01:00.000Z',
        endedAt: '2026-12-31T10:06:00.000Z',
      }),
    ]);
    assert.deepEqual(marks, { s1: { done: { kind: 'done', at: Date.parse('2026-12-31T10:06:00.000Z') } } });
  });

  it('最近一轮有失败：打失败标记', () => {
    const marks = sessionWorkMarks([
      task('t1', { originSessionId: 's1', status: 'failed', batchId: 'b1' }),
      task('t2', { originSessionId: 's1', status: 'done', batchId: 'b1', createdAt: '2026-12-31T10:01:00.000Z' }),
    ]);
    assert.equal(marks.s1?.done?.kind, 'failed');
    assert.equal(marks.s1?.live, undefined);
  });

  it('只看最近一轮：更早那轮失败过，新的一轮都成了还是完成勾', () => {
    const marks = sessionWorkMarks([
      task('old', {
        originSessionId: 's1',
        status: 'failed',
        batchId: 'b1',
        createdAt: '2026-12-31T09:00:00.000Z',
      }),
      task('new', {
        originSessionId: 's1',
        status: 'done',
        batchId: 'b2',
        createdAt: '2026-12-31T10:00:00.000Z',
      }),
    ]);
    assert.equal(marks.s1?.done?.kind, 'done');
  });

  it('全是自己停的：不给标记', () => {
    assert.deepEqual(sessionWorkMarks([task('t1', { originSessionId: 's1', status: 'stopped' })]), {});
  });

  it('不同会话互不串', () => {
    const marks = sessionWorkMarks([
      task('a', { originSessionId: 's1', status: 'running' }),
      task('b', { originSessionId: 's2', status: 'done' }),
    ]);
    assert.equal(marks.s1?.live, 'running');
    assert.equal(marks.s2?.done?.kind, 'done');
  });

  it('看过的完成勾收掉，没看过、在跑的照旧显示', () => {
    const endedAt = '2026-12-31T10:06:00.000Z';
    const marks = sessionWorkMarks([
      task('t1', { originSessionId: 's1', status: 'done', batchId: 'b1', endedAt }),
      task('t2', { originSessionId: 's2', status: 'failed', batchId: 'b2', endedAt }),
      task('t3', { originSessionId: 's3', status: 'running' }),
    ]);
    assert.deepEqual(hideSeenWorkDone(marks, { s1: Date.parse(endedAt), s2: Date.parse(endedAt) }), {
      s3: { live: 'running' },
    });
  });

  it('看过之后又来一轮收工：完成勾重新亮起来', () => {
    const seen = { s1: Date.parse('2026-12-31T10:06:00.000Z') };
    const marks = sessionWorkMarks([
      task('t1', {
        originSessionId: 's1',
        status: 'done',
        batchId: 'b2',
        createdAt: '2026-12-31T11:00:00.000Z',
        endedAt: '2026-12-31T11:05:00.000Z',
      }),
    ]);
    assert.equal(hideSeenWorkDone(marks, seen).s1?.done?.kind, 'done');
  });
});
