import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { buildGitView, GIT_FILE_LIMIT, parseNumstat, parseStatus, readGitStatus, type ParsedStatus } from './git-status.ts';

const execFileAsync = promisify(execFile);
const OID = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

function record(...lines: string[]): string {
  return lines.map((line) => `${line}\0`).join('');
}

describe('parseStatus', () => {
  it('读出分支、远端和领先落后的提交数', () => {
    const parsed = parseStatus(
      record(`# branch.oid ${OID}`, '# branch.head main', '# branch.upstream origin/main', '# branch.ab +6 -2'),
    );
    assert.equal(parsed.oid, OID);
    assert.equal(parsed.branch, 'main');
    assert.equal(parsed.upstream, 'origin/main');
    assert.equal(parsed.ahead, 6);
    assert.equal(parsed.behind, 2);
    assert.deepEqual(parsed.entries, []);
  });

  it('还没有提交、HEAD 分离时对应字段是 null', () => {
    assert.equal(parseStatus(record('# branch.oid (initial)', '# branch.head main')).oid, null);
    assert.equal(parseStatus(record(`# branch.oid ${OID}`, '# branch.head (detached)')).branch, null);
  });

  it('按 XY 归成界面上的一种状态，路径里的空格原样保留', () => {
    const modes = '100644 100644 100644';
    const hashes = `${OID} ${OID}`;
    const parsed = parseStatus(
      record(
        `1 .M N... ${modes} ${hashes} src/app.ts`,
        `1 M. N... ${modes} ${hashes} docs/read me.md`,
        `1 A. N... 000000 100644 100644 ${hashes} new.ts`,
        `1 .D N... ${modes} ${hashes} old.ts`,
        `1 AD N... 000000 100644 000000 ${hashes} gone.ts`,
        `u UU N... ${modes} 100644 ${OID} ${OID} ${OID} both.ts`,
        '? notes/todo.txt',
      ),
    );
    assert.deepEqual(parsed.entries, [
      { path: 'src/app.ts', status: 'modified' },
      { path: 'docs/read me.md', status: 'modified' },
      { path: 'new.ts', status: 'added' },
      { path: 'old.ts', status: 'deleted' },
      { path: 'gone.ts', status: 'deleted' },
      { path: 'both.ts', status: 'conflicted' },
      { path: 'notes/todo.txt', status: 'untracked' },
    ]);
  });

  it('重命名记录后面的原路径不当成一条新记录', () => {
    const parsed = parseStatus(
      record(`2 R. N... 100644 100644 100644 ${OID} ${OID} R100 new name.ts`, 'old name.ts', '? after.txt'),
    );
    assert.deepEqual(parsed.entries, [
      { path: 'new name.ts', status: 'renamed' },
      { path: 'after.txt', status: 'untracked' },
    ]);
  });
});

describe('parseNumstat', () => {
  it('读出增删行数，二进制文件是 null', () => {
    const counts = parseNumstat(record('12\t3\tsrc/app.ts', '-\t-\tlogo.png', '0\t7\tdocs/read me.md'));
    assert.deepEqual(counts.get('src/app.ts'), { added: 12, deleted: 3 });
    assert.deepEqual(counts.get('logo.png'), { added: null, deleted: null });
    assert.deepEqual(counts.get('docs/read me.md'), { added: 0, deleted: 7 });
  });

  it('重命名记到新路径上', () => {
    const counts = parseNumstat(`${record('4\t1\t')}${record('old.ts', 'new.ts', '2\t0\tnext.ts')}`);
    assert.deepEqual([...counts.keys()], ['new.ts', 'next.ts']);
    assert.deepEqual(counts.get('new.ts'), { added: 4, deleted: 1 });
  });
});

describe('buildGitView', () => {
  function status(entries: ParsedStatus['entries']): ParsedStatus {
    return { oid: OID, branch: 'main', upstream: null, ahead: 0, behind: 0, entries };
  }

  it('改得多的排前面，未跟踪的放最后，总行数是所有文件的', () => {
    const view = buildGitView(
      status([
        { path: 'b.ts', status: 'modified' },
        { path: 'z.txt', status: 'untracked' },
        { path: 'a.ts', status: 'modified' },
        { path: 'big.ts', status: 'modified' },
      ]),
      new Map([
        ['a.ts', { added: 1, deleted: 1 }],
        ['b.ts', { added: 1, deleted: 1 }],
        ['big.ts', { added: 40, deleted: 2 }],
      ]),
    );
    assert.ok(view.ok);
    assert.deepEqual(
      view.files.map((file) => file.path),
      ['big.ts', 'a.ts', 'b.ts', 'z.txt'],
    );
    assert.equal(view.head, OID.slice(0, 7));
    assert.equal(view.added, 42);
    assert.equal(view.deleted, 4);
    assert.deepEqual(view.files[3], { path: 'z.txt', status: 'untracked', added: null, deleted: null });
  });

  it('文件太多时只列前面的，总数照实给', () => {
    const entries = Array.from({ length: GIT_FILE_LIMIT + 5 }, (_, index) => ({
      path: `f${String(index).padStart(3, '0')}.ts`,
      status: 'modified' as const,
    }));
    const view = buildGitView(status(entries), new Map());
    assert.ok(view.ok);
    assert.equal(view.files.length, GIT_FILE_LIMIT);
    assert.equal(view.totalFiles, GIT_FILE_LIMIT + 5);
  });
});

describe('readGitStatus', () => {
  async function withRepo(check: (root: string) => Promise<void>): Promise<void> {
    const root = await mkdtemp(path.join(tmpdir(), 'xiaohei-git-'));
    try {
      await check(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  async function git(root: string, ...args: string[]): Promise<void> {
    // 不读用户自己的 git 配置（签名、hooks 之类），测试结果只取决于这里的命令。
    await execFileAsync('git', ['-C', root, '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
  }

  it('在真实仓库里读出分支和各类变更', async () => {
    await withRepo(async (root) => {
      await git(root, 'init', '-q', '-b', 'main');
      await writeFile(path.join(root, 'kept.txt'), 'one\ntwo\n');
      await writeFile(path.join(root, 'gone.txt'), 'bye\n');
      await git(root, 'add', '.');
      await git(root, 'commit', '-q', '-m', 'init');

      await writeFile(path.join(root, 'kept.txt'), 'one\ntwo\nthree\n');
      await rm(path.join(root, 'gone.txt'));
      await mkdir(path.join(root, 'new dir'));
      await writeFile(path.join(root, 'new dir', 'a b.txt'), 'hi\n');

      const view = await readGitStatus(root);
      assert.ok(view.ok, view.ok ? '' : view.error);
      assert.equal(view.branch, 'main');
      assert.equal(view.upstream, null);
      assert.deepEqual(view.files, [
        { path: 'gone.txt', status: 'deleted', added: 0, deleted: 1 },
        { path: 'kept.txt', status: 'modified', added: 1, deleted: 0 },
        // 新目录整个算一条，和 git status 默认显示的一样。
        { path: 'new dir/', status: 'untracked', added: null, deleted: null },
      ]);
      assert.equal(view.added, 1);
      assert.equal(view.deleted, 1);
    });
  });

  it('还没有提交的仓库只列状态，不报错', async () => {
    await withRepo(async (root) => {
      await git(root, 'init', '-q', '-b', 'main');
      await writeFile(path.join(root, 'first.txt'), 'x\n');
      const view = await readGitStatus(root);
      assert.ok(view.ok);
      assert.equal(view.head, null);
      assert.deepEqual(view.files, [{ path: 'first.txt', status: 'untracked', added: null, deleted: null }]);
    });
  });

  it('目录不在了、不是仓库时给出能看懂的原因', async () => {
    await withRepo(async (root) => {
      const missing = await readGitStatus(path.join(root, 'nope'));
      assert.deepEqual(missing, { ok: false, error: '仓库目录不存在' });
      const plain = await readGitStatus(root);
      assert.equal(plain.ok, false);
    });
  });
});
