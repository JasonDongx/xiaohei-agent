import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MemoryStore, formatMemoryFile, gitRemote, normalizeRemote, projectKey } from './memory.ts';

const NOW = new Date(2026, 11, 15, 20, 10, 0);

async function withStore(check: (store: MemoryStore, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'xiaohei-projects-'));
  try {
    await check(new MemoryStore(root), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** 造一个仓库目录，写 .git/config 的 origin。 */
async function makeRepo(parent: string, name: string, remote?: string): Promise<string> {
  const root = path.join(parent, name);
  await mkdir(root, { recursive: true });
  if (remote) {
    await mkdir(path.join(root, '.git'), { recursive: true });
    await writeFile(path.join(root, '.git', 'config'), `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${remote}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  }
  return root;
}

async function addEntry(store: MemoryStore, projectRoot: string, name: string, description: string, updated: string): Promise<void> {
  const key = projectKey(projectRoot);
  const dir = path.join(store.root, 'projects', key);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${name}.md`), formatMemoryFile({ type: 'project', description, content: `${name} 的正文`, updated }));
}

async function addDiary(store: MemoryStore, projectRoot: string, day: string, lines: string[]): Promise<void> {
  const dir = path.join(store.root, 'projects', projectKey(projectRoot), 'diary');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${day}.md`), `# ${day}\n\n${lines.map((line) => `- ${line}`).join('\n')}\n`);
}

describe('normalizeRemote', () => {
  it('ssh、https、带用户名和端口、.git 后缀都归成一个写法', () => {
    for (const url of [
      'git@gitlab.example.com:group/repo.git',
      'ssh://git@gitlab.example.com:2222/group/repo.git',
      'https://someone@gitlab.example.com/group/repo.git',
      'https://gitlab.example.com/group/repo',
      'git@gitlab.example.com:group/repo/',
    ]) {
      assert.equal(normalizeRemote(url), 'gitlab.example.com/group/repo', url);
    }
  });
});

describe('gitRemote', () => {
  it('读 .git/config 里的 origin；worktree 的 .git 文件也认；不是仓库就 null', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'xiaohei-repos-'));
    try {
      assert.equal(await gitRemote(await makeRepo(parent, 'plain', 'git@host:org/app.git')), 'host/org/app');
      assert.equal(await gitRemote(await makeRepo(parent, 'bare')), null);
      const worktree = path.join(parent, 'wt');
      await mkdir(worktree, { recursive: true });
      await mkdir(path.join(parent, 'main', '.git', 'worktrees', 'wt'), { recursive: true });
      await writeFile(path.join(parent, 'main', '.git', 'worktrees', 'wt', 'config'), '[remote "origin"]\n\turl = https://host/org/wt.git\n');
      await writeFile(path.join(worktree, '.git'), `gitdir: ${path.join(parent, 'main', '.git', 'worktrees', 'wt')}\n`);
      assert.equal(await gitRemote(worktree), 'host/org/wt');
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});

describe('mergeProjects', () => {
  it('同一个仓库换过路径：合并条目和日记，旧的挪进备份', () =>
    withStore(async (store, root) => {
      const parent = await mkdtemp(path.join(tmpdir(), 'xiaohei-move-'));
      try {
        // 同一份代码 clone 到两个地方：目录名一样、remote 一样，路径不同。
        const a = await makeRepo(path.join(parent, 'old'), 'ttl_vbk', 'git@host:org/ttl_vbk.git');
        const b = await makeRepo(path.join(parent, 'new'), 'ttl_vbk', 'https://host/org/ttl_vbk');
        await addEntry(store, a, 'old-rule', '旧位置记的规则', '2026-12-10');
        await addDiary(store, a, '2026-12-10', ['10:00 旧位置干的活']);
        await store.touchIdentity(a);
        await store.apply('s', b, [{ op: 'save', bucket: 'project', name: 'new-rule', type: 'project', description: '新位置记的规则', content: '正文' }], NOW);
        await addDiary(store, b, '2026-12-10', ['11:00 新位置干的活', '12:00 又一件']);

        const report = await store.mergeProjects(NOW);
        assert.equal(report.length, 1);
        assert.equal(report[0].name, 'ttl_vbk');
        assert.deepEqual(report[0].removed, [projectKey(a)]);
        // 最近还在用的新位置留下。
        assert.equal(report[0].kept, projectKey(b));
        const entries = await store.listAt('project', report[0].kept);
        assert.deepEqual(entries.map((entry) => entry.name).sort(), ['new-rule', 'old-rule']);
        const days = await store.diaryAt(report[0].kept, NOW);
        assert.deepEqual(days[0].lines.map((line) => line.slice(0, 5)), ['10:00', '11:00', '12:00']);
        // 旧目录挪进备份，没有直接删掉；再跑一次不会重复合并。
        assert.ok((await readdir(path.join(root, 'backups'))).some((name) => name.startsWith('merge-')));
        assert.deepEqual(await store.mergeProjects(NOW), []);
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    }));

  it('同名但 remote 不同：是两个仓库，不合并', () =>
    withStore(async (store, root) => {
      const parent = await mkdtemp(path.join(tmpdir(), 'xiaohei-fork-'));
      try {
        const a = await makeRepo(parent, 'my-agent', 'git@host:me/my-agent.git');
        const b = await makeRepo(path.join(parent, 'elsewhere'), 'my-agent', 'git@host:someone/my-agent.git');
        await addEntry(store, a, 'a-rule', '甲的规则', '2026-12-10');
        await addEntry(store, b, 'b-rule', '乙的规则', '2026-12-10');
        await store.touchIdentity(a);
        await store.touchIdentity(b);
        assert.deepEqual(await store.mergeProjects(NOW), []);
        assert.equal((await readdir(path.join(root, 'projects'))).length, 2);
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    }));
});
