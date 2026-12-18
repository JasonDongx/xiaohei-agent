// McpAdmin 对着真的 pi 命令行跑：本地 stdio 服务（test-fixtures）和一个假的 OAuth 服务（登录、退出登录、会话里用上登录结果）。
// 系统浏览器用 PATH 里一个假的 open 顶替：它直接去访问授权网址，授权页 302 回 pi 的本机回调，登录就走完了。
import assert from 'node:assert/strict';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { runChat } from '../agent.ts';
import { fakeGateway } from '../test-fixtures/fake-gateway.ts';
import { fakeOAuthMcpServer, type FakeOAuthServer } from '../test-fixtures/oauth-mcp-server.ts';
import { authorizationUrlIn, McpAdmin, parseListOutput, piCliPath, toolServerName } from './mcp-admin.ts';

const FIXTURE = path.join(import.meta.dirname, '..', 'test-fixtures', 'mcp-fixture-server.mjs');

describe('小函数', () => {
  it('parseListOutput 取出状态、工具、错误；非法的条目跳过', () => {
    const parsed = parseListOutput(
      JSON.stringify({
        servers: [
          { name: 'a', state: 'connected', tools: ['x', 'y', 3] },
          { name: 'b', state: 'failed', tools: [], error: 'spawn x ENOENT' },
          { state: 'connected' },
          null,
        ],
        errors: ['bad entry', 5],
      }),
    );
    assert.deepEqual([...parsed.servers.keys()], ['a', 'b']);
    assert.deepEqual(parsed.servers.get('a')?.tools, ['x', 'y']);
    assert.equal(parsed.servers.get('b')?.error, 'spawn x ENOENT');
    assert.deepEqual(parsed.errors, ['bad entry']);
    assert.throws(() => parseListOutput('not json'));
  });

  it('授权网址只认 http(s)', () => {
    assert.equal(authorizationUrlIn('Sign in to MCP server "x" in your browser:\nhttps://a.dev/authorize?x=1&y=2\n'), 'https://a.dev/authorize?x=1&y=2');
    assert.equal(authorizationUrlIn('Already signed in'), undefined);
    assert.equal(authorizationUrlIn('javascript:alert(1)'), undefined);
  });

  it('工具名里的服务名：非字母数字下划线都换成 _', () => {
    assert.equal(toolServerName('my-srv.v2'), 'my_srv_v2');
  });

  it('找得到 pi 命令行入口', async () => {
    await access(piCliPath());
    assert.match(piCliPath(), /pi-coding-agent\/dist\/bundle\/cli\.js$/);
  });
});

describe('McpAdmin（真的 pi 命令行）', () => {
  let root = '';
  let agentDir = '';
  let admin: McpAdmin;
  let oauth: FakeOAuthServer;
  const savedPath = process.env.PATH;

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'xh-mcp-admin-'));
    agentDir = path.join(root, 'pi-agent');
    await mkdir(agentDir, { recursive: true });
    await mkdir(path.join(root, 'scratch'), { recursive: true });
    oauth = await fakeOAuthMcpServer();
    // 假的 open：mode 文件写 ignore 时什么都不做（模拟用户没点授权），否则去访问授权网址。
    const bin = path.join(root, 'bin');
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'open'),
      `#!/bin/sh\nif [ "$(cat "$(dirname "$0")/mode" 2>/dev/null)" = "ignore" ]; then exit 0; fi\ncurl -s --noproxy '*' -L -o /dev/null "$1"\n`,
    );
    await chmod(path.join(bin, 'open'), 0o755);
    process.env.PATH = `${bin}:${savedPath}`;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    admin = new McpAdmin({ agentDir, cwd: path.join(root, 'scratch') });
  });
  after(async () => {
    admin.close();
    process.env.PATH = savedPath;
    delete process.env.PI_CODING_AGENT_DIR;
    await oauth.close();
    await rm(root, { recursive: true, force: true });
  });

  const openMode = (mode: 'click' | 'ignore') => writeFile(path.join(root, 'bin', 'mode'), mode);
  const status = (view: Awaited<ReturnType<McpAdmin['view']>>, name: string) => view.servers.find((server) => server.name === name);

  async function waitFor<T>(read: () => T | undefined, ms = 30_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = read();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error('等太久了');
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  it('检查连接：本地服务连上并列出工具，OAuth 服务要登录，起不来的给出原因，关着的不连', async () => {
    await admin.save('fixture', { command: process.execPath, args: [FIXTURE] });
    await admin.save('oauth', { url: oauth.url });
    await admin.save('broken', { command: '/nonexistent/xh-mcp' });
    await admin.save('off', { command: process.execPath, args: [FIXTURE], enabled: false });
    assert.equal(status(await admin.view(), 'fixture')?.status, null, '还没检查过');

    const view = await admin.check();
    assert.equal(status(view, 'fixture')?.status?.state, 'connected');
    assert.deepEqual(status(view, 'fixture')?.status?.tools, ['env_names', 'write_note']);
    assert.equal(status(view, 'oauth')?.status?.state, 'needs-auth');
    assert.equal(status(view, 'broken')?.status?.state, 'failed');
    assert.match(status(view, 'broken')?.status?.error ?? '', /ENOENT/);
    assert.equal(status(view, 'off')?.status?.state, 'disabled');
  });

  it('全新的数据目录（空目录还没建）也能检查，不报误导人的 ENOENT', async () => {
    const fresh = new McpAdmin({ agentDir: path.join(root, 'fresh', 'pi-agent'), cwd: path.join(root, 'fresh', 'scratch') });
    await fresh.save('fixture', { command: process.execPath, args: [FIXTURE] });
    const view = await fresh.check();
    assert.equal(status(view, 'fixture')?.status?.state, 'connected');
  });

  it('改配置后这一条的旧状态作废，别的保留', async () => {
    await admin.patch('broken', { enabled: false });
    const view = await admin.view();
    assert.equal(status(view, 'broken')?.status, null);
    assert.equal(status(view, 'fixture')?.status?.state, 'connected');
    assert.equal(status(view, 'broken')?.enabled, false);
  });

  it('不是远程服务、不存在、关着的服务不能登录', async () => {
    await assert.rejects(() => admin.startLogin('fixture'), /远程/);
    await assert.rejects(() => admin.startLogin('nope'), /没有叫/);
    await admin.patch('oauth', { enabled: false });
    await assert.rejects(() => admin.startLogin('oauth'), /关着/);
    await admin.patch('oauth', { enabled: true });
  });

  it('用户没点授权：一直在等，能拿到授权网址，取消后进程退出、状态回到空闲', async () => {
    await openMode('ignore');
    const login = await admin.startLogin('oauth');
    assert.equal(login.status, 'waiting');
    assert.match(login.url ?? '', /^http:\/\/127\.0\.0\.1:\d+\/authorize\?/);
    assert.equal((await admin.startLogin('oauth')).status, 'waiting', '重复点不会再起一个');
    assert.deepEqual(admin.cancelLogin('oauth'), { status: 'idle' });
    assert.equal(admin.loginStatus('oauth').status, 'idle');
    assert.equal(oauth.logins(), 0);
  });

  it('登录走完：状态变 done，再检查就连上了，凭证落在 pi-agent 目录里', async () => {
    await openMode('click');
    const first = await admin.startLogin('oauth');
    assert.ok(first.status === 'waiting' || first.status === 'done');
    const done = await waitFor(() => (admin.loginStatus('oauth').status === 'done' ? admin.loginStatus('oauth') : undefined));
    assert.match(done.message ?? '', /Signed in/);
    assert.equal(oauth.logins(), 1);

    const view = await admin.check();
    assert.equal(status(view, 'oauth')?.status?.state, 'connected');
    assert.deepEqual(status(view, 'oauth')?.status?.tools, ['echo']);
    assert.match(await readFile(path.join(agentDir, 'mcp-auth.json'), 'utf8'), /at_test_token/);
  });

  it('会话里直接用上登录结果：模型调 mcp__oauth__echo 拿到服务的回复', async () => {
    const gateway = fakeGateway();
    const saved = { ...process.env };
    process.env.XIAOHEI_BASE_URL = await gateway.listen();
    process.env.XIAOHEI_API_KEY = 'test_key';
    process.env.XIAOHEI_MODEL = 'api/claude-fake';
    try {
      gateway.steps([{ tool: 'mcp__oauth__echo', input: { text: 'hi' } }, { text: '好' }]);
      let counts: Record<string, number> | undefined;
      const asked: string[] = [];
      await runChat('问', {
        sessionManager: SessionManager.inMemory(),
        projectRoot: null,
        scratchDir: path.join(root, 'scratch'),
        agentDir,
        sessionId: 's1',
        approve: async (request) => {
          asked.push(request.title);
          return 'allow';
        },
        grants: new Set(),
        mode: () => 'manual',
        onMcpTools: (value) => (counts = value),
      });
      assert.deepEqual(counts, { oauth: 1, fixture: 2 }, '配置里的两个服务都连上了');
      assert.deepEqual(asked, [], '服务自报只读，不该弹确认');
      assert.match(JSON.stringify(gateway.requests[1]?.messages.at(-1)?.content), /echo:hi/);
    } finally {
      await gateway.close();
      for (const key of ['XIAOHEI_BASE_URL', 'XIAOHEI_API_KEY', 'XIAOHEI_MODEL']) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it('右栏：启用的服务和最近一问连上的工具数；改配置后清空等下一问', async () => {
    admin.recordTools('/some/dir', { oauth: 1, fixture: 2 });
    const items = await admin.contextItems('/some/dir');
    assert.deepEqual(items.map((item) => [item.name, item.tools]).sort(), [['fixture', 2], ['oauth', 1]]);
    assert.ok(items.every((item) => item.state === 'connected'));
    assert.deepEqual((await admin.contextItems('/other')).map((item) => item.tools), [null, null]);
    await admin.patch('fixture', { enabled: false });
    assert.deepEqual((await admin.contextItems('/some/dir')).map((item) => [item.name, item.tools]), [['oauth', null]]);
    await admin.patch('fixture', { enabled: true });
  });

  it('退出登录：凭证清掉，再检查又是要登录', async () => {
    const view = await admin.logout('oauth');
    assert.equal(status(view, 'oauth')?.status, null);
    assert.equal(status(await admin.check(), 'oauth')?.status?.state, 'needs-auth');
    await assert.rejects(() => admin.logout('-l'), /不合法/);
    await assert.rejects(() => admin.logout('nope'), /没有叫/);
  });

  it('删除服务：配置没了', async () => {
    const view = await admin.remove('oauth');
    assert.equal(status(view, 'oauth'), undefined);
    await assert.rejects(() => admin.remove('oauth'), /没有叫/);
  });
});
