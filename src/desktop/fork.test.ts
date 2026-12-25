import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Message } from '@earendil-works/pi-ai';
import { SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { CatalogStore } from './catalog.ts';
import {
  chatSessionFile,
  forkChatSession,
  forkEntryId,
  ForkSessionError,
  openChatSession,
  piSessionsDir,
} from './chat-sessions.ts';
import type { SessionView } from './protocol.ts';

function user(text: string, timestamp: number): Message {
  return { role: 'user', content: text, timestamp };
}

/** 树的测试只关心 id、类型和消息角色，其余字段用占位。 */
function entry(id: string, role?: 'user' | 'assistant'): SessionEntry {
  return {
    type: role ? 'message' : 'custom',
    id,
    parentId: null,
    timestamp: '2026-01-01T00:00:00.000Z',
    ...(role ? { message: { role } } : {}),
  } as unknown as SessionEntry;
}

async function withDir(check: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), 'xiaohei-fork-')));
  try {
    await check(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe('forkEntryId', () => {
  const branch = [
    entry('c1'),
    entry('u1', 'user'),
    entry('a1', 'assistant'),
    entry('t1'),
    entry('u2', 'user'),
    entry('a2', 'assistant'),
  ];

  it('不给 entryId 时整份复制，分叉点是当前叶子', () => {
    assert.equal(forkEntryId(branch, 'a2', undefined, false), 'a2');
  });

  it('before 取这条提问之前的一条：上一轮的末尾', () => {
    assert.equal(forkEntryId(branch, 'a2', 'u2', true), 't1');
  });

  it('after 往后对齐到这一轮结束，不切在工具调用和结果之间', () => {
    assert.equal(forkEntryId(branch, 'a2', 'a1', false), 't1');
  });

  it('第一条提问之前没有内容，不分叉', () => {
    assert.throws(() => forkEntryId(branch, 'a2', 'u1', true), ForkSessionError);
  });

  it('不在当前分支上的条目、空会话都报可读的错', () => {
    assert.throws(() => forkEntryId(branch, 'a2', 'gone', false), /不在当前对话里/);
    assert.throws(() => forkEntryId([], null, undefined, false), /还没有对话/);
  });
});

describe('forkChatSession', () => {
  it('只复制到指定条目为止，文件头换成新的会话 id，并记下源文件', () =>
    withDir(async (dataDir) => {
      const source = await openChatSession(dataDir, 'session-source', dataDir);
      const first = source.appendMessage(user('第一问', 1));
      source.appendMessage(user('第二问', 2));

      await forkChatSession(dataDir, 'session-source', 'session-target', first);

      const fork = SessionManager.open(chatSessionFile(dataDir, 'session-target'), piSessionsDir(dataDir));
      const branch = fork.getBranch();
      assert.deepEqual(branch.map((item) => item.id), [first]);
      assert.equal(fork.getSessionId(), 'session-target');
      assert.equal(fork.getHeader()?.parentSession, chatSessionFile(dataDir, 'session-source'));
      // 原会话一个字节不动。
      const original = SessionManager.open(chatSessionFile(dataDir, 'session-source'), piSessionsDir(dataDir));
      assert.equal(original.getBranch().length, 2);
    }));

  it('分叉出来的是独立文件：新会话接着写不影响原会话', () =>
    withDir(async (dataDir) => {
      const source = await openChatSession(dataDir, 'session-source', dataDir);
      const first = source.appendMessage(user('第一问', 1));
      await forkChatSession(dataDir, 'session-source', 'session-target', first);

      const fork = await openChatSession(dataDir, 'session-target', dataDir);
      fork.appendMessage(user('换个方向问', 2));

      const original = SessionManager.open(chatSessionFile(dataDir, 'session-source'), piSessionsDir(dataDir));
      assert.equal(original.getBranch().length, 1);
      assert.equal(fork.getBranch().length, 2);
    }));

  it('会话还没落盘、条目找不到时，不留下半成品文件', () =>
    withDir(async (dataDir) => {
      await assert.rejects(
        () => forkChatSession(dataDir, 'session-empty', 'session-target', 'nope'),
        ForkSessionError,
      );
      await assert.rejects(() => readFile(chatSessionFile(dataDir, 'session-target'), 'utf8'), /ENOENT/);
    }));
});

async function withCatalog(check: (catalog: CatalogStore, workspaceId: string) => Promise<void>): Promise<void> {
  await withDir(async (dataDir) => {
    const catalog = new CatalogStore(dataDir);
    const workspace = await catalog.addWorkspace(dataDir);
    await check(catalog, workspace.id);
  });
}

describe('forkSession', () => {
  const source: SessionView = {
    id: 'session-source',
    workspaceId: 'ws-1',
    title: '改造埋点',
    titleSource: 'manual',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    modelId: 'api/claude-deepseek-v4.1-flash',
    archivedAt: '2026-01-02T00:00:00.000Z',
    pinnedAt: '2026-01-02T00:00:00.000Z',
    interruptedAt: '2026-01-02T00:00:00.000Z',
    finishedAt: '2026-01-02T00:00:00.000Z',
    finishedKind: 'done',
    schedule: { taskId: 'task-1', taskName: '每天巡检', plannedAt: '2026-01-02T00:00:00.000Z' },
  };

  it('继承模型、仓库，标题按 (1) (2) (3) 往前编号，不带归档、置顶、中断和定时身份', () =>
    withCatalog(async (catalog, workspaceId) => {
      const forked = await catalog.forkSession('session-target', { ...source, workspaceId }, {
        sessionId: source.id,
        entryId: 'u2',
        title: source.title,
        at: '2026-01-03T00:00:00.000Z',
      });
      assert.equal(forked.title, '(1) 改造埋点');
      assert.equal(forked.titleSource, 'manual');
      assert.equal(forked.workspaceId, workspaceId);
      assert.equal(forked.modelId, source.modelId);
      // 说明里还是源会话的原标题，不跟着编号走。
      assert.deepEqual(forked.forkedFrom, {
        sessionId: 'session-source',
        entryId: 'u2',
        title: '改造埋点',
        at: '2026-01-03T00:00:00.000Z',
      });
      assert.equal(forked.archivedAt, undefined);
      assert.equal(forked.pinnedAt, undefined);
      assert.equal(forked.interruptedAt, undefined);
      assert.equal(forked.finishedAt, undefined);
      assert.equal(forked.schedule, undefined);
      // 侧栏按 updatedAt 排序，新的排在前面。
      assert.ok(forked.updatedAt > source.updatedAt);

      // 同一份对话接着分叉，编号往后接。
      const second = await catalog.forkSession('session-target-2', { ...source, workspaceId }, {
        sessionId: source.id,
        entryId: 'u2',
        title: source.title,
        at: '2026-01-03T00:00:00.000Z',
      });
      assert.equal(second.title, '(2) 改造埋点');
    }));

  it('从带编号的分叉再分叉，还落在同一个名字下，不叠成 (1) x (2)', () =>
    withCatalog(async (catalog, workspaceId) => {
      const first = await catalog.forkSession('session-target', { ...source, workspaceId }, {
        sessionId: source.id,
        entryId: 'u2',
        title: source.title,
        at: '2026-01-03T00:00:00.000Z',
      });
      const again = await catalog.forkSession('session-target-2', first, {
        sessionId: first.id,
        entryId: 'u2',
        title: first.title,
        at: '2026-01-03T00:00:00.000Z',
      });
      assert.equal(again.title, '(2) 改造埋点');
    }));

  it('老数据里结尾编号的 x (1) 也认，新分叉接着往前提编号', () =>
    withCatalog(async (catalog, workspaceId) => {
      const legacy = await catalog.createSession(workspaceId);
      await catalog.renameSession(legacy.id, '改造埋点 (1)');
      const forked = await catalog.forkSession('session-target', { ...source, workspaceId }, {
        sessionId: source.id,
        entryId: 'u2',
        title: source.title,
        at: '2026-01-03T00:00:00.000Z',
      });
      assert.equal(forked.title, '(2) 改造埋点');
    }));

  it('源会话还没起名，就保持默认标题，留给模型照常起名', () =>
    withCatalog(async (catalog) => {
      const forked = await catalog.forkSession(
        'session-target',
        { ...source, title: '新会话', titleSource: 'auto' },
        {
          sessionId: source.id,
          entryId: 'u2',
          title: '新会话',
          at: '2026-01-03T00:00:00.000Z',
        },
      );
      assert.equal(forked.title, '新会话');
      assert.equal(forked.titleSource, 'auto');
      const titled = await catalog.setGeneratedTitle('session-target', '帮我查点东西');
      assert.equal(titled?.title, '帮我查点东西');
    }));

  it('源会话绑的仓库已经不在了，就落成自由对话', () =>
    withCatalog(async (catalog) => {
      const forked = await catalog.forkSession('session-target', source, {
        sessionId: source.id,
        entryId: 'u2',
        title: source.title,
        at: '2026-01-03T00:00:00.000Z',
      });
      assert.equal(forked.workspaceId, null);
    }));
});
