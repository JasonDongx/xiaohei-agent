import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BoardTracker, ledgerDays } from './board.ts';
import type { CatalogStore } from './catalog.ts';
import { piSessionsDir } from './chat-sessions.ts';
import type { SessionView } from './protocol.ts';

const now = new Date().toISOString();
const session: SessionView = {
  id: 'session-1',
  workspaceId: null,
  title: '把对话框放宽一点',
  createdAt: now,
  updatedAt: now,
};

/** 看板快照只读目录和会话列表，测试里不需要真的建会话文件。 */
async function withSessions(sessions: SessionView[], check: (tracker: BoardTracker) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-board-'));
  try {
    const catalog = {
      listWorkspaces: async () => [],
      listSessions: async () => sessions,
    } as unknown as CatalogStore;
    await check(new BoardTracker(dataDir, catalog));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

function withTracker(check: (tracker: BoardTracker) => Promise<void>): Promise<void> {
  return withSessions([session], check);
}

async function phaseOf(tracker: BoardTracker): Promise<{ phase: string; action: string }> {
  const snapshot = await tracker.snapshot();
  const [item] = snapshot.sessions;
  assert.ok(item, '会话应该出现在快照里');
  return { phase: item.phase, action: item.action };
}

describe('BoardTracker 的等待确认状态', () => {
  it('等用户确认时上报 waiting，不冒充执行中', async () => {
    await withTracker(async (tracker) => {
      tracker.runStarted(session.id);
      assert.equal((await phaseOf(tracker)).phase, 'running');

      tracker.runWaiting(session.id, '修改 desktop/renderer/src/styles/base.css');
      const waiting = await phaseOf(tracker);
      assert.equal(waiting.phase, 'waiting');
      assert.equal(waiting.action, '等待确认：修改 desktop/renderer/src/styles/base.css');
    });
  });

  it('确认回来后回到执行中，之后的普通动作也保持执行中', async () => {
    await withTracker(async (tracker) => {
      tracker.runStarted(session.id);
      tracker.runWaiting(session.id, '执行命令');
      tracker.runResumed(session.id);
      assert.equal((await phaseOf(tracker)).phase, 'running');

      tracker.runWaiting(session.id, '执行命令');
      tracker.runAction(session.id, '正在整理回复');
      assert.equal((await phaseOf(tracker)).phase, 'running');
    });
  });

  it('归档的会话不上看板', async () => {
    await withSessions([{ ...session, archivedAt: new Date().toISOString() }], async (tracker) => {
      tracker.runStarted(session.id);
      const snapshot = await tracker.snapshot();
      assert.equal(snapshot.sessions.length, 0);
    });
  });

  it('结束后不再停在等待你', async () => {
    await withTracker(async (tracker) => {
      tracker.runStarted(session.id);
      tracker.runWaiting(session.id, '执行命令');
      tracker.runFinished(session.id, 'completed');
      assert.equal((await phaseOf(tracker)).phase, 'idle');
    });
  });
});

describe('看板按天用量', () => {
  const pad = (value: number) => String(value).padStart(2, '0');
  const keyOf = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const daysAgo = (count: number) => {
    const date = new Date();
    date.setDate(date.getDate() - count);
    return keyOf(date);
  };

  it('只给最近 90 天有记录的日子，从早到晚，提问和 token 各自缺省按 0', () => {
    const days = ledgerDays(
      {
        prompts: { day: { [daysAgo(0)]: 66, [daysAgo(89)]: 3, [daysAgo(90)]: 99, [daysAgo(1)]: 5 }, month: {} },
        tokens: { day: { [daysAgo(0)]: 70_000_000, [daysAgo(2)]: 12, [daysAgo(120)]: 1 }, month: {} },
      },
      Date.now(),
    );
    assert.deepEqual(days, [
      { day: daysAgo(89), prompts: 3, tokens: 0 },
      { day: daysAgo(2), prompts: 0, tokens: 12 },
      { day: daysAgo(1), prompts: 5, tokens: 0 },
      { day: daysAgo(0), prompts: 66, tokens: 70_000_000 },
    ]);
  });

  it('快照带上账本里的按天记录，和今日数字同一份', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-board-'));
    try {
      const today = daysAgo(0);
      await writeFile(
        path.join(dataDir, 'board-usage.json'),
        JSON.stringify({
          version: 1,
          prompts: { day: { [today]: 7, [daysAgo(100)]: 50 }, month: {} },
          tokens: { day: { [today]: 700 }, month: {} },
          seen: {},
          since: {},
        }),
      );
      const catalog = { listWorkspaces: async () => [], listSessions: async () => [] } as unknown as CatalogStore;
      const snapshot = await new BoardTracker(dataDir, catalog).snapshot();
      assert.equal(snapshot.todayPrompts, 7);
      assert.deepEqual(snapshot.days, [{ day: today, prompts: 7, tokens: 700 }]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe('看板按天按模型用量', () => {
  const pad = (value: number) => String(value).padStart(2, '0');
  const keyOf = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const catalog = { listWorkspaces: async () => [], listSessions: async () => [] } as unknown as CatalogStore;

  /** pi 会话文件的几行：文件头、一次提问、几次回复（usage 合计 = totalTokens）。 */
  const header = (at: Date) => JSON.stringify({ type: 'session', id: 'x', timestamp: at.toISOString() });
  const user = (at: Date) =>
    JSON.stringify({ type: 'message', message: { role: 'user', content: '问题', timestamp: at.getTime() } });
  const reply = (at: Date, totalTokens: number, models: { model?: string; responseModel?: string }) =>
    JSON.stringify({
      type: 'message',
      message: { role: 'assistant', content: '回答', timestamp: at.getTime(), usage: { totalTokens }, stopReason: 'stop', ...models },
    });

  async function withDataDir(check: (dataDir: string) => Promise<void>): Promise<void> {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-board-'));
    try {
      await mkdir(piSessionsDir(dataDir), { recursive: true });
      await check(dataDir);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }

  it('ledgerDays 带上当天按模型的拆分，token 从多到少；没有记录的日子不出现 models', () => {
    const today = keyOf(new Date());
    const days = ledgerDays(
      {
        prompts: { day: { [today]: 3 }, month: {} },
        tokens: { day: { [today]: 600, '2026-01-02': 5 }, month: {} },
        models: { [today]: { 'a-small': { tokens: 100, responses: 1 }, 'b-big': { tokens: 500, responses: 4 } } },
      },
      Date.now(),
    );
    assert.deepEqual(days, [
      {
        day: today,
        prompts: 3,
        tokens: 600,
        models: [
          { model: 'b-big', tokens: 500, responses: 4 },
          { model: 'a-small', tokens: 100, responses: 1 },
        ],
      },
    ]);
  });

  it('回复实际用的模型优先取 responseModel；0 token 的失败调用不计；没有模型名只计 token', async () => {
    await withDataDir(async (dataDir) => {
      const at = new Date();
      await writeFile(
        path.join(piSessionsDir(dataDir), 's1.jsonl'),
        [
          header(at),
          user(at),
          reply(at, 100, { model: 'claude-auto', responseModel: 'sonnet-5.5' }),
          reply(at, 50, { model: 'sonnet-5.5' }),
          reply(at, 0, { model: 'sonnet-5.5' }),
          reply(at, 7, {}),
        ].join('\n') + '\n',
      );
      const snapshot = await new BoardTracker(dataDir, catalog).snapshot();
      assert.deepEqual(snapshot.days, [
        { day: keyOf(at), prompts: 1, tokens: 157, models: [{ model: 'sonnet-5.5', tokens: 150, responses: 2 }] },
      ]);
    });
  });

  it('旧账本（没有 models）用现存会话文件补一次：token 和提问不重复计，之后的新记录接着累计', async () => {
    await withDataDir(async (dataDir) => {
      const at = new Date();
      const file = path.join(piSessionsDir(dataDir), 's1.jsonl');
      const before = [header(at), user(at), reply(at, 100, { responseModel: 'old-model' })].join('\n') + '\n';
      await writeFile(file, before);
      // 账本在加按模型统计之前写成：已经累计到文件末尾，没有 models 字段。
      const ledgerFile = path.join(dataDir, 'board-usage.json');
      const day = keyOf(at);
      const month = day.slice(0, 7);
      await writeFile(
        ledgerFile,
        JSON.stringify({
          version: 1,
          prompts: { day: { [day]: 1 }, month: { [month]: 1 } },
          tokens: { day: { [day]: 100 }, month: { [month]: 100 } },
          seen: { [file]: Buffer.byteLength(before) },
          since: { [file]: at.getTime() - 1000 },
        }),
      );
      const tracker = new BoardTracker(dataDir, catalog);
      const first = await tracker.snapshot();
      assert.deepEqual(first.days, [
        { day, prompts: 1, tokens: 100, models: [{ model: 'old-model', tokens: 100, responses: 1 }] },
      ]);
      assert.equal(first.todayTokens, 100);

      // 再来一次回复：只加新的一段，已补的不会再补一遍。
      await appendFile(file, reply(at, 40, { responseModel: 'new-model' }) + '\n');
      const second = await tracker.snapshot();
      assert.equal(second.todayTokens, 140);
      assert.deepEqual(second.days[0]?.models, [
        { model: 'old-model', tokens: 100, responses: 1 },
        { model: 'new-model', tokens: 40, responses: 1 },
      ]);

      // 补完写回了账本：重启后（新的 tracker）不会再补，数字不变。
      const saved = JSON.parse(await readFile(ledgerFile, 'utf8')) as { models?: unknown };
      assert.ok(saved.models, '补完应写回账本');
      const restarted = await new BoardTracker(dataDir, catalog).snapshot();
      assert.deepEqual(restarted.days, second.days);
    });
  });

  it('比文件头创建时间早的导入消息不进模型统计，和 token 同一口径', async () => {
    await withDataDir(async (dataDir) => {
      const created = new Date();
      const imported = new Date(created.getTime() - 3_600_000);
      await writeFile(
        path.join(piSessionsDir(dataDir), 's1.jsonl'),
        [header(created), reply(imported, 900, { responseModel: 'imported' }), reply(created, 10, { responseModel: 'fresh' })].join('\n') + '\n',
      );
      const snapshot = await new BoardTracker(dataDir, catalog).snapshot();
      assert.equal(snapshot.todayTokens, 10);
      assert.deepEqual(snapshot.days[0]?.models, [{ model: 'fresh', tokens: 10, responses: 1 }]);
    });
  });
});
