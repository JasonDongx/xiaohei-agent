import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { CatalogStore } from './catalog.ts';

const execFileAsync = promisify(execFile);

async function withCatalog(check: (catalog: CatalogStore) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-catalog-'));
  try {
    await check(new CatalogStore(dataDir));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe('addWorkspace', () => {
  async function withDir(check: (dir: string) => Promise<void>): Promise<void> {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'xiaohei-workspace-')));
    try {
      await check(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('不是 Git 仓库的目录也能绑定，路径就是所选目录', () =>
    withDir((dir) =>
      withCatalog(async (catalog) => {
        const workspace = await catalog.addWorkspace(dir);
        assert.equal(workspace.path, dir);
        assert.equal(workspace.name, path.basename(dir));
      }),
    ));

  it('选 Git 仓库的子目录，归到仓库根，重复绑定只留一条', () =>
    withDir((dir) =>
      withCatalog(async (catalog) => {
        await execFileAsync('git', ['init', '-q', dir]);
        const sub = path.join(dir, 'packages', 'app');
        await mkdir(sub, { recursive: true });
        const first = await catalog.addWorkspace(sub);
        const second = await catalog.addWorkspace(dir);
        assert.equal(first.path, dir);
        assert.equal(second.id, first.id);
        assert.equal((await catalog.listWorkspaces()).length, 1);
      }),
    ));

  it('路径不是目录或为空时仍然报错', () =>
    withDir((dir) =>
      withCatalog(async (catalog) => {
        const file = path.join(dir, 'a.txt');
        await writeFile(file, 'x');
        await assert.rejects(catalog.addWorkspace(file), /不是目录/);
        await assert.rejects(catalog.addWorkspace(path.join(dir, 'missing')), /无法读取目录/);
        await assert.rejects(catalog.addWorkspace('  '), /请选择仓库目录/);
      }),
    ));
});

describe('renameSession', () => {
  it('改标题，不动更新时间', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      const renamed = await catalog.renameSession(created.id, '侧栏改版');
      assert.equal(renamed?.title, '侧栏改版');
      assert.equal(renamed?.updatedAt, created.updatedAt);
      assert.equal((await catalog.getSession(created.id))?.title, '侧栏改版');
    }));

  it('改过名的会话，之后的第一句话不再覆盖标题', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.renameSession(created.id, '侧栏改版');
      await catalog.touchSession(created.id, '把对话框的滚动条改好看一点');
      assert.equal((await catalog.getSession(created.id))?.title, '侧栏改版');
    }));

  it('模型起的标题落到 catalog，覆盖首句截断', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.touchSession(created.id, '把对话框的滚动条改好看一点');
      const titled = await catalog.setGeneratedTitle(created.id, '侧栏滚动条美化');
      assert.equal(titled?.title, '侧栏滚动条美化');
      assert.equal(titled?.titleSource, 'generated');
      assert.equal((await catalog.getSession(created.id))?.title, '侧栏滚动条美化');
    }));

  it('用户改过名后不再写模型起的标题', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.renameSession(created.id, '侧栏改版');
      assert.equal(await catalog.setGeneratedTitle(created.id, '侧栏滚动条美化'), undefined);
      assert.equal((await catalog.getSession(created.id))?.title, '侧栏改版');
    }));

  it('已经有模型标题时，后面的提问和重复起名都不换掉它', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.setGeneratedTitle(created.id, '侧栏滚动条美化');
      await catalog.touchSession(created.id, '顺便把时间也改一下');
      assert.equal(await catalog.setGeneratedTitle(created.id, '另一个名字'), undefined);
      assert.equal((await catalog.getSession(created.id))?.title, '侧栏滚动条美化');
    }));

  it('会话不存在时返回 undefined', () =>
    withCatalog(async (catalog) => {
      assert.equal(await catalog.renameSession('session-missing', '随便'), undefined);
    }));
});

describe('会话的归档', () => {
  it('归档后带上时间戳，恢复后删掉，更新时间和排序都不变', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      const archived = await catalog.setSessionArchived(created.id, true);
      assert.ok(archived?.archivedAt);
      // 归档不算会话里有了新动静，侧栏排序不变。
      assert.equal(archived?.updatedAt, created.updatedAt);

      const restored = await catalog.setSessionArchived(created.id, false);
      assert.equal(restored?.archivedAt, undefined);
      assert.equal(restored?.updatedAt, created.updatedAt);
    }));

  it('归档不动标题和模型', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null, 'magpie/claude-deepseek-v4.1-flash');
      await catalog.renameSession(created.id, '留着以后看');
      await catalog.setSessionArchived(created.id, true);
      const session = await catalog.getSession(created.id);
      assert.equal(session?.title, '留着以后看');
      assert.equal(session?.modelId, 'magpie/claude-deepseek-v4.1-flash');
      assert.ok(session?.archivedAt);
    }));

  it('会话不存在时返回 undefined', () =>
    withCatalog(async (catalog) => {
      assert.equal(await catalog.setSessionArchived('session-missing', true), undefined);
    }));
});

describe('会话的置顶', () => {
  it('置顶后带上时间戳，取消后删掉，更新时间和标题都不变', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      const pinned = await catalog.setSessionPinned(created.id, true);
      assert.ok(pinned?.pinnedAt);
      // 置顶只摆位置，不算会话里有了新动静。
      assert.equal(pinned?.updatedAt, created.updatedAt);
      assert.equal(pinned?.title, created.title);

      const unpinned = await catalog.setSessionPinned(created.id, false);
      assert.equal(unpinned?.pinnedAt, undefined);
      assert.equal(unpinned?.updatedAt, created.updatedAt);
    }));

  it('重新读 catalog 也还记得置顶', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.setSessionPinned(created.id, true);
      // 随便再改一次别的字段，置顶不能被写丢。
      await catalog.renameSession(created.id, '常年置顶');
      assert.ok((await catalog.getSession(created.id))?.pinnedAt);
    }));

  it('会话不存在时返回 undefined', () =>
    withCatalog(async (catalog) => {
      assert.equal(await catalog.setSessionPinned('session-missing', true), undefined);
    }));
});

describe('会话的模型', () => {
  it('建会话时带上模型，之后只改这一个会话', () =>
    withCatalog(async (catalog) => {
      const first = await catalog.createSession(null, 'magpie/claude-kr-claude-opus-5.5');
      const second = await catalog.createSession(null, 'magpie/claude-haiku-5-5');
      assert.equal(first.modelId, 'magpie/claude-kr-claude-opus-5.5');
      assert.equal(second.modelId, 'magpie/claude-haiku-5-5');

      const updated = await catalog.setSessionModel(first.id, 'magpie/claude-deepseek-v4.1-flash');
      assert.equal(updated?.modelId, 'magpie/claude-deepseek-v4.1-flash');
      // 改模型不算会话里有了新动静，侧栏排序不变。
      assert.equal(updated?.updatedAt, first.updatedAt);
      // 另一个会话不受影响。
      assert.equal((await catalog.getSession(second.id))?.modelId, 'magpie/claude-haiku-5-5');
    }));

  it('会话不存在时返回 undefined', () =>
    withCatalog(async (catalog) => {
      assert.equal(await catalog.setSessionModel('session-missing', 'magpie/claude-deepseek-v4.1-flash'), undefined);
    }));

  it('没记过模型的老会话不受影响', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      assert.equal(created.modelId, undefined);
      const renamed = await catalog.renameSession(created.id, '老会话');
      assert.equal(renamed?.modelId, undefined);
    }));

  it('catalog.json 里写坏的模型当作没记，不让列表读不出来', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-catalog-'));
    const now = new Date().toISOString();
    try {
      await writeFile(
        path.join(dataDir, 'catalog.json'),
        JSON.stringify({
          version: 1,
          workspaces: [],
          sessions: [
            { id: 'session-a', workspaceId: null, title: '坏的', createdAt: now, updatedAt: now, modelId: '不是模型' },
            { id: 'session-b', workspaceId: null, title: '好的', createdAt: now, updatedAt: now, modelId: 'claude-opus-5.5' },
          ],
        }),
        'utf8',
      );
      const sessions = await new CatalogStore(dataDir).listSessions();
      assert.equal(sessions.find((item) => item.id === 'session-a')?.modelId, undefined);
      // 不带来源的旧写法补成默认来源 magpie/。
      assert.equal(sessions.find((item) => item.id === 'session-b')?.modelId, 'magpie/claude-opus-5.5');
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe('运行标记和中断提示', () => {
  it('正常收尾的会话，重启后不留中断提示', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.markSessionRunning(created.id);
      await catalog.clearSessionRunning(created.id);
      assert.deepEqual(await catalog.settleInterrupted(), []);
      assert.equal((await catalog.getSession(created.id))?.interruptedAt, undefined);
    }));

  it('残留的运行标记在启动时变成中断提示，时间是那一轮开始的时刻', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.markSessionRunning(created.id);
      const settled = await catalog.settleInterrupted();
      assert.deepEqual(settled.map((session) => session.id), [created.id]);
      const session = await catalog.getSession(created.id);
      assert.ok(session?.interruptedAt);
      // 清过一次就不会再冒出来。
      assert.deepEqual(await catalog.settleInterrupted(), []);
    }));

  it('点开会话后清掉中断提示', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.markSessionRunning(created.id);
      await catalog.settleInterrupted();
      const cleared = await catalog.clearSessionInterrupted(created.id);
      assert.equal(cleared?.interruptedAt, undefined);
      assert.equal((await catalog.getSession(created.id))?.interruptedAt, undefined);
      assert.equal(await catalog.clearSessionInterrupted('session-不存在'), undefined);
    }));

  it('界面先断开时当场标成中断，上一轮的「做完没看」被盖过去', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.markSessionRunning(created.id);
      await catalog.markSessionFinished(created.id, 'done');
      const marked = await catalog.markSessionInterrupted(created.id, '2026-12-07T06:00:00.000Z');
      assert.equal(marked?.interruptedAt, '2026-12-07T06:00:00.000Z');
      assert.equal(marked?.finishedAt, undefined);
      assert.equal(marked?.finishedKind, undefined);
      assert.equal(
        (await catalog.listSessions()).find((item) => item.id === created.id)?.interruptedAt,
        '2026-12-07T06:00:00.000Z',
      );
      assert.equal(await catalog.markSessionInterrupted('session-不存在'), undefined);
    }));

  it('被自动停下的中断记下原因，忽略和再跑起来都会清掉', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.markSessionRunning(created.id);
      const marked = await catalog.markSessionInterrupted(created.id, '2026-12-10T06:00:00.000Z', '原地打转，先停下');
      assert.equal(marked?.interruptedReason, '原地打转，先停下');
      assert.equal((await catalog.getSession(created.id))?.interruptedReason, '原地打转，先停下');

      const cleared = await catalog.clearSessionInterrupted(created.id);
      assert.equal(cleared?.interruptedAt, undefined);
      assert.equal(cleared?.interruptedReason, undefined);

      await catalog.markSessionInterrupted(created.id, undefined, '原地打转，先停下');
      await catalog.markSessionRunning(created.id);
      assert.equal((await catalog.getSession(created.id))?.interruptedReason, undefined);
    }));

  it('后一次中断不带原因，不留前一次的原因', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.markSessionInterrupted(created.id, undefined, '原地打转，先停下');
      const again = await catalog.markSessionInterrupted(created.id);
      assert.equal(again?.interruptedReason, undefined);
    }));

  it('被中断的会话又跑起来，上一轮的提示不再出现', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.markSessionRunning(created.id);
      await catalog.settleInterrupted();
      await catalog.markSessionRunning(created.id);
      assert.equal((await catalog.listSessions()).find((item) => item.id === created.id)?.interruptedAt, undefined);
    }));

  it('catalog.json 里写坏的运行标记当作没有，不影响列表读出来', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-catalog-'));
    const now = new Date().toISOString();
    try {
      await writeFile(
        path.join(dataDir, 'catalog.json'),
        JSON.stringify({
          version: 1,
          workspaces: [],
          sessions: [{ id: 'session-a', workspaceId: null, title: '正常的', createdAt: now, updatedAt: now }],
          running: { 'session-a': 42, 'session-b': now },
        }),
        'utf8',
      );
      const catalog = new CatalogStore(dataDir);
      // 只认字符串；指向不存在的会话那条直接丢掉。
      const settled = await catalog.settleInterrupted();
      assert.deepEqual(settled.map((session) => session.id), []);
      assert.equal((await catalog.getSession('session-a'))?.interruptedAt, undefined);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe('做完没看', () => {
  it('跑完记在会话上，重启 Host 后还认得出', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-catalog-'));
    try {
      const created = await new CatalogStore(dataDir).createSession(null);
      await new CatalogStore(dataDir).markSessionFinished(created.id, 'failed');
      // 换个实例读，等于应用被意外关掉后重新打开：标识还在。
      const session = (await new CatalogStore(dataDir).listSessions()).find((item) => item.id === created.id);
      assert.ok(session?.finishedAt);
      assert.equal(session?.finishedKind, 'failed');
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('点开会话后清掉', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.markSessionFinished(created.id, 'done');
      const cleared = await catalog.clearSessionFinished(created.id);
      assert.equal(cleared?.finishedAt, undefined);
      assert.equal(cleared?.finishedKind, undefined);
      assert.equal((await catalog.getSession(created.id))?.finishedAt, undefined);
      assert.equal(await catalog.clearSessionFinished('session-不存在'), undefined);
    }));

  it('又开了一轮，上一轮的完成提示过期', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.markSessionFinished(created.id, 'done');
      await catalog.markSessionRunning(created.id);
      const session = (await catalog.listSessions()).find((item) => item.id === created.id);
      assert.equal(session?.finishedAt, undefined);
      assert.equal(session?.finishedKind, undefined);
    }));

  it('前面那轮做完没看，后面这轮又被中断：显示中断，不留完成提示', () =>
    withCatalog(async (catalog) => {
      const created = await catalog.createSession(null);
      await catalog.markSessionFinished(created.id, 'done');
      await catalog.markSessionRunning(created.id);
      await catalog.settleInterrupted();
      const session = (await catalog.listSessions()).find((item) => item.id === created.id);
      assert.ok(session?.interruptedAt);
      assert.equal(session?.finishedAt, undefined);
    }));
});
