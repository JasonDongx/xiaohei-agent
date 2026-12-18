import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CatalogStore } from './catalog.ts';
import type { ScheduledRunMeta } from './protocol.ts';

async function withCatalog(check: (catalog: CatalogStore, dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-catalog-sched-'));
  try {
    await check(new CatalogStore(dataDir), dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

const META: ScheduledRunMeta = { taskId: 'sched-1', taskName: '每日 CI 巡检', plannedAt: '2026-12-10T01:00:00.000Z' };

describe('定时会话', () => {
  it('一出生就带标题、模型和定时元数据；标题是手动的，不会被自动起名覆盖；自由对话也行', () =>
    withCatalog(async (catalog) => {
      const session = await catalog.createScheduledSession(null, '12-10 每日 CI 巡检', META, 'api/flash');
      assert.equal(session.title, '12-10 每日 CI 巡检');
      assert.equal(session.titleSource, 'manual');
      assert.equal(session.modelId, 'api/flash');
      assert.equal(session.workspaceId, null);
      assert.deepEqual(session.schedule, META);
      assert.deepEqual((await catalog.getSession(session.id))?.schedule, META);
    }));

  it('仓库不存在就建不出来，不留半个会话', () =>
    withCatalog(async (catalog) => {
      await assert.rejects(catalog.createScheduledSession('ws-nope', '标题', META), /仓库不存在/);
      assert.deepEqual(await catalog.listSessions(), []);
    }));

  it('记结果：合并进元数据，不动计划时间和 updatedAt；会话没了返回 undefined', () =>
    withCatalog(async (catalog) => {
      const session = await catalog.createScheduledSession(null, '标题', { ...META, catchUp: true });
      const deniedSamples = ['执行命令：npm test｜审查没做成：20 秒没回来'];
      const updated = await catalog.recordScheduledResult(session.id, {
        result: 'found',
        summary: '2 个用例失败',
        deniedCount: 1,
        deniedSamples,
        durationMs: 1234,
      });
      assert.deepEqual(updated?.schedule, {
        ...META,
        catchUp: true,
        result: 'found',
        summary: '2 个用例失败',
        deniedCount: 1,
        deniedSamples,
        durationMs: 1234,
      });
      assert.equal(updated?.updatedAt, session.updatedAt);
      assert.equal(await catalog.recordScheduledResult('session-nope', { result: 'done' }), undefined);
    }));

  it('不是定时会话的，记结果也不会凭空长出元数据', () =>
    withCatalog(async (catalog) => {
      const plain = await catalog.createSession(null);
      assert.equal(await catalog.recordScheduledResult(plain.id, { result: 'done' }), undefined);
      assert.equal((await catalog.getSession(plain.id))?.schedule, undefined);
    }));

  it('接管：标记 takenOver，并把自动归档的恢复出来；再接管一次什么也不变', () =>
    withCatalog(async (catalog) => {
      const session = await catalog.createScheduledSession(null, '标题', META);
      await catalog.setSessionArchived(session.id, true);
      const taken = await catalog.takeOverScheduledSession(session.id);
      assert.equal(taken?.schedule?.takenOver, true);
      assert.equal(taken?.archivedAt, undefined);
      // 用户之后又手动归档它：再接管不能把它拉回来。
      await catalog.setSessionArchived(session.id, true);
      const again = await catalog.takeOverScheduledSession(session.id);
      assert.ok(again?.archivedAt);
    }));

  it('普通会话接管什么也不做', () =>
    withCatalog(async (catalog) => {
      const plain = await catalog.createSession(null);
      await catalog.setSessionArchived(plain.id, true);
      const result = await catalog.takeOverScheduledSession(plain.id);
      assert.equal(result?.schedule, undefined);
      assert.ok(result?.archivedAt);
      assert.equal(await catalog.takeOverScheduledSession('session-nope'), undefined);
    }));

  it('元数据落盘，重新打开还在', () =>
    withCatalog(async (catalog, dataDir) => {
      const session = await catalog.createScheduledSession(null, '标题', META);
      await catalog.recordScheduledResult(session.id, { result: 'none', summary: '无发现' });
      const reopened = new CatalogStore(dataDir);
      assert.deepEqual((await reopened.getSession(session.id))?.schedule, { ...META, result: 'none', summary: '无发现' });
    }));
});
