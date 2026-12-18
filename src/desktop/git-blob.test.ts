import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DIFF_LIMIT } from './file-kinds.ts';
import { routeFiles } from './file-routes.ts';
import { parseBatchCheck, requireRepoPath } from './git-blob.ts';
import { HttpError } from './http-utils.ts';

const git = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });

let base = '';
let server: Server;
let origin = '';

before(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'xiaohei-blob-')));
  const repo = path.join(base, 'repo');
  const plain = path.join(base, 'plain');
  const fresh = path.join(base, 'fresh');
  await mkdir(path.join(repo, 'src'), { recursive: true });
  await mkdir(plain);
  await mkdir(fresh);
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['init', '-q', fresh]);
  await writeFile(path.join(repo, 'src', 'a.ts'), 'const a = 1;\n');
  await writeFile(path.join(repo, 'gone.txt'), '要被删掉\n');
  await writeFile(path.join(repo, 'big.txt'), 'x'.repeat(DIFF_LIMIT + 1));
  await writeFile(path.join(repo, '中文 名.md'), '# 旧\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  // 工作区：改一个、删一个、加一个
  await writeFile(path.join(repo, 'src', 'a.ts'), 'const a = 2;\n');
  await rm(path.join(repo, 'gone.txt'));
  await writeFile(path.join(repo, 'new.txt'), '新文件\n');
  await writeFile(path.join(fresh, 'x.txt'), 'x');

  const workspaces: Record<string, string> = { w1: repo, plain, fresh };
  const catalog = {
    getWorkspace: async (id: string) =>
      workspaces[id] ? { id, name: id, path: workspaces[id], createdAt: '', lastOpenedAt: '' } : undefined,
  };
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    routeFiles(req, res, url, catalog).catch((error: unknown) => {
      res.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(base, { recursive: true, force: true });
});

const head = (file: string, workspace = 'w1', init?: RequestInit) =>
  fetch(`${origin}/api/files/head?workspaceId=${workspace}&path=${encodeURIComponent(file)}`, init);

describe('requireRepoPath', () => {
  it('普通相对路径照收', () => {
    assert.equal(requireRepoPath('src/a.ts'), 'src/a.ts');
    assert.equal(requireRepoPath('中文 名.md'), '中文 名.md');
  });

  it('空、绝对路径、..、NUL、换行一律拒绝', () => {
    for (const bad of ['', '/etc/passwd', 'C:/x', '../x', 'a/../../x', 'a\0b', 'a\nHEAD:b', 'a\rb']) {
      assert.throws(() => requireRepoPath(bad), HttpError, JSON.stringify(bad));
    }
  });
});

describe('parseBatchCheck', () => {
  it('blob、tree、missing', () => {
    const oid = 'a'.repeat(40);
    assert.deepEqual(parseBatchCheck(`${oid} blob 12\n`), { kind: 'blob', oid, size: 12 });
    assert.deepEqual(parseBatchCheck(`${oid} tree 70\n`), { kind: 'other', type: 'tree' });
    assert.deepEqual(parseBatchCheck('HEAD:nope missing\n'), { kind: 'missing' });
  });

  it('SHA-256 仓库的 64 位 id 也认', () => {
    const oid = 'b'.repeat(64);
    assert.deepEqual(parseBatchCheck(`${oid} blob 1`), { kind: 'blob', oid, size: 1 });
  });
});

describe('GET /api/files/head', () => {
  it('改过的文件：拿到 HEAD 里的旧内容，ETag 是对象 id', async () => {
    const response = await head('src/a.ts');
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'const a = 1;\n');
    assert.match(response.headers.get('etag') ?? '', /^"[0-9a-f]{40}"$/);
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  });

  it('If-None-Match 对上了回 304', async () => {
    const etag = (await head('src/a.ts')).headers.get('etag') ?? '';
    const response = await head('src/a.ts', 'w1', { headers: { 'if-none-match': etag } });
    assert.equal(response.status, 304);
  });

  it('工作区里删掉的文件照样读得到；中文文件名也行', async () => {
    assert.equal(await (await head('gone.txt')).text(), '要被删掉\n');
    assert.equal(await (await head('中文 名.md')).text(), '# 旧\n');
  });

  it('新文件 404；目录 400；超过上限 413 并带大小', async () => {
    assert.equal((await head('new.txt')).status, 404);
    assert.equal((await head('src')).status, 400);
    const big = await head('big.txt');
    assert.equal(big.status, 413);
    assert.equal(big.headers.get('x-file-size'), String(DIFF_LIMIT + 1));
  });

  it('换行注入、..、不是 git 仓库、还没有提交', async () => {
    assert.equal((await head('src/a.ts\nHEAD:gone.txt')).status, 400);
    assert.equal((await head('../x')).status, 400);
    assert.equal((await head('a.txt', 'plain')).status, 400);
    assert.equal((await head('x.txt', 'fresh')).status, 404);
  });
});

describe('GET /api/files/status', () => {
  it('列出未提交的改动', async () => {
    const status = (await (await fetch(`${origin}/api/files/status?workspaceId=w1`)).json()) as {
      ok: boolean;
      files: { path: string; status: string }[];
    };
    assert.equal(status.ok, true);
    const byPath = Object.fromEntries(status.files.map((file) => [file.path, file.status]));
    assert.deepEqual(byPath, { 'src/a.ts': 'modified', 'gone.txt': 'deleted', 'new.txt': 'untracked' });
  });

  it('不是 git 仓库时 ok 为 false', async () => {
    const status = (await (await fetch(`${origin}/api/files/status?workspaceId=plain`)).json()) as { ok: boolean };
    assert.equal(status.ok, false);
  });
});
