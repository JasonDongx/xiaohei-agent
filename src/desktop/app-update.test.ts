import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  AppUpdateService,
  candidateNodeBinDirs,
  compareNodeVersions,
  detectGitProxy,
  nodeToolsEnv,
  parseAheadBehind,
  parseBuiltApp,
  parseCommitLog,
  resolveNodeTools,
  runProcess,
  type NodeTools,
  type RunCommand,
  type RunResult,
} from '../../desktop/app-update.ts';
import type { AppUpdateProgress } from './protocol.ts';
import { hasAppUpdate } from './app-update-state.ts';
import { computeWorktreeHash } from './worktree-hash.ts';

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout;
}

/** 建一个带 bare remote 和本地克隆的临时仓库，返回两边的路径。 */
async function makeRepos(): Promise<{ root: string; remote: string; seed: string; local: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'xiaohei-update-'));
  const remote = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  const local = path.join(root, 'local');
  await mkdir(remote);
  await mkdir(seed);
  await git(remote, 'init', '--bare', '-b', 'main');
  await git(seed, 'init', '-b', 'main');
  await git(seed, 'config', 'user.name', 'test');
  await git(seed, 'config', 'user.email', 'test@example.com');
  await git(seed, 'remote', 'add', 'origin', remote);
  await writeFile(path.join(seed, 'README.md'), 'first\n');
  await writeFile(path.join(seed, '.gitignore'), 'node_modules/\ndist/\nrelease/\n');
  await writeFile(
    path.join(seed, 'package.json'),
    `${JSON.stringify({ name: 'xiaohei-test', version: '0.1.0', scripts: { 'desktop:build': 'echo build', 'desktop:pack:app': 'echo pack' } })}\n`,
  );
  await mkdir(path.join(seed, 'scripts'));
  await writeFile(path.join(seed, 'scripts', 'install-update.mjs'), '// test\n');
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-m', 'init');
  await git(seed, 'push', '-u', 'origin', 'main');
  await execFileAsync('git', ['clone', remote, local], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  await git(local, 'config', 'user.name', 'test');
  await git(local, 'config', 'user.email', 'test@example.com');
  // 已经装过依赖的仓库（node_modules 被 .gitignore 忽略，stash -u 不会动它）
  await mkdir(path.join(local, 'node_modules'));
  await writeFile(path.join(local, 'node_modules', '.keep'), '');
  return { root, remote, seed, local };
}

const FAKE_TOOLS: NodeTools = { binDir: '/usr/bin', node: '/usr/bin/true', npm: '/usr/bin/npm' };

/** 清理临时目录：git 的后台钩子偶尔还往里写，删不掉就重试几次。 */
async function cleanup(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }
}

function fakeRunner(npmCalls: string[][], builtApp: string): RunCommand {
  return async (command, args, options): Promise<RunResult> => {
    if (command === 'git') return await runProcess(command, args, options);
    npmCalls.push(args);
    if (args[0] === 'run' && args[1] === 'desktop:pack:app') {
      return { stdout: `已打包：${builtApp}\nbuilt-app: ${builtApp}\n`, stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
}

describe('app-update 解析', () => {
  it('rev-list 的领先/落后计数：左是本地独有，右是远端独有', () => {
    assert.deepEqual(parseAheadBehind('0\t3\n'), { ahead: 0, behind: 3 });
    assert.deepEqual(parseAheadBehind('2 0'), { ahead: 2, behind: 0 });
    assert.throws(() => parseAheadBehind('oops'), /解析 git 提交计数失败/);
  });

  it('git log 每行 sha 和标题，标题里的 tab 保留', () => {
    assert.deepEqual(parseCommitLog('abc1234\t修一下 bug\n\ndef5678\t带\ttab 的标题\n'), [
      { sha: 'abc1234', subject: '修一下 bug' },
      { sha: 'def5678', subject: '带\ttab 的标题' },
    ]);
  });

  it('从打包输出里找 built-app 行', () => {
    assert.equal(parseBuiltApp('已打包：/x/小黑.app\nbuilt-app: /x/小黑.app\n'), '/x/小黑.app');
    assert.equal(parseBuiltApp('没有这一行'), undefined);
  });

  it('nvm 候选目录优先 alias/default 指向的版本，其次从新到旧', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'xiaohei-home-'));
    try {
      for (const version of ['v20.11.1', 'v24.15.0', 'v22.1.0']) {
        await mkdir(path.join(home, '.nvm', 'versions', 'node', version, 'bin'), { recursive: true });
      }
      await mkdir(path.join(home, '.nvm', 'alias'), { recursive: true });
      await writeFile(path.join(home, '.nvm', 'alias', 'default'), '24\n');
      const dirs = candidateNodeBinDirs({ PATH: '/usr/bin:/bin' }, home);
      assert.deepEqual(dirs.slice(0, 5), [
        '/usr/bin',
        '/bin',
        path.join(home, '.nvm', 'versions', 'node', 'v24.15.0', 'bin'),
        path.join(home, '.nvm', 'versions', 'node', 'v22.1.0', 'bin'),
        path.join(home, '.nvm', 'versions', 'node', 'v20.11.1', 'bin'),
      ]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('Windows 候选目录：PATH 外加 Program Files\\nodejs、Volta、NVM_SYMLINK', () => {
    const dirs = candidateNodeBinDirs(
      {
        Path: 'C:\\Windows;C:\\tools',
        ProgramFiles: 'C:\\Program Files',
        LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local',
        NVM_SYMLINK: 'C:\\nvm4w',
      },
      'C:\\Users\\x',
      'win32',
    );
    assert.deepEqual(dirs.slice(0, 3), ['C:\\Windows', 'C:\\tools', 'C:\\Program Files\\nodejs']);
    assert.ok(dirs.includes(path.win32.join('C:\\Users\\x\\AppData\\Local', 'Volta', 'bin')));
    assert.ok(dirs.includes('C:\\nvm4w'));
  });

  it('版本号按数字比，不当字符串比', () => {
    assert.ok(compareNodeVersions('v24.15.0', 'v24.9.9') > 0);
    assert.ok(compareNodeVersions('v20.11.1', 'v24.15.0') < 0);
    assert.equal(compareNodeVersions('v24.15.0', '24.15.0'), 0);
  });

  it('resolveNodeTools 跳过缺 npm 的目录，并给 PATH 前置 node 目录', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xiaohei-tools-'));
    try {
      const onlyNode = path.join(root, 'only-node');
      const both = path.join(root, 'both');
      await mkdir(onlyNode);
      await mkdir(both);
      await writeFile(path.join(onlyNode, 'node'), '#!/bin/sh\n');
      for (const name of ['node', 'npm']) {
        const file = path.join(both, name);
        await writeFile(file, '#!/bin/sh\n');
        await chmod(file, 0o755);
      }
      await chmod(path.join(onlyNode, 'node'), 0o755);
      const found = await resolveNodeTools({
        env: { PATH: `${onlyNode}${path.delimiter}${both}`, SHELL: '' },
        home: root,
        shellFallback: false,
      });
      assert.deepEqual(found, { binDir: both, node: path.join(both, 'node'), npm: path.join(both, 'npm') });
      const env = nodeToolsEnv(found, { PATH: '/usr/bin' });
      assert.equal(env.PATH, `${both}${path.delimiter}/usr/bin`);
      assert.equal(env.NO_COLOR, '1');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('AppUpdateService', () => {
  it('远端每个自然日只自动 fetch 一次，本地检查不联网，手动检查可强制刷新', async () => {
    const repos = await makeRepos();
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    try {
      let now = new Date(2026, 11, 25, 10, 0, 0);
      const fetches: string[][] = [];
      const run: RunCommand = async (command, args, options) => {
        if (command === 'git' && args.includes('fetch')) fetches.push(args);
        return await runProcess(command, args, options);
      };
      const options = {
        userDataDir: userData,
        packaged: true,
        defaultRepoPath: repos.local,
        run,
        nodeTools: async () => FAKE_TOOLS,
        now: () => now,
      };
      const service = new AppUpdateService(options);

      // 并发的启动检查也只跑一轮；成功日期落盘，换服务实例仍不重复。
      const [first] = await Promise.all([service.checkDaily(), service.checkDaily()]);
      assert.equal(fetches.length, 1);
      assert.equal(first.remoteCheckedAt, now.toISOString());
      const restarted = new AppUpdateService(options);
      await restarted.checkDaily();
      assert.equal(fetches.length, 1);

      // 本地改动实时可见，但不访问网络。
      await writeFile(path.join(repos.local, 'scratch.txt'), 'wip\n');
      const local = await restarted.checkLocal();
      assert.equal(local.dirty, true);
      assert.equal(local.remoteCheckedAt, first.remoteCheckedAt);
      assert.equal(fetches.length, 1);

      // 远端的新提交不会被本地检查假装看见；手动按钮强制 fetch 后才出现。
      await writeFile(path.join(repos.seed, 'remote.txt'), 'new\n');
      await git(repos.seed, 'add', '.');
      await git(repos.seed, 'commit', '-m', '远端新提交');
      await git(repos.seed, 'push', 'origin', 'main');
      assert.equal((await restarted.checkLocal()).behind, 0);
      assert.equal(fetches.length, 1);
      assert.equal((await restarted.check()).behind, 1);
      assert.equal(fetches.length, 2);

      // 手动检查也算今天的成功检查；跨自然日后自动检查才再次联网。
      await restarted.checkDaily();
      assert.equal(fetches.length, 2);
      now = new Date(2026, 11, 26, 9, 0, 0);
      await restarted.checkDaily();
      assert.equal(fetches.length, 3);
    } finally {
      await cleanup(repos.root);
      await cleanup(userData);
    }
  });

  it('检查落后提交，脏工作区自动 stash 后拉取构建并恢复', async () => {
    const repos = await makeRepos();
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    const builtApp = await mkdtemp(path.join(tmpdir(), 'xiaohei-built-'));
    try {
      const npmCalls: string[][] = [];
      const service = new AppUpdateService({
        userDataDir: userData,
        packaged: true,
        defaultRepoPath: repos.local,
        installPath: path.join(repos.root, 'Applications', '小黑.app'),
        pid: process.pid,
        run: fakeRunner(npmCalls, builtApp),
        nodeTools: async () => FAKE_TOOLS,
        now: () => new Date('2026-12-22T10:00:00.000Z'),
      });

      const initial = await service.view();
      assert.equal(initial.repoValid, true);
      assert.equal(initial.branch, 'main');
      assert.equal(initial.packaged, true);

      const clean = await service.check();
      assert.equal(clean.behind, 0);
      assert.equal(clean.ahead, 0);
      assert.equal(clean.dirty, false);
      assert.equal(clean.upstream, 'origin/main');
      assert.equal(clean.targetVersion, '0.1.1');

      // 远端来了一个新提交
      await writeFile(path.join(repos.seed, 'feature.txt'), 'new\n');
      await git(repos.seed, 'add', '.');
      await git(repos.seed, 'commit', '-m', '加一个新功能');
      await git(repos.seed, 'push', 'origin', 'main');

      const checked = await service.check();
      assert.equal(checked.behind, 1);
      assert.equal(checked.commits.length, 1);
      assert.equal(checked.commits[0]?.subject, '加一个新功能');
      assert.equal(checked.targetVersion, '0.1.2');
      assert.equal(checked.dirty, false);

      // 工作区有没提交的文件：检查能看出来，更新不拦住，先自动 stash、拉完再恢复
      await writeFile(path.join(repos.local, 'scratch.txt'), 'wip\n');
      const dirty = await service.check();
      assert.equal(dirty.dirty, true);
      assert.equal(dirty.dirtyFiles, 1);

      const progress: AppUpdateProgress[] = [];
      const prepared = await service.prepare((event) => progress.push(event));
      assert.equal(prepared.pulled, 1);
      assert.equal(prepared.builtApp, builtApp);
      assert.equal(prepared.commit.length, 7);
      assert.equal(prepared.version, '0.1.2');
      assert.deepEqual(
        progress.map((event) => `${event.phase}:${event.state}`),
        [
          'stash:running',
          'stash:done',
          'pull:running',
          'pull:done',
          'restore:running',
          'restore:done',
          'deps:skipped',
          'build:running',
          'build:done',
          'pack:running',
          'pack:done',
        ],
      );
      assert.deepEqual(npmCalls, [
        ['run', 'desktop:build'],
        ['run', 'desktop:pack:app', '--', '--no-install'],
      ]);
      // 本地确实拉到了那个提交，未提交的新文件也还在
      assert.equal((await git(repos.local, 'rev-parse', '--short', 'HEAD')).trim(), prepared.commit);
      assert.equal(await readFile(path.join(repos.local, 'scratch.txt'), 'utf8'), 'wip\n');
      assert.equal((await git(repos.local, 'stash', 'list')).trim(), '');

      // 安装前要在仓库里有安装脚本；用 /usr/bin/true 顶替 node，只验证启动成功
      await service.install();
      await assert.rejects(service.install(), /还没有准备好的版本/);
    } finally {
      await cleanup(repos.root);
      await cleanup(userData);
      await cleanup(builtApp);
    }
  });

  it('本地改动和上游冲突：停下并提示，stash 留着，不继续打包', async () => {
    const repos = await makeRepos();
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    try {
      const npmCalls: string[][] = [];
      const service = new AppUpdateService({
        userDataDir: userData,
        packaged: true,
        defaultRepoPath: repos.local,
        run: fakeRunner(npmCalls, '/tmp/never'),
        nodeTools: async () => FAKE_TOOLS,
      });
      await writeFile(path.join(repos.local, 'README.md'), 'local edit\n');
      await writeFile(path.join(repos.seed, 'README.md'), 'upstream edit\n');
      await git(repos.seed, 'add', '.');
      await git(repos.seed, 'commit', '-m', '上游也改了 README');
      await git(repos.seed, 'push', 'origin', 'main');

      const progress: AppUpdateProgress[] = [];
      await assert.rejects(service.prepare((event) => progress.push(event)), /本地改动和上游更新冲突/);
      assert.deepEqual(
        progress.map((event) => `${event.phase}:${event.state}`),
        ['stash:running', 'stash:done', 'pull:running', 'pull:done', 'restore:running', 'restore:failed'],
      );
      assert.ok(progress.some((event) => event.phase === 'restore' && event.error?.includes('README.md')));
      assert.notEqual((await git(repos.local, 'stash', 'list')).trim(), '');
      assert.ok((await git(repos.local, 'diff', '--name-only', '--diff-filter=U')).includes('README.md'));
      const view = await service.view();
      assert.equal(view.lastUpdate?.status, 'failed');
      assert.match(view.lastUpdate?.message ?? '', /冲突/);
      assert.deepEqual(npmCalls, []);
    } finally {
      await cleanup(repos.root);
      await cleanup(userData);
    }
  });

  it('本地有未推送提交时自动变基后更新，本地提交和未提交文件都保留', async () => {
    const repos = await makeRepos();
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    const builtApp = await mkdtemp(path.join(tmpdir(), 'xiaohei-built-'));
    try {
      const npmCalls: string[][] = [];
      const service = new AppUpdateService({
        userDataDir: userData,
        packaged: true,
        defaultRepoPath: repos.local,
        run: fakeRunner(npmCalls, builtApp),
        nodeTools: async () => FAKE_TOOLS,
      });
      await writeFile(path.join(repos.local, 'local.txt'), 'ahead\n');
      await git(repos.local, 'add', '.');
      await git(repos.local, 'commit', '-m', '本地提交');
      await writeFile(path.join(repos.seed, 'upstream.txt'), 'behind\n');
      await git(repos.seed, 'add', '.');
      await git(repos.seed, 'commit', '-m', '远端提交');
      await git(repos.seed, 'push', 'origin', 'main');
      await writeFile(path.join(repos.local, 'wip.txt'), 'wip\n');

      const progress: AppUpdateProgress[] = [];
      const prepared = await service.prepare((event) => progress.push(event));
      assert.equal(prepared.pulled, 1);
      assert.deepEqual(
        progress.map((event) => `${event.phase}:${event.state}`),
        [
          'stash:running',
          'stash:done',
          'pull:running',
          'pull:running',
          'pull:done',
          'restore:running',
          'restore:done',
          'deps:skipped',
          'build:running',
          'build:done',
          'pack:running',
          'pack:done',
        ],
      );
      assert.ok(progress.some((event) => event.phase === 'pull' && event.detail?.includes('变基')));
      const log = await git(repos.local, 'log', '--format=%s');
      assert.match(log, /本地提交/);
      assert.match(log, /远端提交/);
      assert.equal((await git(repos.local, 'rev-parse', '--short', 'HEAD')).trim(), prepared.commit);
      assert.equal(await readFile(path.join(repos.local, 'local.txt'), 'utf8'), 'ahead\n');
      assert.equal(await readFile(path.join(repos.local, 'upstream.txt'), 'utf8'), 'behind\n');
      assert.equal(await readFile(path.join(repos.local, 'wip.txt'), 'utf8'), 'wip\n');
      assert.equal((await git(repos.local, 'stash', 'list')).trim(), '');
    } finally {
      await cleanup(repos.root);
      await cleanup(userData);
      await cleanup(builtApp);
    }
  });

  it('变基冲突时停在中途，stash 留着，不继续打包', async () => {
    const repos = await makeRepos();
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    try {
      const npmCalls: string[][] = [];
      const service = new AppUpdateService({
        userDataDir: userData,
        packaged: true,
        defaultRepoPath: repos.local,
        run: fakeRunner(npmCalls, '/tmp/never'),
        nodeTools: async () => FAKE_TOOLS,
      });
      await writeFile(path.join(repos.local, 'README.md'), 'local conflicted edit\n');
      await git(repos.local, 'add', '.');
      await git(repos.local, 'commit', '-m', '本地改 README');
      await writeFile(path.join(repos.seed, 'README.md'), 'upstream conflicted edit\n');
      await git(repos.seed, 'add', '.');
      await git(repos.seed, 'commit', '-m', '远端改 README');
      await git(repos.seed, 'push', 'origin', 'main');
      await writeFile(path.join(repos.local, 'wip.txt'), 'wip\n');

      const progress: AppUpdateProgress[] = [];
      await assert.rejects(service.prepare((event) => progress.push(event)), /git rebase 停在中途/);
      assert.ok(progress.some((event) => event.phase === 'pull' && event.state === 'failed'));
      const gitDir = (await git(repos.local, 'rev-parse', '--absolute-git-dir')).trim();
      const rebasing =
        (await stat(path.join(gitDir, 'rebase-merge')).then(
          () => true,
          () => false,
        )) ||
        (await stat(path.join(gitDir, 'rebase-apply')).then(
          () => true,
          () => false,
        ));
      assert.equal(rebasing, true);
      assert.notEqual((await git(repos.local, 'stash', 'list')).trim(), '');
      await assert.rejects(stat(path.join(repos.local, 'wip.txt')));
      const view = await service.view();
      assert.equal(view.lastUpdate?.status, 'failed');
      assert.match(view.lastUpdate?.message ?? '', /git rebase 停在中途/);
      assert.deepEqual(npmCalls, []);
    } finally {
      await cleanup(repos.root);
      await cleanup(userData);
    }
  });

  it('远端拉取失败时把暂存的本地改动放回去', async () => {
    const repos = await makeRepos();
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    try {
      const npmCalls: string[][] = [];
      const service = new AppUpdateService({
        userDataDir: userData,
        packaged: true,
        defaultRepoPath: repos.local,
        run: fakeRunner(npmCalls, '/tmp/never'),
        nodeTools: async () => FAKE_TOOLS,
      });
      await writeFile(path.join(repos.local, 'wip.txt'), 'wip\n');
      await git(repos.local, 'remote', 'set-url', 'origin', path.join(repos.root, 'missing.git'));

      const progress: AppUpdateProgress[] = [];
      await assert.rejects(service.prepare((event) => progress.push(event)), /拉取最新代码失败/);
      assert.deepEqual(
        progress.map((event) => `${event.phase}:${event.state}`),
        ['stash:running', 'stash:done', 'pull:running', 'pull:failed', 'restore:running', 'restore:done'],
      );
      assert.equal(await readFile(path.join(repos.local, 'wip.txt'), 'utf8'), 'wip\n');
    } finally {
      await cleanup(repos.root);
      await cleanup(userData);
    }
  });

  it('本地没提交的 package.json 改动也会装依赖', async () => {
    const repos = await makeRepos();
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    const builtApp = await mkdtemp(path.join(tmpdir(), 'xiaohei-built-'));
    try {
      const npmCalls: string[][] = [];
      const service = new AppUpdateService({
        userDataDir: userData,
        packaged: true,
        defaultRepoPath: repos.local,
        run: fakeRunner(npmCalls, builtApp),
        nodeTools: async () => FAKE_TOOLS,
      });
      // 本地改了 package.json（没提交），上游只动了 README
      await writeFile(
        path.join(repos.local, 'package.json'),
        `${JSON.stringify({ name: 'xiaohei-test', version: '0.0.2', scripts: { 'desktop:build': 'echo build', 'desktop:pack:app': 'echo pack' } })}\n`,
      );
      await writeFile(path.join(repos.seed, 'README.md'), 'readme\n');
      await git(repos.seed, 'add', '.');
      await git(repos.seed, 'commit', '-m', '改 README');
      await git(repos.seed, 'push', 'origin', 'main');

      const progress: AppUpdateProgress[] = [];
      await service.prepare((event) => progress.push(event));
      assert.deepEqual(npmCalls[0], ['install', '--no-audit', '--no-fund']);
      assert.ok(
        progress.some((event) => event.phase === 'deps' && event.state === 'running' && event.detail === '本地 package.json 有改动'),
      );
      // 本地改动恢复回工作区了
      assert.match(await readFile(path.join(repos.local, 'package.json'), 'utf8'), /0\.0\.2/);
    } finally {
      await cleanup(repos.root);
      await cleanup(userData);
      await cleanup(builtApp);
    }
  });

  it('package.json 变了才跑 npm install', async () => {
    const repos = await makeRepos();
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    const builtApp = await mkdtemp(path.join(tmpdir(), 'xiaohei-built-'));
    try {
      const npmCalls: string[][] = [];
      const service = new AppUpdateService({
        userDataDir: userData,
        packaged: true,
        defaultRepoPath: repos.local,
        run: fakeRunner(npmCalls, builtApp),
        nodeTools: async () => FAKE_TOOLS,
      });
      await writeFile(
        path.join(repos.seed, 'package.json'),
        `${JSON.stringify({ name: 'xiaohei-test', version: '0.0.1', scripts: { 'desktop:build': 'echo build', 'desktop:pack:app': 'echo pack' } })}\n`,
      );
      await git(repos.seed, 'add', '.');
      await git(repos.seed, 'commit', '-m', '加依赖');
      await git(repos.seed, 'push', 'origin', 'main');
      const progress: AppUpdateProgress[] = [];
      await service.prepare((event) => progress.push(event));
      assert.deepEqual(npmCalls[0], ['install', '--no-audit', '--no-fund']);
      assert.ok(progress.some((event) => event.phase === 'deps' && event.state === 'done'));
    } finally {
      await cleanup(repos.root);
      await cleanup(userData);
      await cleanup(builtApp);
    }
  });

  it('开发模式不打包安装包，仓库路径填错给出原因', async () => {
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    try {
      const service = new AppUpdateService({
        userDataDir: userData,
        packaged: false,
        defaultRepoPath: path.join(userData, 'nope'),
        run: async () => ({ stdout: '', stderr: '' }),
        nodeTools: async () => FAKE_TOOLS,
      });
      const view = await service.view();
      assert.equal(view.repoValid, false);
      assert.match(view.repoProblem ?? '', /目录不存在/);
      await assert.rejects(service.prepare(() => undefined), /开发模式不走安装包更新/);
      await assert.rejects(service.setRepo('relative/path'), /绝对路径/);
    } finally {
      await cleanup(userData);
    }
  });

  it('不是小黑的仓库不跑构建，免得 npm 往上找到别的 package.json', async () => {
    const repos = await makeRepos();
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    try {
      // 把 package.json 从远端删掉，本地拉下来后 prepare 应该拒绝
      await cleanup(path.join(repos.seed, 'package.json'));
      await git(repos.seed, 'add', '-A');
      await git(repos.seed, 'commit', '-m', '去掉构建脚本');
      await git(repos.seed, 'push', 'origin', 'main');
      const calls: string[][] = [];
      const service = new AppUpdateService({
        userDataDir: userData,
        packaged: true,
        defaultRepoPath: repos.local,
        run: fakeRunner(calls, '/tmp/never'),
        nodeTools: async () => FAKE_TOOLS,
      });
      await assert.rejects(service.prepare(() => undefined), /没有 desktop:build/);
      assert.deepEqual(calls, []);
    } finally {
      await cleanup(repos.root);
      await cleanup(userData);
    }
  });

  it('本地或 origin/main 领先当前运行版本时提示更新，并能检查跨运行版本的依赖变化', async () => {
    const repos = await makeRepos();
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    const builtApp = await mkdtemp(path.join(tmpdir(), 'xiaohei-built-'));
    try {
      const runningCommit = (await git(repos.local, 'rev-parse', 'HEAD')).trim();
      const npmCalls: string[][] = [];
      const service = new AppUpdateService({
        userDataDir: userData,
        packaged: true,
        defaultRepoPath: repos.local,
        runningCommit,
        runningVersion: '0.1.1',
        runningDirty: true,
        run: fakeRunner(npmCalls, builtApp),
        nodeTools: async () => FAKE_TOOLS,
      });

      await writeFile(
        path.join(repos.local, 'package.json'),
        `${JSON.stringify({ name: 'xiaohei-test', version: '0.0.3', scripts: { 'desktop:build': 'echo build', 'desktop:pack:app': 'echo pack' } })}\n`,
      );
      await git(repos.local, 'add', '.');
      await git(repos.local, 'commit', '-m', '本地更新依赖并推送');
      await git(repos.local, 'push', 'origin', 'main');

      await writeFile(path.join(repos.local, 'wip.txt'), 'wip\n');
      const view = await service.view();
      assert.equal(view.appCommit, runningCommit.slice(0, 7));
      assert.equal(view.appVersion, '0.1.1');
      assert.equal(view.appDirty, true);
      assert.equal(view.appBehindLocal, 1);
      assert.equal(view.appDiverged, false);
      assert.equal(view.appCommits?.[0]?.subject, '本地更新依赖并推送');
      assert.equal(view.dirty, true);
      assert.equal(view.dirtyFiles, 1);

      const checked = await service.check();
      assert.equal(checked.behind, 0);
      assert.equal(checked.ahead, 0);
      assert.equal(checked.appCommit, runningCommit.slice(0, 7));
      assert.equal(checked.appBehindLocal, 1);
      assert.equal(checked.appBehindUpstream, 1);
      assert.equal(checked.appDiverged, false);
      assert.equal(checked.appCommits?.[0]?.subject, '本地更新依赖并推送');
      assert.equal(checked.dirty, true);

      const prepared = await service.prepare(() => undefined);
      assert.equal(prepared.pulled, 0);
      assert.deepEqual(npmCalls[0], ['install', '--no-audit', '--no-fund']);
      assert.equal(await readFile(path.join(repos.local, 'wip.txt'), 'utf8'), 'wip\n');
    } finally {
      await cleanup(repos.root);
      await cleanup(userData);
      await cleanup(builtApp);
    }
  });

  it('当前运行版本被 amend 改写或不在当前分支祖先链上时标记 appDiverged', async () => {
    const repos = await makeRepos();
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    try {
      await writeFile(path.join(repos.local, 'a.txt'), 'v1\n');
      await git(repos.local, 'add', '.');
      await git(repos.local, 'commit', '-m', '旧提交');
      const runningCommit = (await git(repos.local, 'rev-parse', 'HEAD')).trim();

      await writeFile(path.join(repos.local, 'a.txt'), 'v2\n');
      await git(repos.local, 'add', '.');
      await git(repos.local, 'commit', '--amend', '-m', '改写后的提交');

      const service = new AppUpdateService({
        userDataDir: userData,
        packaged: true,
        defaultRepoPath: repos.local,
        runningCommit,
        run: fakeRunner([], '/tmp/never'),
        nodeTools: async () => FAKE_TOOLS,
      });

      const view = await service.view();
      assert.equal(view.appCommit, runningCommit.slice(0, 7));
      assert.equal(view.appDiverged, true);

      const checked = await service.check();
      assert.equal(checked.behind, 0);
      assert.equal(checked.ahead, 1);
      assert.equal(checked.appDiverged, true);
    } finally {
      await cleanup(repos.root);
      await cleanup(userData);
    }
  });

  it('工作区改动已打进运行构建时不算新更新，改动变了才提示', async () => {
    const repos = await makeRepos();
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    try {
      const runningCommit = (await git(repos.local, 'rev-parse', 'HEAD')).trim();
      await writeFile(path.join(repos.local, 'README.md'), 'first\nwip\n');
      const worktreeHash = await computeWorktreeHash(
        repos.local,
        async (args) => await git(repos.local, ...args),
      );
      const service = new AppUpdateService({
        userDataDir: userData,
        packaged: true,
        defaultRepoPath: repos.local,
        runningCommit,
        runningDirty: true,
        runningWorktreeHash: worktreeHash,
        run: fakeRunner([], '/tmp/never'),
        nodeTools: async () => FAKE_TOOLS,
      });

      // 打包后重启：工作区还是那些改动，指纹和打包时一致，不算新更新
      const same = await service.check();
      assert.equal(same.dirty, true);
      assert.equal(same.worktreeHash, worktreeHash);
      assert.equal(same.worktreeSameAsBuild, true);
      assert.equal(hasAppUpdate(same), false);
      const view = await service.view();
      assert.equal(view.worktreeSameAsBuild, true);
      assert.equal(hasAppUpdate(view), false);

      // git add 同一份改动不改变指纹
      await git(repos.local, 'add', 'README.md');
      const staged = await service.check();
      assert.equal(staged.worktreeSameAsBuild, true);

      // 再改一点内容，指纹变了，重新提示
      await writeFile(path.join(repos.local, 'README.md'), 'first\nwip\nmore\n');
      const changed = await service.check();
      assert.equal(changed.dirty, true);
      assert.notEqual(changed.worktreeHash, worktreeHash);
      assert.equal(changed.worktreeSameAsBuild, false);
      assert.equal(hasAppUpdate(changed), true);
    } finally {
      await cleanup(repos.root);
      await cleanup(userData);
    }
  });

  it('关闭更新提示后状态不变不再提示，状态变了重新提示', async () => {
    const repos = await makeRepos();
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    try {
      await writeFile(path.join(repos.local, 'README.md'), 'first\nwip\n');
      const service = new AppUpdateService({
        userDataDir: userData,
        packaged: true,
        defaultRepoPath: repos.local,
        run: fakeRunner([], '/tmp/never'),
        nodeTools: async () => FAKE_TOOLS,
      });

      const first = await service.checkLocal();
      assert.equal(first.dismissed, undefined);
      assert.ok(first.signature);
      await service.dismiss(first.signature);

      const again = await service.checkLocal();
      assert.equal(again.signature, first.signature);
      assert.equal(again.dismissed, true);

      // 工作区又改了，签名变了，重新提示
      await writeFile(path.join(repos.local, 'README.md'), 'first\nwip\nmore\n');
      const changed = await service.checkLocal();
      assert.notEqual(changed.signature, first.signature);
      assert.equal(changed.dismissed, undefined);
    } finally {
      await cleanup(repos.root);
      await cleanup(userData);
    }
  });
});

describe('detectGitProxy', () => {
  it('跳过失效的环境变量代理，命中第一个可用通道', async () => {
    const tried: string[] = [];
    const run: RunCommand = async (_command, args) => {
      tried.push(args[3]);
      if (args[3] === 'http.proxy=http://127.0.0.1:9697') return { stdout: '', stderr: '' };
      throw new Error('CONNECT tunnel failed, response 502');
    };
    const env = await detectGitProxy('D:/repo', run, { HTTPS_PROXY: 'http://127.0.0.1:4936' });
    assert.equal(tried[0], 'http.proxy=http://127.0.0.1:4936');
    assert.equal(tried[1], 'http.proxy=http://127.0.0.1:9697');
    assert.equal(env.GIT_CONFIG_COUNT, '2');
    assert.equal(env.GIT_CONFIG_VALUE_0, 'http://127.0.0.1:9697');
    assert.equal(env.GIT_CONFIG_VALUE_1, 'http://127.0.0.1:9697');
  });

  it('全不通时以空代理覆盖环境变量，走直连', async () => {
    const run: RunCommand = async () => {
      throw new Error('timeout');
    };
    const env = await detectGitProxy('D:/repo', run, { HTTP_PROXY: 'http://127.0.0.1:4936' });
    assert.equal(env.GIT_CONFIG_VALUE_0, '');
    assert.equal(env.GIT_CONFIG_VALUE_1, '');
  });
});

describe('默认仓库路径', () => {
  it('打包版没手动选过仓库路径时留空并给出提示', async () => {
    const userData = await mkdtemp(path.join(tmpdir(), 'xiaohei-userdata-'));
    try {
      const service = new AppUpdateService({
        userDataDir: userData,
        packaged: true,
        run: async () => ({ stdout: '', stderr: '' }),
        nodeTools: async () => FAKE_TOOLS,
      });
      const view = await service.view();
      assert.equal(view.repoPath, '');
      assert.equal(view.repoValid, false);
      assert.match(view.repoProblem ?? '', /还没填仓库路径/);
    } finally {
      await cleanup(userData);
    }
  });
});
