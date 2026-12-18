// 端到端：侧栏搜索的接口能搜到会话里的提问，搜索词超长时挡下来。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { piSessionsDir } from './chat-sessions.ts';
import type { SessionSearchHit } from './protocol.ts';
import { startDesktopServer, type RunningDesktopServer } from './server.ts';

describe('GET /api/session-search（真 Host 服务）', () => {
  let root = '';
  let server: RunningDesktopServer;
  let origin = '';

  const search = async (query: string) => {
    const response = await fetch(`${origin}/api/session-search?${new URLSearchParams({ q: query })}`);
    return { status: response.status, body: (await response.json()) as { matches?: SessionSearchHit[]; error?: string } };
  };

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'xh-search-e2e-'));
    server = await startDesktopServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: path.join(root, 'data'),
      webRoot: path.join(root, 'web'),
    });
    origin = `http://127.0.0.1:${server.port}`;
    await mkdir(piSessionsDir(path.join(root, 'data')), { recursive: true });
    await writeFile(
      path.join(piSessionsDir(path.join(root, 'data')), 'session-1.jsonl'),
      [
        JSON.stringify({ type: 'session', id: 'session-1', timestamp: '2026-12-14T00:00:00.000Z' }),
        JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: '侧栏搜索加上提问记录', timestamp: 1 } }),
        JSON.stringify({ type: 'message', id: 'm2', message: { role: 'assistant', content: '做完了', timestamp: 2 } }),
      ].join('\n'),
    );
  });

  after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  it('命中提问，返回会话 id 和片段', async () => {
    const { status, body } = await search('提问');
    assert.equal(status, 200);
    assert.deepEqual(body.matches, [{ sessionId: 'session-1', snippet: '侧栏搜索加上提问记录', count: 1 }]);
  });

  it('回复里的词搜不到', async () => {
    assert.deepEqual((await search('做完了')).body.matches, []);
  });

  it('空搜索词返回空列表', async () => {
    assert.deepEqual((await search('  ')).body.matches, []);
  });

  it('搜索词超长时挡下来，不白扫一遍会话', async () => {
    const { status, body } = await search('长'.repeat(81));
    assert.equal(status, 400);
    assert.match(body.error ?? '', /搜索词最多/);
  });
});
