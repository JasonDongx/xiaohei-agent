import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { chatSessionFile } from './chat-sessions.ts';
import {
  CommanderUsageTracker,
  addCliUsage,
  combineUsage,
  emptyTodayUsage,
  emptyUsage,
  finalizeTaskUsage,
  localDateKey,
  sessionLineUsage,
  startOfLocalDay,
  startOfNextLocalDay,
} from './commander-usage.ts';
import type { CommanderAgentId, CommanderTaskUsageView, CommanderTaskView } from './protocol.ts';

const AGENTS: CommanderAgentId[] = ['xiaohei', 'claude', 'codex'];

async function withDir(check: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-commander-usage-'));
  try {
    await check(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function task(id: string, patch: Partial<CommanderTaskView> = {}): CommanderTaskView {
  return {
    id,
    title: `任务 ${id}`,
    goal: '做点事',
    agent: 'xiaohei',
    workspaceId: null,
    status: 'done',
    permission: 'auto',
    worktree: false,
    createdAt: '2026-12-30T02:00:00.000Z',
    updatedAt: '2026-12-30T02:01:00.000Z',
    events: [],
    ...patch,
  };
}

function sessionLine(
  stampMs: number,
  usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number },
  provider = 'ada',
  model = 'claude-deepseek-v4.1-flash',
): string {
  return JSON.stringify({
    type: 'message',
    id: 'e1',
    timestamp: new Date(stampMs).toISOString(),
    message: {
      role: 'assistant',
      provider,
      model,
      timestamp: stampMs,
      usage: {
        input: usage.input ?? 0,
        output: usage.output ?? 0,
        cacheRead: usage.cacheRead ?? 0,
        cacheWrite: usage.cacheWrite ?? 0,
      },
    },
  });
}

function cliUsage(patch: Partial<CommanderTaskUsageView> = {}): CommanderTaskUsageView {
  return {
    input: 1000,
    output: 200,
    cacheRead: 3000,
    cacheWrite: 0,
    tokens: 4200,
    costUsd: 0.05,
    at: '2026-12-30T04:00:00.000Z',
    ...patch,
  };
}

const local = (year: number, month: number, day: number, hour = 12) => new Date(year, month - 1, day, hour, 0, 0);

describe('指挥官今日用量 · 纯函数', () => {
  it('本地日期和当天边界按本地 0:00 算', () => {
    const day = local(2026, 12, 30, 12);
    assert.equal(localDateKey(day), '2026-12-30');
    assert.equal(startOfLocalDay(day).getHours(), 0);
    assert.equal(startOfLocalDay(day).getDate(), 30);
    assert.equal(startOfNextLocalDay(day).getDate(), 31);
  });

  it('会话记录里只认 assistant 的 usage，按消息时间过滤今天', () => {
    const day = local(2026, 12, 30);
    const start = startOfLocalDay(day).getTime();
    const today = sessionLine(start + 60_000, { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 100 });
    const usage = sessionLineUsage(today, start);
    assert.ok(usage);
    assert.equal(usage.tokens, 6300);
    assert.equal(usage.responses, 1);
    assert.equal(usage.available, true);
    assert.equal(usage.costUsd, undefined, '公开仓没有目录价，不估算费用');
    assert.equal(sessionLineUsage(sessionLine(start - 1, { input: 5, output: 5 }), start), undefined, '昨天的不算');
    assert.equal(
      sessionLineUsage(JSON.stringify({ type: 'message', message: { role: 'user', timestamp: start + 1 } }), start),
      undefined,
    );
    assert.equal(
      sessionLineUsage(sessionLine(start + 1, { input: 0, output: 0 }), start),
      undefined,
      '没有用量的回复不算',
    );
    // 模型没有目录单价：token 照记，费用缺省
    const unknown = sessionLineUsage(
      sessionLine(start + 2, { input: 10, output: 5 }, 'ada', 'claude-fake'),
      start,
    );
    assert.ok(unknown);
    assert.equal(unknown.tokens, 15);
    assert.equal(unknown.costUsd, undefined);
  });

  it('两份用量相加：费用有一边缺单价就整体缺省，空用量不会把已有费用弄丢', () => {
    const paid = { ...emptyUsage(), input: 10, output: 5, tokens: 15, costUsd: 0.25, responses: 1 };
    const unknown = { ...emptyUsage(), input: 20, output: 2, tokens: 22, costUsd: undefined, responses: 1 };
    assert.equal(combineUsage(paid, emptyUsage()).costUsd, 0.25);
    assert.equal(combineUsage(paid, unknown).costUsd, undefined);
    assert.equal(combineUsage(paid, unknown).tokens, 37);
    assert.equal(combineUsage(paid, unknown).responses, 2);
  });

  it('CLI 用量合并与收口：自报费用照用，没给费用就缺省，没用量标不可用', () => {
    const merged = addCliUsage(
      { input: 10, output: 5, cacheRead: 100, cacheWrite: 0 },
      { input: 20, output: 8, cacheRead: 200, cacheWrite: 0, model: 'deepseek-v4.1-flash[1M]' },
    );
    assert.deepEqual(merged, {
      input: 30,
      output: 13,
      cacheRead: 300,
      cacheWrite: 0,
      model: 'deepseek-v4.1-flash[1M]',
    });
    const cost = finalizeTaskUsage(merged, '2026-12-30T04:00:00.000Z');
    assert.equal(cost.unavailable, undefined);
    assert.equal(cost.tokens, 343);
    assert.equal(cost.costUsd, undefined, '没自报费用、也没有目录价可估：费用缺省');
    // 自报费用照用
    const reported = finalizeTaskUsage({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0.12 }, '2026-12-30T04:00:00.000Z');
    assert.equal(reported.costUsd, 0.12);
    // 没有用量 / 全 0：记 unavailable
    assert.deepEqual(finalizeTaskUsage(undefined, '2026-12-30T04:00:00.000Z'), {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      tokens: 0,
      at: '2026-12-30T04:00:00.000Z',
      unavailable: true,
    });
    assert.equal(
      finalizeTaskUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, '2026-12-30T04:00:00.000Z').unavailable,
      true,
    );
  });
});

describe('指挥官今日用量 · 收集器', () => {
  it('汇总指挥官会话、小黑任务会话和外部 CLI 任务，按今日过滤并算合计', () =>
    withDir(async (dataDir) => {
      const day = local(2026, 12, 30, 12);
      const start = startOfLocalDay(day).getTime();
      const yesterday = start - 60 * 60 * 1000;
      const noon = start + 4 * 60 * 60 * 1000;

      const commanderFile = chatSessionFile(dataDir, 'commander');
      await mkdir(path.dirname(commanderFile), { recursive: true });
      await writeFile(
        commanderFile,
        [
          // 昨天的一条不算
          sessionLine(yesterday, { input: 9999, output: 9999 }),
          '{"type":"session","version":3,"id":"x","timestamp":"2026-12-29T00:00:00.000Z"}',
          sessionLine(noon, { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 100 }),
          sessionLine(noon + 1000, { input: 500, output: 100, cacheRead: 1000, cacheWrite: 0 }),
        ].join('\n') + '\n',
        'utf8',
      );

      // 小黑：两个任务复用同一个会话（续聊）+ 一个独立会话；今天的都要扫，同一个会话只算一次
      const shared = chatSessionFile(dataDir, 's-shared');
      const other = chatSessionFile(dataDir, 's-other');
      await writeFile(shared, [sessionLine(noon, { input: 200, output: 50, cacheRead: 100, cacheWrite: 0 })].join('\n') + '\n', 'utf8');
      await writeFile(
        other,
        [
          sessionLine(yesterday, { input: 777, output: 777 }),
          sessionLine(noon + 2000, { input: 300, output: 60, cacheRead: 900, cacheWrite: 0 }),
        ].join('\n') + '\n',
        'utf8',
      );

      const tasks: CommanderTaskView[] = [
        task('task-a', { agent: 'xiaohei', sessionId: 's-shared', createdAt: new Date(noon).toISOString(), endedAt: new Date(noon + 60_000).toISOString() }),
        task('task-b', { agent: 'xiaohei', sessionId: 's-shared', parentTaskId: 'task-a', createdAt: new Date(noon + 70_000).toISOString(), endedAt: new Date(noon + 120_000).toISOString() }),
        task('task-c', { agent: 'xiaohei', sessionId: 's-other', createdAt: new Date(noon).toISOString(), endedAt: new Date(noon + 180_000).toISOString() }),
        // claude 今天两单：一单有费用一单只有 token（费用缺省）
        task('task-d', { agent: 'claude', createdAt: new Date(noon).toISOString(), usage: cliUsage() }),
        task('task-e', {
          agent: 'claude',
          createdAt: new Date(noon + 60_000).toISOString(),
          usage: cliUsage({ input: 100, output: 10, cacheRead: 0, tokens: 110, costUsd: undefined }),
        }),
        // codex 今天一单没解析到用量 → 不可用
        task('task-f', {
          agent: 'codex',
          createdAt: new Date(noon).toISOString(),
          usage: cliUsage({ input: 0, output: 0, cacheRead: 0, tokens: 0, costUsd: undefined, unavailable: true }),
        }),
        // 昨天的一单，不算进今天
        task('task-g', {
          agent: 'codex',
          createdAt: new Date(yesterday).toISOString(),
          usage: cliUsage({ at: new Date(yesterday).toISOString().replace(/\.\d+Z$/, '.000Z') }),
        }),
      ];

      const tracker = new CommanderUsageTracker(dataDir);
      const usage = await tracker.collect({ tasks, commanderSessionIds: ['commander'], agents: AGENTS, now: day });

      assert.equal(usage.date, '2026-12-30');
      // 指挥官：6300 + 1600 = 7900，两次响应，不估算费用
      assert.equal(usage.commander.tokens, 7900);
      assert.equal(usage.commander.responses, 2);
      assert.equal(usage.commander.costUsd, undefined);
      // 小黑：共享会话只算一次（200+50+100=350），独立会话 300+60+900=1260
      assert.equal(usage.agents.xiaohei.tokens, 350 + 1260);
      assert.equal(usage.agents.xiaohei.responses, 2);
      // claude：两单合计 4200 + 110 = 4310；一单缺费用，所以费用缺省
      assert.equal(usage.agents.claude.tokens, 4310);
      assert.equal(usage.agents.claude.responses, 2);
      assert.equal(usage.agents.claude.costUsd, undefined);
      assert.equal(usage.agents.claude.available, true);
      // codex：今天只有没解析到用量的单 → 0、不可用、费用缺省
      assert.equal(usage.agents.codex.tokens, 0);
      assert.equal(usage.agents.codex.available, false);
      assert.match(usage.agents.codex.note ?? '', /1 个 CLI 任务没解析到用量/);
      assert.equal(usage.agents.codex.costUsd, undefined);
      // 合计 = 指挥官 + 三个 Agent；有不可用分项时标出来
      assert.equal(usage.total.tokens, 7900 + 1610 + 4310);
      assert.equal(usage.total.responses, 6);
      assert.equal(usage.total.available, false);
      assert.match(usage.total.note ?? '', /Codex/);
    }));

  it('会话文件增量扫：只读新追加的完整行，跨天归零', () =>
    withDir(async (dataDir) => {
      const day = local(2026, 12, 30, 12);
      const nextDay = local(2026, 12, 31, 9);
      const start = startOfLocalDay(day).getTime();
      const nextStart = startOfLocalDay(nextDay).getTime();
      const file = chatSessionFile(dataDir, 'commander');
      await mkdir(path.dirname(file), { recursive: true });
      const lineA = sessionLine(start + 60_000, { input: 100, output: 10 });
      const lineB = sessionLine(start + 120_000, { input: 200, output: 20 });
      await writeFile(file, lineA + '\n', 'utf8');

      const tracker = new CommanderUsageTracker(dataDir);
      const first = await tracker.collect({ tasks: [], commanderSessionIds: ['commander'], agents: AGENTS, now: day });
      assert.equal(first.commander.tokens, 110);

      // 追加半行（还没写完）：先不算
      const partial = lineB.slice(0, 40);
      await appendFile(file, partial, 'utf8');
      const afterPartial = await tracker.collect({ tasks: [], commanderSessionIds: ['commander'], agents: AGENTS, now: day });
      assert.equal(afterPartial.commander.tokens, 110, '半行不能算进去');
      // 补完整行：算上
      await appendFile(file, lineB.slice(40) + '\n', 'utf8');
      const afterFull = await tracker.collect({ tasks: [], commanderSessionIds: ['commander'], agents: AGENTS, now: day });
      assert.equal(afterFull.commander.tokens, 110 + 220);

      // 跨天：昨天的累计清零；新的一天只算新行
      const lineNext = sessionLine(nextStart + 60_000, { input: 50, output: 5 });
      await appendFile(file, lineNext + '\n', 'utf8');
      const next = await tracker.collect({ tasks: [], commanderSessionIds: ['commander'], agents: AGENTS, now: nextDay });
      assert.equal(next.date, '2026-12-31');
      assert.equal(next.commander.tokens, 55);
    }));
});
