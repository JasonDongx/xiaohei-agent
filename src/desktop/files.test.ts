import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { HttpError } from './http-utils.ts';
import { etagOf, listDirectory, parseRange, resolveInside, statFile } from './files.ts';

let base = '';
let repo = '';
let plain = '';
let outside = '';

before(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'xiaohei-files-')));
  repo = path.join(base, 'repo');
  plain = path.join(base, 'plain');
  outside = path.join(base, 'outside');
  for (const dir of [repo, plain, outside]) await mkdir(dir, { recursive: true });

  // 带 .gitignore 的 git 仓库
  execFileSync('git', ['init', '-q', repo]);
  await writeFile(path.join(repo, '.gitignore'), 'dist/\n*.log\nnode_modules/\n');
  await mkdir(path.join(repo, 'src'));
  await mkdir(path.join(repo, 'dist'));
  await mkdir(path.join(repo, 'node_modules'));
  await mkdir(path.join(repo, 'b-dir'));
  await writeFile(path.join(repo, 'src', 'index.ts'), 'export {};\n');
  await writeFile(path.join(repo, 'src', 'debug.log'), 'x');
  await writeFile(path.join(repo, 'dist', 'out.js'), 'x');
  await writeFile(path.join(repo, 'README.md'), '# hi\n');
  await writeFile(path.join(repo, 'file10.txt'), '');
  await writeFile(path.join(repo, 'file2.txt'), '');
  await writeFile(path.join(repo, '.env'), 'A=1\n');
  // 被跟踪的文件即使匹配忽略规则也要列出来（和 git status 一致）
  await writeFile(path.join(repo, 'kept.log'), 'tracked');
  execFileSync('git', ['-C', repo, 'add', '-f', 'kept.log']);

  // 没有 git 的普通目录
  await mkdir(path.join(plain, 'node_modules'));
  await writeFile(path.join(plain, 'a.txt'), 'a');

  // 仓库外的东西，以及指向它的软链
  await writeFile(path.join(outside, 'secret.txt'), 'secret');
  await symlink(path.join(outside, 'secret.txt'), path.join(repo, 'link-out.txt'));
  await symlink(outside, path.join(repo, 'link-dir'));
  await symlink(path.join(repo, 'README.md'), path.join(repo, 'link-in.md'));
  await symlink(path.join(base, 'does-not-exist'), path.join(repo, 'dangling'));
});

after(async () => {
  await rm(base, { recursive: true, force: true });
});

async function status(promise: Promise<unknown>): Promise<number> {
  try {
    await promise;
    return 0;
  } catch (error) {
    assert.ok(error instanceof HttpError, String(error));
    return error.status;
  }
}

describe('resolveInside', () => {
  it('仓库里的文件和根目录本身都能定位', async () => {
    assert.equal(await resolveInside(repo, 'src/index.ts'), path.join(repo, 'src', 'index.ts'));
    assert.equal(await resolveInside(repo, ''), repo);
  });

  it('拒绝 ..、绝对路径、NUL', async () => {
    assert.equal(await status(resolveInside(repo, '../outside/secret.txt')), 400);
    assert.equal(await status(resolveInside(repo, 'src/../../outside')), 400);
    assert.equal(await status(resolveInside(repo, path.join(outside, 'secret.txt'))), 400);
    assert.equal(await status(resolveInside(repo, 'a\0b')), 400);
  });

  it('指向仓库外的软链读不了，指向仓库内的可以', async () => {
    assert.equal(await status(resolveInside(repo, 'link-out.txt')), 403);
    assert.equal(await status(resolveInside(repo, 'link-dir/secret.txt')), 403);
    assert.equal(await resolveInside(repo, 'link-in.md'), path.join(repo, 'README.md'));
  });

  it('不存在的路径是 404', async () => {
    assert.equal(await status(resolveInside(repo, 'nope.txt')), 404);
  });
});

describe('listDirectory', () => {
  const label = (entry: { name: string; kind: string }) => `${entry.kind === 'dir' ? '/' : ''}${entry.name}`;

  it('git 仓库：按 .gitignore 过滤，不列 .git，目录在前，数字按大小排，名字不分大小写', async () => {
    const view = await listDirectory(repo, '');
    assert.deepEqual(view.entries.map(label), [
      '/b-dir',
      '/link-dir',
      '/src',
      '.env',
      '.gitignore',
      'file2.txt',
      'file10.txt',
      'kept.log',
      'link-in.md',
      'link-out.txt',
      'README.md',
    ]);
    assert.equal(view.truncated, false);
    assert.equal(view.total, 11);
  });

  it('被跟踪的文件即使匹配忽略规则也列出来；没跟踪的 *.log 不列', async () => {
    assert.ok((await listDirectory(repo, '')).entries.some((entry) => entry.name === 'kept.log'));
    assert.deepEqual((await listDirectory(repo, 'src')).entries.map(label), ['index.ts']);
  });

  it('指向不存在的软链不列', async () => {
    assert.ok(!(await listDirectory(repo, '')).entries.some((entry) => entry.name === 'dangling'));
  });

  it('不是 git 仓库：只收掉 node_modules', async () => {
    assert.deepEqual((await listDirectory(plain, '')).entries.map(label), ['a.txt']);
  });

  it('指向仓库外的软链目录不能展开', async () => {
    assert.equal(await status(listDirectory(repo, 'link-dir')), 403);
  });

  it('不是目录、不存在都报错', async () => {
    assert.equal(await status(listDirectory(repo, 'README.md')), 400);
    assert.equal(await status(listDirectory(repo, 'nope')), 404);
  });
});

describe('statFile', () => {
  it('返回大小和修改时间，ETag 随内容变', async () => {
    const file = await statFile(repo, 'README.md');
    assert.equal(file.size, 5);
    assert.match(etagOf(file), /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
    assert.notEqual(etagOf(file), etagOf({ ...file, size: 6 }));
    assert.notEqual(etagOf(file), etagOf({ ...file, mtimeMs: file.mtimeMs + 1000 }));
  });

  it('目录、空路径、仓库外的软链都不行', async () => {
    assert.equal(await status(statFile(repo, 'src')), 400);
    assert.equal(await status(statFile(repo, '')), 400);
    assert.equal(await status(statFile(repo, 'link-out.txt')), 403);
  });
});

describe('parseRange', () => {
  it('三种单段写法', () => {
    assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
    assert.deepEqual(parseRange('bytes=900-', 1000), { start: 900, end: 999 });
    assert.deepEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999 });
  });

  it('终点超出文件大小时截到最后一个字节；后 n 个超过文件大小取整个文件', () => {
    assert.deepEqual(parseRange('bytes=990-5000', 1000), { start: 990, end: 999 });
    assert.deepEqual(parseRange('bytes=-5000', 1000), { start: 0, end: 999 });
  });

  it('起点超出文件大小、后 0 个字节：无法满足', () => {
    assert.equal(parseRange('bytes=1000-', 1000), 'unsatisfiable');
    assert.equal(parseRange('bytes=-0', 1000), 'unsatisfiable');
  });

  it('没有、多段、写法不对、终点小于起点：当没有 Range 整个返回', () => {
    assert.equal(parseRange(undefined, 1000), null);
    assert.equal(parseRange('bytes=0-1,5-6', 1000), null);
    assert.equal(parseRange('items=0-1', 1000), null);
    assert.equal(parseRange('bytes=-', 1000), null);
    assert.equal(parseRange('bytes=50-10', 1000), null);
    assert.equal(parseRange('bytes=0-10', 0), null);
  });
});
