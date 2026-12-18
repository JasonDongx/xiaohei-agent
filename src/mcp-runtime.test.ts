// 端到端：真的跑 runChat，模型端是本机一个假的 Anthropic 网关，MCP 服务是 test-fixtures 里的 stdio 小程序。
// 验证三件事：MCP 工具真的声明给了模型（tools 白名单没把它们藏掉）、网关 key 没泄露给第三方进程、权限门拦得住。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { runChat } from './agent.ts';
import type { ApprovalRequest } from './agent-guard.ts';
import { mcpFilePath } from './mcp-config.ts';
import { isChromeDevtoolsServer } from './mcp-runtime.ts';
import { fakeGateway, type GatewayBody as Body } from './test-fixtures/fake-gateway.ts';

const FIXTURE = path.join(import.meta.dirname, 'test-fixtures', 'mcp-fixture-server.mjs');
const SECRET = 'sk_SECRET_must_not_reach_mcp_server';

/** 等进程退出，最多 5 秒。 */
async function waitUntilGone(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

describe('runChat 接入 MCP', () => {
  const gateway = fakeGateway();
  let root = '';
  let agentDir = '';
  const saved = { ...process.env };

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'xh-mcp-e2e-'));
    agentDir = path.join(root, 'pi-agent');
    process.env.XIAOHEI_BASE_URL = await gateway.listen();
    process.env.XIAOHEI_API_KEY = SECRET;
    process.env.XIAOHEI_MODEL = 'api/claude-fake';
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });
  after(async () => {
    await gateway.close();
    for (const key of ['XIAOHEI_BASE_URL', 'XIAOHEI_API_KEY', 'XIAOHEI_MODEL', 'PI_CODING_AGENT_DIR']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await rm(root, { recursive: true, force: true });
  });

  async function ask(mode: 'manual' | 'auto' | 'full', approve: (request: ApprovalRequest) => 'allow' | 'deny' = () => 'allow') {
    const asked: ApprovalRequest[] = [];
    let mcpCounts: Record<string, number> | undefined;
    await runChat('问', {
      sessionManager: SessionManager.inMemory(),
      projectRoot: null,
      scratchDir: path.join(root, 'scratch'),
      agentDir,
      sessionId: 's1',
      approve: async (request) => {
        asked.push(request);
        return approve(request);
      },
      grants: new Set(),
      mode: () => mode,
      onMcpTools: (counts) => (mcpCounts = counts),
    });
    return { asked, mcpCounts };
  }

  const toolResultText = (body: Body): string => JSON.stringify(body.messages.at(-1)?.content);

  it('没配 MCP：工具和提示词跟以前一样，也不会回调 onMcpTools', async () => {
    gateway.steps([{ text: '好' }]);
    const { mcpCounts } = await ask('manual');
    assert.equal(mcpCounts, undefined);
    const body = gateway.requests[0]!;
    assert.ok(!body.tools?.some((tool) => tool.name.startsWith('mcp__')));
    assert.ok(!JSON.stringify(body.system).includes('MCP 工具'));
  });

  it('配了本地服务：工具声明给模型；自报只读的免确认；服务进程拿不到网关 key', async () => {
    const pidFile = path.join(root, 'fixture.pid');
    await writeFile(
      mcpFilePath(agentDir),
      JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [FIXTURE], env: { XH_FIXTURE_PIDFILE: pidFile } } } }),
    );
    gateway.steps([{ tool: 'mcp__fixture__env_names', input: {} }, { text: '看完了' }]);
    const { asked, mcpCounts } = await ask('manual');

    const first = gateway.requests[0]!;
    const names = first.tools?.map((tool) => tool.name) ?? [];
    assert.ok(names.includes('mcp__fixture__env_names'), `工具没声明给模型：${names.join(',')}`);
    assert.ok(names.includes('mcp__fixture__write_note'));
    assert.ok(JSON.stringify(first.system).includes('MCP 工具'));
    assert.deepEqual(mcpCounts, { fixture: 2 });

    assert.deepEqual(asked, [], '只读工具不该弹确认');
    const result = toolResultText(gateway.requests[1]!);
    assert.match(result, /HAS_PATH=true/, '服务进程应该还有 PATH 等普通环境变量');
    assert.match(result, /XIAOHEI_API_KEY=\[\]/);
    assert.ok(!result.includes(SECRET));

    // 一问跑完，服务进程要跟着关掉，不能每问留一个。
    const pid = Number(await readFile(pidFile, 'utf8'));
    assert.ok(pid > 0);
    assert.equal(await waitUntilGone(pid), true, `服务进程 ${pid} 一问结束后还活着`);
  });

  it('非只读工具：手动和自动模式要问，拒绝后模型收到说明，没执行；全自动直接做', async () => {
    const call = () => [{ tool: 'mcp__fixture__write_note', input: { text: '买牛奶' } }, { text: '好' }];
    for (const mode of ['manual', 'auto'] as const) {
      gateway.steps(call());
      const { asked } = await ask(mode, () => 'deny');
      assert.equal(asked.length, 1, mode);
      assert.equal(asked[0]?.title, '调用 MCP 工具 fixture / write_note');
      assert.match(asked[0]?.detail ?? '', /买牛奶/);
      const result = toolResultText(gateway.requests[1]!);
      assert.match(result, /拒绝/);
      assert.ok(!result.includes('已写入'));
    }

    gateway.steps(call());
    assert.deepEqual((await ask('manual', () => 'allow')).asked.length, 1);
    assert.match(toolResultText(gateway.requests[1]!), /已写入：买牛奶/);

    gateway.steps(call());
    assert.equal((await ask('full')).asked.length, 0);
    assert.match(toolResultText(gateway.requests[1]!), /已写入：买牛奶/);
  });

  it('服务关掉、整体隐藏、命令起不来：这一问照常跑，工具里没有它', async () => {
    await writeFile(
      mcpFilePath(agentDir),
      JSON.stringify({
        mcpServers: {
          off: { command: process.execPath, args: [FIXTURE], enabled: false },
          hidden: { command: process.execPath, args: [FIXTURE], exposure: 'hidden' },
        },
      }),
    );
    gateway.steps([{ text: '好' }]);
    await ask('manual');
    assert.ok(!gateway.requests[0]!.tools?.some((tool) => tool.name.startsWith('mcp__')));

    await writeFile(mcpFilePath(agentDir), JSON.stringify({ mcpServers: { broken: { command: '/nonexistent/xh-mcp' } } }));
    gateway.steps([{ text: '好' }]);
    const { mcpCounts } = await ask('manual');
    assert.deepEqual(mcpCounts, {});
    assert.ok(!gateway.requests[0]!.tools?.some((tool) => tool.name.startsWith('mcp__')));
  });
});

describe('runChat 接入 MCP：按需搜索（deferred）', () => {
  const gateway = fakeGateway();
  let root = '';
  let agentDir = '';
  const saved = { ...process.env };

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'xh-mcp-deferred-'));
    agentDir = path.join(root, 'pi-agent');
    process.env.XIAOHEI_BASE_URL = await gateway.listen();
    process.env.XIAOHEI_API_KEY = SECRET;
    process.env.XIAOHEI_MODEL = 'api/claude-fake';
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });
  after(async () => {
    await gateway.close();
    for (const key of ['XIAOHEI_BASE_URL', 'XIAOHEI_API_KEY', 'XIAOHEI_MODEL', 'PI_CODING_AGENT_DIR']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await rm(root, { recursive: true, force: true });
  });

  it('一开始只声明 tool_search，不声明服务的工具；搜到之后下一次请求里才有', async () => {
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      mcpFilePath(agentDir),
      JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [FIXTURE], exposure: 'deferred', description: '测试用的服务' } } }),
    );
    gateway.steps([{ tool: 'tool_search', input: { query: 'env names' } }, { text: '好' }]);
    await runChat('问', {
      sessionManager: SessionManager.inMemory(),
      projectRoot: null,
      scratchDir: path.join(root, 'scratch'),
      agentDir,
      sessionId: 's1',
      approve: async () => 'allow',
      grants: new Set(),
      mode: () => 'manual',
    });
    const names = (index: number) => gateway.requests[index]?.tools?.map((tool) => tool.name) ?? [];
    assert.ok(names(0).includes('tool_search'), `第一次请求里没有 tool_search：${names(0).join(',')}`);
    assert.ok(!names(0).some((name) => name.startsWith('mcp__')), '没搜之前不该声明服务的工具');
    // 模型得知道有这个服务、该用 tool_search 去找：pi 把它和 description 写在 system 的 mcp_servers 段里。
    const system = JSON.stringify(gateway.requests[0]?.system);
    assert.match(system, /mcp_servers/);
    assert.match(system, /测试用的服务/);
    assert.ok(names(1).some((name) => name.startsWith('mcp__fixture__')), `搜到之后工具没声明：${names(1).join(',')}`);
  });
});

describe('isChromeDevtoolsServer：认出 chrome-devtools 那套服务', () => {
  it('名字或命令行里带 chrome-devtools 的算', () => {
    assert.equal(isChromeDevtoolsServer('chrome-devtools-local', { command: 'npx', args: ['-y', 'chrome-devtools-mcp@1.15.0'] }), true);
    assert.equal(isChromeDevtoolsServer('浏览器', { command: '/path/npx', args: ['chrome-devtools-mcp@1.15.0', '--browserUrl=http://127.0.0.1:9223'] }), true);
    assert.equal(isChromeDevtoolsServer('chrome_devtools_fat', { url: 'http://127.0.0.1:1/mcp' }), true);
  });

  it('别的服务不算', () => {
    assert.equal(isChromeDevtoolsServer('fixture', { command: process.execPath, args: [FIXTURE] }), false);
    assert.equal(isChromeDevtoolsServer('gitlab', { url: 'http://gitlab.example.com/mcp' }), false);
  });
});
