import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { homeSections, phoneSessions, RECENT_LIMIT } from './phone-sessions.ts';
import type { SessionView } from './protocol.ts';

function session(id: string, patch: Partial<SessionView> = {}): SessionView {
  return {
    id,
    workspaceId: null,
    title: `会话 ${id}`,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-02T00:00:00Z',
    ...patch,
  };
}

/** 第 n 个会话，n 越大越新。 */
const nth = (n: number, patch: Partial<SessionView> = {}) =>
  session(`s${n}`, { updatedAt: new Date(Date.UTC(2026, 11, 1) + n * 60_000).toISOString(), ...patch });

const ids = (list: readonly SessionView[]) => list.map((item) => item.id);

describe('phoneSessions', () => {
  it('手机不显示的不发：归档的、没用过的空会话、没人接管的定时任务记录', () => {
    const list = [
      nth(1),
      nth(2, { archivedAt: '2026-12-03T00:00:00Z' }),
      nth(3, { title: '新会话', createdAt: '2026-12-02T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z' }),
      nth(4, { schedule: { taskId: 't', taskName: '日报', takenOver: false } as never }),
      nth(5, { schedule: { taskId: 't', taskName: '日报', takenOver: true } as never }),
    ];
    assert.deepEqual(ids(phoneSessions(list)), ['s1', 's5']);
  });

  it(`只留最近 ${RECENT_LIMIT} 条，置顶的优先；在跑和在等确认的不受这个限制`, () => {
    const list = Array.from({ length: 60 }, (_, index) => nth(index));
    list[0] = nth(0, { pinnedAt: '2026-12-05T00:00:00Z' });
    list[1] = nth(1, { activeRun: { runId: 'r1', startedAt: '2026-12-02T00:00:00Z' } });
    list[2] = nth(2, { activeRun: { runId: 'r2', startedAt: '2026-12-02T00:00:00Z', waiting: { count: 1, title: '要确认' } } });
    const sent = ids(phoneSessions(list));
    assert.ok(sent.includes('s0'), '最老但置顶：留');
    assert.ok(sent.includes('s1') && sent.includes('s2'), '在跑、在等确认：留');
    assert.equal(sent.length, RECENT_LIMIT + 2, '40 条最近（含置顶）加 2 个在跑的');
    assert.ok(!sent.includes('s3'), '又老又普通：不发');
    assert.ok(sent.includes('s59'));
  });

  it('include 的会话一定带上，哪怕它很老、已归档；不存在的 id 没影响', () => {
    const list = Array.from({ length: 50 }, (_, index) => nth(index));
    list[3] = nth(3, { archivedAt: '2026-12-03T00:00:00Z' });
    assert.ok(ids(phoneSessions(list, 's0')).includes('s0'));
    assert.ok(ids(phoneSessions(list, 's3')).includes('s3'));
    assert.equal(phoneSessions(list, 'nope').length, phoneSessions(list).length);
  });

  it('保持传入的顺序，不改会话本身', () => {
    const list = [nth(9), nth(5), nth(7)];
    const sent = phoneSessions(list);
    assert.deepEqual(ids(sent), ['s9', 's5', 's7']);
    assert.strictEqual(sent[0], list[0]);
  });

  it('手机端拿到瘦身后的列表，首页显示的内容和拿到全量时完全一样', () => {
    const list = Array.from({ length: 120 }, (_, index) => nth(index));
    for (const index of [4, 19, 77]) list[index] = nth(index, { archivedAt: '2026-12-03T00:00:00Z' });
    list[30] = nth(30, { pinnedAt: '2026-12-05T00:00:00Z' });
    list[2] = nth(2, { activeRun: { runId: 'r1', startedAt: '2026-12-02T00:00:00Z' } });
    const full = homeSections(list);
    const slim = homeSections(phoneSessions(list, 's5'));
    assert.deepEqual(ids(slim.waiting), ids(full.waiting));
    assert.deepEqual(ids(slim.running), ids(full.running));
    assert.deepEqual(ids(slim.recent), ids(full.recent));
  });
});
