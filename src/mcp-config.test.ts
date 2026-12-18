import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  countMcpTools,
  importMcpServers,
  listMcpServers,
  loadMcpConfig,
  mcpFilePath,
  mcpServerOfTool,
  normalizeServer,
  parseMcpFile,
  patchMcpServer,
  quickServerConfig,
  removeMcpServer,
  saveMcpServer,
  splitCommandLine,
} from './mcp-config.ts';

let dir = '';
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'xh-mcp-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const readJson = async () => JSON.parse(await readFile(mcpFilePath(dir), 'utf8')) as { mcpServers: Record<string, unknown>; [key: string]: unknown };

describe('normalizeServer', () => {
  it('exposure 缺省是 direct，codemode 也当 direct', () => {
    const plain = normalizeServer('a', { url: 'https://x.dev/mcp' });
    assert.ok(plain.ok && plain.config.exposure === 'direct');
    const codemode = normalizeServer('a', { url: 'https://x.dev/mcp', exposure: 'codemode', toolExposure: { t: 'codemode-deferred', u: 'hidden' } });
    assert.ok(codemode.ok);
    if (codemode.ok) {
      assert.equal(codemode.config.exposure, 'direct');
      assert.deepEqual(codemode.config.toolExposure, { t: 'direct', u: 'hidden' });
    }
  });

  it('oauth 等 pi 自己认的字段原样保留', () => {
    const result = normalizeServer('a', { url: 'https://x.dev/mcp', oauth: { clientId: 'c', callbackPort: 8765 } });
    assert.ok(result.ok);
    if (result.ok && 'url' in result.config) assert.deepEqual(result.config.oauth, { clientId: 'c', callbackPort: 8765 });
  });

  it('名字、command/url、sse、网址、字段类型的错误都说得清', () => {
    const error = (name: string, raw: unknown) => {
      const result = normalizeServer(name, raw);
      assert.equal(result.ok, false);
      return result.ok ? '' : result.error;
    };
    assert.match(error('-l', { url: 'https://x.dev' }), /不合法/);
    assert.match(error('a b', { url: 'https://x.dev' }), /不合法/);
    assert.match(error('a', {}), /command.*url/);
    assert.match(error('a', { command: 'x', url: 'https://x.dev' }), /command.*url/);
    assert.match(error('a', { url: 'https://x.dev', type: 'sse' }), /SSE/);
    assert.match(error('a', { url: 'ftp://x.dev' }), /http/);
    assert.match(error('a', { url: 'not a url' }), /http/);
    assert.match(error('a', { command: 'x', args: 'y' }), /args/);
    assert.match(error('a', { command: 'x', env: { A: 1 } }), /env/);
    assert.match(error('a', { url: 'https://x.dev', headers: [] }), /headers/);
    assert.match(error('a', { url: 'https://x.dev', exposure: 'always' }), /exposure/);
    assert.match(error('a', { url: 'https://x.dev', timeout: 0 }), /timeout/);
    assert.match(error('a', 'x'), /对象/);
  });
});

describe('loadMcpConfig', () => {
  it('没有文件就是空', () => {
    assert.deepEqual(loadMcpConfig(dir).servers, []);
  });

  it('坏条目跳过并说明原因，不影响好的；只差 - 与 _ 的重名拒掉后一个', async () => {
    await writeFile(
      mcpFilePath(dir),
      JSON.stringify({
        mcpServers: { good: { url: 'https://x.dev/mcp' }, bad: { url: 'nope' }, 'my-srv': { command: 'a' }, my_srv: { command: 'b' } },
      }),
    );
    const loaded = loadMcpConfig(dir);
    assert.deepEqual(loaded.servers.map((entry) => entry.name), ['good', 'my-srv']);
    assert.equal(loaded.errors.length, 2);
    assert.match(loaded.errors.join('\n'), /bad：.*http/);
    assert.match(loaded.errors.join('\n'), /my_srv：.*只差/);
  });

  it('文件不是合法 JSON：不抛错，整体报一条', async () => {
    await writeFile(mcpFilePath(dir), '{ nope');
    const loaded = loadMcpConfig(dir);
    assert.deepEqual(loaded.servers, []);
    assert.match(loaded.errors[0] ?? '', /不是合法的 JSON/);
  });

  it('本地服务的 env 里把要隐藏的变量置空，用户自己写的同名项优先；远程服务不加', async () => {
    await writeFile(
      mcpFilePath(dir),
      JSON.stringify({
        mcpServers: {
          local: { command: 'x', env: { DEEPSEEK_API_KEY: 'mine', OTHER: '1' } },
          remote: { url: 'https://x.dev/mcp' },
        },
      }),
    );
    const loaded = loadMcpConfig(dir, { blankEnv: ['XIAOHEI_API_KEY', 'DEEPSEEK_API_KEY'] });
    const local = loaded.servers.find((entry) => entry.name === 'local')?.config;
    assert.deepEqual(local && 'command' in local ? local.env : undefined, { XIAOHEI_API_KEY: '', DEEPSEEK_API_KEY: 'mine', OTHER: '1' });
    const remote = loaded.servers.find((entry) => entry.name === 'remote')?.config;
    assert.equal(remote && 'url' in remote ? 'env' in remote : undefined, false);
  });

  it('不开 codemode 自动启用', () => {
    assert.equal(loadMcpConfig(dir).autoEnableCodemode, false);
  });
});

describe('写 mcp.json', () => {
  it('保存新服务，写出 pi 认的格式，别的条目和顶层字段原样留着', async () => {
    await writeFile(mcpFilePath(dir), JSON.stringify({ autoEnableCodemode: false, mcpServers: { old: { command: 'x', exposure: 'codemode' } } }));
    await saveMcpServer(dir, 'docs', { url: 'https://x.dev/mcp' });
    const file = await readJson();
    assert.equal(file.autoEnableCodemode, false);
    assert.deepEqual(file.mcpServers, { old: { command: 'x', exposure: 'codemode' }, docs: { url: 'https://x.dev/mcp' } });
  });

  it('校验不过不写文件', async () => {
    await assert.rejects(() => saveMcpServer(dir, 'bad', { url: 'nope' }), /http/);
    await assert.rejects(() => readFile(mcpFilePath(dir), 'utf8'), /ENOENT/);
  });

  it('文件坏了不覆盖', async () => {
    await writeFile(mcpFilePath(dir), '{ nope');
    await assert.rejects(() => saveMcpServer(dir, 'a', { url: 'https://x.dev' }), /不是合法的 JSON/);
    assert.equal(await readFile(mcpFilePath(dir), 'utf8'), '{ nope');
  });

  it('开关只改 enabled，env / headers / oauth 留着；打开时去掉 enabled', async () => {
    await saveMcpServer(dir, 'docs', { url: 'https://x.dev/mcp', headers: { A: 'b' }, oauth: { clientId: 'c' } });
    await patchMcpServer(dir, 'docs', { enabled: false });
    assert.deepEqual((await readJson()).mcpServers.docs, { url: 'https://x.dev/mcp', headers: { A: 'b' }, oauth: { clientId: 'c' }, enabled: false });
    await patchMcpServer(dir, 'docs', { enabled: true, exposure: 'deferred' });
    assert.deepEqual((await readJson()).mcpServers.docs, { url: 'https://x.dev/mcp', headers: { A: 'b' }, oauth: { clientId: 'c' }, exposure: 'deferred' });
    await assert.rejects(() => patchMcpServer(dir, 'nope', { enabled: false }), /没有叫/);
  });

  it('删除', async () => {
    await saveMcpServer(dir, 'a', { command: 'x' });
    assert.equal(await removeMcpServer(dir, 'a'), true);
    assert.equal(await removeMcpServer(dir, 'a'), false);
    assert.deepEqual((await readJson()).mcpServers, {});
  });

  it('连着写不会互相盖掉', async () => {
    await Promise.all(Array.from({ length: 8 }, (_, index) => saveMcpServer(dir, `s${index}`, { command: 'x' })));
    assert.equal(Object.keys((await readJson()).mcpServers).length, 8);
  });
});

describe('粘贴导入', () => {
  it('认带 mcpServers 的和直接是名字到配置的写法，同名替换，坏的跳过', async () => {
    await saveMcpServer(dir, 'keep', { command: 'x' });
    const first = await importMcpServers(dir, JSON.stringify({ mcpServers: { a: { url: 'https://a.dev/mcp' }, bad: { url: 'x' }, keep: { command: 'y' } } }));
    assert.deepEqual(first.added, ['a']);
    assert.deepEqual(first.replaced, ['keep']);
    assert.equal(first.skipped[0]?.name, 'bad');
    const second = await importMcpServers(dir, JSON.stringify({ b: { command: 'z' } }));
    assert.deepEqual(second.added, ['b']);
    assert.deepEqual(Object.keys((await readJson()).mcpServers).sort(), ['a', 'b', 'keep']);
  });

  it('不是 JSON、是空的、缺名字都给出能照着改的提示', async () => {
    await assert.rejects(() => importMcpServers(dir, '{ nope'), /不是合法的 JSON/);
    await assert.rejects(() => importMcpServers(dir, '{}'), /没找到服务/);
    await assert.rejects(() => importMcpServers(dir, '{ "url": "https://x.dev" }'), /缺少名字/);
  });
});

describe('listMcpServers', () => {
  it('列出摘要，配置有错的带原因，文件坏了单独说', async () => {
    await writeFile(
      mcpFilePath(dir),
      JSON.stringify({ mcpServers: { docs: { url: 'https://x.dev/mcp', description: '文档' }, fs: { command: 'npx', args: ['-y', 'srv', '.'], enabled: false }, bad: { url: 'x' } } }),
    );
    const { servers } = await listMcpServers(dir);
    const byName = Object.fromEntries(servers.map((server) => [server.name, server]));
    assert.deepEqual([byName.docs?.kind, byName.docs?.target, byName.docs?.description, byName.docs?.enabled], ['http', 'https://x.dev/mcp', '文档', true]);
    assert.deepEqual([byName.fs?.kind, byName.fs?.target, byName.fs?.enabled], ['stdio', 'npx -y srv .', false]);
    assert.match(byName.bad?.error ?? '', /http/);

    await writeFile(mcpFilePath(dir), '{ nope');
    const broken = await listMcpServers(dir);
    assert.deepEqual(broken.servers, []);
    assert.match(broken.fileError ?? '', /不是合法的 JSON/);
  });
});

describe('命令行拆分和快速添加', () => {
  it('认引号，多余空白不产生空参数', () => {
    assert.deepEqual(splitCommandLine('npx -y @scope/srv  "/Users/me/my dir" \'a b\''), ['npx', '-y', '@scope/srv', '/Users/me/my dir', 'a b']);
    assert.deepEqual(splitCommandLine('  '), []);
    assert.deepEqual(splitCommandLine('cmd ""'), ['cmd', '']);
  });

  it('网址是远程服务，其余是本地命令', () => {
    assert.deepEqual(quickServerConfig(' https://mcp.sentry.dev/mcp '), { url: 'https://mcp.sentry.dev/mcp' });
    assert.deepEqual(quickServerConfig('npx -y srv'), { command: 'npx', args: ['-y', 'srv'] });
    assert.deepEqual(quickServerConfig('my-server'), { command: 'my-server' });
  });
});

describe('工具名', () => {
  it('取服务名、统计每个服务的工具数', () => {
    assert.equal(mcpServerOfTool('mcp__my_srv__read_file'), 'my_srv');
    assert.equal(mcpServerOfTool('read'), undefined);
    assert.equal(mcpServerOfTool('mcp__x'), undefined);
    assert.deepEqual(countMcpTools(['read', 'mcp__a__x', 'mcp__a__y', 'mcp__b__z']), { a: 2, b: 1 });
  });

  it('parseMcpFile：空文件当空', () => {
    assert.deepEqual(parseMcpFile(undefined), { servers: {}, rest: {} });
    assert.deepEqual(parseMcpFile('  '), { servers: {}, rest: {} });
  });
});
