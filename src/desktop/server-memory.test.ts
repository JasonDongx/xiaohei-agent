// 端到端：记忆页的接口。早报里的提议采用了才写进记忆，性格能改、改之前被动过就挡下。
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DreamStore } from '../memory-dream.ts';
import type { MemoryOverviewView } from './protocol.ts';
import { startDesktopServer, type RunningDesktopServer } from './server.ts';

describe('/api/memory（真 Host 服务）', () => {
  let root = '';
  let server: RunningDesktopServer;
  let origin = '';

  const call = async (method: string, pathname: string, body?: unknown) => {
    const response = await fetch(`${origin}${pathname}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as MemoryOverviewView & { error?: string; count?: number; started?: boolean } };
  };

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'xh-memory-e2e-'));
    server = await startDesktopServer({ host: '127.0.0.1', port: 0, dataDir: path.join(root, 'data'), webRoot: path.join(root, 'web'), autoSchedule: false });
    origin = `http://127.0.0.1:${server.port}`;
  });

  after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  it('什么都还没有时也能打开', async () => {
    const { status, body } = await call('GET', '/api/memory');
    assert.equal(status, 200);
    assert.equal(body.persona.builtin, true);
    assert.match(body.persona.text, /我是主人电脑里的编程搭子小黑/);
    assert.equal(body.pendingCount, 0);
    assert.deepEqual(body.global.usage, { entries: 0, summaryChars: 0, summaryLimit: 5000, softLimit: 4000 });
  });

  it('采用一条提议才写进记忆，红点跟着少一个', async () => {
    const dreams = new DreamStore(path.join(root, 'data', 'memory'));
    const report = await dreams.create({
      createdAt: new Date().toISOString(),
      from: new Date().toISOString(),
      to: new Date().toISOString(),
      trigger: 'night',
      summary: '测试',
      stats: { sessions: 1, turns: 1, unnoted: 0 },
      items: [
        { kind: 'memory', op: 'save', bucket: 'global', projectKey: null, projectName: null, name: 'commit-means-push', type: 'feedback', description: '提交时：commit 后再 push', content: '提交包括 push', before: null, reason: '说过两次', evidence: ['提交就是 commit+push'] },
      ],
    });
    assert.equal((await call('GET', '/api/memory/pending')).body.count, 1);
    assert.equal((await call('GET', '/api/memory')).body.global.entries.length, 0);

    const accepted = await call('POST', `/api/memory/reports/${report.id}/items/i1`, { decision: 'accept' });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.global.entries[0].name, 'commit-means-push');
    assert.equal(accepted.body.pendingCount, 0);
    assert.equal((await call('POST', `/api/memory/reports/${report.id}/items/i1`, { decision: 'accept' })).status, 409);

    const undone = await call('POST', `/api/memory/reports/${report.id}/items/i1/undo`);
    assert.equal(undone.body.global.entries.length, 0);
    assert.equal(undone.body.pendingCount, 1);
  });

  it('改性格要带上看到的那一版，对不上就挡下', async () => {
    const first = await call('PUT', '/api/memory/persona', { text: '我是小黑。', basis: null });
    assert.equal(first.body.persona?.text, '我是小黑。');
    assert.equal(first.body.personaHistory[0].source, 'user');
    assert.equal((await call('PUT', '/api/memory/persona', { text: '另一版', basis: null })).status, 409);
    const undone = await call('POST', `/api/memory/persona/history/${first.body.personaHistory[0].id}/undo`);
    assert.equal(undone.body.persona.builtin, true);
  });

  it('没有对话时手动整理也能点，不会报错', async () => {
    // 已经有性格：没有对话就不用问模型（没有性格时会照着回答风格写第一版）。
    await call('PUT', '/api/memory/persona', { text: '我是小黑。', basis: null });
    const started = await call('POST', '/api/memory/dream');
    assert.equal(started.status, 202);
    for (let index = 0; index < 50 && (await call('GET', '/api/memory')).body.status.running; index++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal((await call('GET', '/api/memory')).body.status.running, false);
  });

  it('不认识的接口是 404', async () => {
    assert.equal((await call('GET', '/api/memory/nope')).status, 404);
  });
});
