// 指挥官队伍编排：会话上的队伍配置、按队伍落到具体成员（不指定派最空闲的）、续聊沿用成员、提示词 / 工具花名册。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { chatSessionFile } from './chat-sessions.ts';
import { CatalogStore, COMMANDER_SESSION_ID } from './catalog.ts';
import { Commander, commanderPrompt, createCommanderTools, type CommanderHost } from './commander.ts';
import { CommanderUsageTracker } from './commander-usage.ts';
import { DEFAULT_COMMANDER_SQUAD } from './commander-squad.ts';
import type { CommanderAgentView, CommanderTaskView } from './protocol.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withDir(check: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-squad-'));
  try {
    await check(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function waitFor(commander: Commander, taskId: string, status: CommanderTaskView['status']): Promise<CommanderTaskView> {
  for (let i = 0; i < 300; i++) {
    const task = commander.get(taskId);
    if (task?.status === status) return task;
    await sleep(10);
  }
  throw new Error(`任务 ${taskId} 没走到 ${status}，现在是 ${commander.get(taskId)?.status}`);
}

/** 一个最小可用的宿主：小黑任务挂起，直到测试手动放行。 */
function hangingHost(releases: (() => void)[]): CommanderHost {
  return {
    runXiaohei: async () => {
      await new Promise<void>((resolve) => releases.push(resolve));
      return { status: 'completed', reply: '做好了' };
    },
    cancelRun: () => undefined,
    answerApproval: async () => undefined,
  };
}

const AGENTS = ['xiaohei', 'claude', 'codex'] as const;

describe('指挥官会话的队伍配置（catalog）', () => {
  it('老的固定指挥官会话第一次读到时补上默认三人队伍', () =>
    withDir(async (dataDir) => {
      const now = new Date().toISOString();
      // 模拟升级前的 catalog.json：只有 commander 标记，没有 commanderSquad
      await mkdir(dataDir, { recursive: true });
      await writeFile(
        path.join(dataDir, 'catalog.json'),
        JSON.stringify({
          version: 1,
          workspaces: [],
          sessions: [
            { id: COMMANDER_SESSION_ID, workspaceId: null, title: '指挥官', titleSource: 'manual', createdAt: now, updatedAt: now, commander: true },
          ],
        }),
        'utf8',
      );
      const catalog = new CatalogStore(dataDir);
      const session = await catalog.ensureCommanderSession();
      assert.equal(session.commander, true);
      assert.deepEqual(session.commanderSquad, [...DEFAULT_COMMANDER_SQUAD]);
    }));

  it('新建的指挥官会话：随机 id、带 commander 标记和队伍；setCommanderSquad 能改，普通会话改不了', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const created = await catalog.createCommanderSession(['xiaohei-1', 'xiaohei-2', 'claude-1']);
      assert.notEqual(created.id, COMMANDER_SESSION_ID);
      assert.equal(created.commander, true);
      assert.deepEqual(created.commanderSquad, ['xiaohei-1', 'xiaohei-2', 'claude-1']);
      const updated = await catalog.setCommanderSquad(created.id, ['claude-1', 'codex-1']);
      assert.deepEqual(updated?.commanderSquad, ['claude-1', 'codex-1']);
      assert.equal(updated?.updatedAt, created.updatedAt, '改队伍不算会话有新动静，不能顶 updatedAt');
      // 普通会话没有队伍，改不了
      const normal = await catalog.createSession(null);
      assert.equal(await catalog.setCommanderSquad(normal.id, ['xiaohei-1']), undefined);
    }));
});

describe('指挥官按队伍派单（Commander）', () => {
  it('不指定成员时派给该类最空闲的；指定了就用指定的；未入队的角色不能派', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      await catalog.ensureCommanderSession();
      await catalog.setCommanderSquad(COMMANDER_SESSION_ID, ['xiaohei-1', 'xiaohei-2', 'claude-1']);
      const releases: (() => void)[] = [];
      const commander = new Commander({
        dataDir,
        catalog,
        host: hangingHost(releases),
        // 让 claude 检测成可用：放一个假 claude 命令在 PATH 里
        env: { ...process.env, PATH: `${await fakeClaude(dataDir)}${path.delimiter}${process.env.PATH ?? ''}` },
      });
      await commander.init();

      const first = await commander.create({ goal: '第一单', agent: 'xiaohei', originSessionId: COMMANDER_SESSION_ID });
      assert.equal(first.memberId, 'xiaohei-1', '都空闲时派给 1 号');
      await waitFor(commander, first.id, 'running');

      const second = await commander.create({ goal: '第二单', agent: 'xiaohei', originSessionId: COMMANDER_SESSION_ID });
      assert.equal(second.memberId, 'xiaohei-2', '1 号在忙，派给最空闲的 2 号');
      await waitFor(commander, second.id, 'running');

      const third = await commander.create({ goal: '第三单', agent: 'xiaohei', originSessionId: COMMANDER_SESSION_ID });
      assert.equal(third.memberId, 'xiaohei-1', '两个一样忙时取序号小的');

      const explicit = await commander.create({
        goal: '指定 2 号',
        agent: 'xiaohei',
        memberId: 'xiaohei-2',
        originSessionId: COMMANDER_SESSION_ID,
      });
      assert.equal(explicit.memberId, 'xiaohei-2');

      await assert.rejects(
        () => commander.create({ goal: '没入队', agent: 'codex', originSessionId: COMMANDER_SESSION_ID }),
        /当前队伍里没有 Codex/,
      );
      await assert.rejects(
        () =>
          commander.create({ goal: '张冠李戴', agent: 'claude', memberId: 'xiaohei-1', originSessionId: COMMANDER_SESSION_ID }),
        /不是 Claude Code/,
      );
      await assert.rejects(
        () =>
          commander.create({ goal: '不在队伍', agent: 'codex', memberId: 'codex-1', originSessionId: COMMANDER_SESSION_ID }),
        /不在当前队伍里/,
      );

      // 普通会话（没有队伍）@ 派单：不记成员
      const plain = await commander.create({ goal: '普通会话派单', agent: 'claude', originSessionId: 'normal-session' });
      assert.equal(plain.memberId, undefined);

      // 放行所有挂着的任务（它们起跑是异步的，循环放几次直到全部结束）
      const ids = [first.id, second.id, third.id, explicit.id, plain.id];
      const terminal = (status: string) => status === 'done' || status === 'failed' || status === 'stopped';
      for (let i = 0; i < 200; i++) {
        while (releases.length > 0) releases.shift()!();
        if (ids.every((id) => terminal(commander.get(id)!.status))) break;
        await sleep(10);
      }
      assert.ok(ids.every((id) => commander.get(id)!.status === 'done'));
      await commander.flush();
      await commander.close();

      // 续聊沿用父任务的成员
      const reopened = new Commander({
        dataDir,
        catalog,
        host: {
          runXiaohei: async () => ({ status: 'completed', reply: '续上了' }),
          cancelRun: () => undefined,
          answerApproval: async () => undefined,
        },
      });
      await reopened.init();
      const parent = reopened.get(explicit.id)!;
      assert.equal(parent.status, 'done');
      const followup = await reopened.followup({ taskId: parent.id, message: '再补一下', originSessionId: COMMANDER_SESSION_ID });
      assert.equal(followup.memberId, parent.memberId);
      await waitFor(reopened, followup.id, 'done');
      await reopened.close();
    }));

  it('两个指挥官会话各自的队伍互不影响：同一个 memberId 在不同会话里各自挑人', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const a = await catalog.createCommanderSession(['xiaohei-1', 'xiaohei-2']);
      const b = await catalog.createCommanderSession(['xiaohei-1', 'xiaohei-2']);
      const releases: (() => void)[] = [];
      const commander = new Commander({ dataDir, catalog, host: hangingHost(releases) });
      await commander.init();
      const a1 = await commander.create({ goal: 'A 会话第一单', agent: 'xiaohei', originSessionId: a.id });
      const b1 = await commander.create({ goal: 'B 会话第一单', agent: 'xiaohei', originSessionId: b.id });
      assert.equal(a1.memberId, 'xiaohei-1');
      assert.equal(b1.memberId, 'xiaohei-1', 'B 会话不受 A 会话里 1 号忙的影响');
      while (releases.length > 0) releases.shift()!();
      await commander.flush();
      await commander.close();
    }));
});

describe('指挥官会话的派单模型配置（commanderModels）', () => {
  it('catalog：commanderModels 随会话存、改、清掉，普通会话改不了', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const created = await catalog.createCommanderSession(['xiaohei-1'], { xiaohei: 'magpie/trae-cn/minimax-m4' });
      assert.deepEqual(created.commanderModels, { xiaohei: 'magpie/trae-cn/minimax-m4' });
      const patched = await catalog.setCommanderModels(created.id, { codex: 'MiniMax-M3[1M]' });
      assert.deepEqual(patched?.commanderModels, { codex: 'MiniMax-M3[1M]' });
      assert.equal(patched?.updatedAt, created.updatedAt, '改模型不算会话有新动静');
      const cleared = await catalog.setCommanderModels(created.id, {});
      assert.equal(cleared?.commanderModels, undefined, '空对象 = 清掉自定义，全走默认 auto');
      // 没传 models 的新会话没有这个字段（老会话也一样，按默认 auto 算）
      const plain = await catalog.createCommanderSession(['xiaohei-1']);
      assert.equal(plain.commanderModels, undefined);
      const normal = await catalog.createSession(null);
      assert.equal(await catalog.setCommanderModels(normal.id, { codex: 'MiniMax-M3[1M]' }), undefined);
    }));

  it('派单时把角色模型快照到任务上：配了的用配的，没配的用默认 auto，普通会话 @ 派单也是默认', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const session = await catalog.createCommanderSession(['xiaohei-1', 'claude-1', 'codex-1'], {
        xiaohei: 'magpie/auto/deepseek-v4.1-flash',
        codex: 'MiniMax-M3[1M]',
      });
      const binDir = await fakeWorkers(dataDir);
      const releases: (() => void)[] = [];
      const commander = new Commander({
        dataDir,
        catalog,
        host: hangingHost(releases),
        env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` },
      });
      await commander.init();
      const xiaohei = await commander.create({ goal: '小黑一单', agent: 'xiaohei', originSessionId: session.id });
      const claude = await commander.create({ goal: 'claude 一单', agent: 'claude', originSessionId: session.id });
      const codex = await commander.create({ goal: 'codex 一单', agent: 'codex', originSessionId: session.id });
      const plain = await commander.create({ goal: '普通会话派单', agent: 'codex', originSessionId: 'normal-session' });
      assert.equal(xiaohei.model, 'magpie/auto/deepseek-v4.1-flash');
      assert.equal(claude.model, 'claude-auto[1m]', '没配的角色走默认 1M auto');
      assert.equal(codex.model, 'MiniMax-M3[1M]');
      assert.equal(plain.model, 'auto(free)[1M]', '普通会话没有队伍配置，走默认 auto');

      // 小黑任务会话绑的是快照的模型
      for (let i = 0; i < 200 && !commander.get(xiaohei.id)?.sessionId; i++) await sleep(10);
      const xiaoheiSessionId = commander.get(xiaohei.id)?.sessionId;
      assert.ok(xiaoheiSessionId, '小黑任务建了会话');
      assert.equal((await catalog.getSession(xiaoheiSessionId!))?.modelId, 'magpie/auto/deepseek-v4.1-flash');

      await drainTasks(commander, releases, [xiaohei.id, claude.id, codex.id, plain.id]);
      await commander.flush();
      await commander.close();
    }));

  it('改了派单模型：续聊按新配置走，并把小黑老会话改绑到新模型', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const session = await catalog.createCommanderSession(['xiaohei-1'], { xiaohei: 'magpie/trae-cn/minimax-m4' });
      const releases: (() => void)[] = [];
      const commander = new Commander({ dataDir, catalog, host: hangingHost(releases) });
      await commander.init();
      const first = await commander.create({ goal: '先做第一版', agent: 'xiaohei', originSessionId: session.id });
      assert.equal(first.model, 'magpie/trae-cn/minimax-m4');
      for (let i = 0; i < 200 && !commander.get(first.id)?.sessionId; i++) await sleep(10);
      const sessionId = commander.get(first.id)?.sessionId;
      assert.ok(sessionId);
      await drainTasks(commander, releases, [first.id]);

      // 把小黑改成另一个模型，再续聊：新任务用新模型，原会话也改绑过去
      await catalog.setCommanderModels(session.id, { xiaohei: 'magpie/auto/deepseek-v4.1-flash' });
      const followup = await commander.followup({ taskId: first.id, message: '接着改', originSessionId: session.id });
      assert.equal(followup.model, 'magpie/auto/deepseek-v4.1-flash');
      assert.equal(followup.sessionId, sessionId, '续聊沿用原会话');
      await drainTasks(commander, releases, [followup.id]);
      assert.equal((await catalog.getSession(sessionId!))?.modelId, 'magpie/auto/deepseek-v4.1-flash');
      await commander.flush();
      await commander.close();
    }));
});

describe('指挥官提示词和派单工具里的队伍花名册', () => {
  it('commanderPrompt 带队伍时列出成员 id 和显示名，并说明 member 参数', () => {
    const text = commanderPrompt([], ['xiaohei-1', 'xiaohei-2', 'claude-1']);
    assert.ok(text.includes('xiaohei-1（小黑 1，'));
    assert.ok(text.includes('xiaohei-2（小黑 2，'));
    assert.ok(text.includes('claude-1（Claude Code，'));
    assert.ok(!text.includes('codex-1'), '没入队的角色不出现在花名册里');
    assert.match(text, /member 传成员 id/);
    assert.match(text, /不传 member 就自动派给该角色里最空闲的成员/);
  });

  it('没有队伍（普通会话 / 老调用）时还是三类 worker 说明', () => {
    const text = commanderPrompt([]);
    assert.match(text, /可派的 worker（什么活派谁）：xiaohei（小黑，/);
    assert.ok(!text.includes('member 传成员 id'));
  });

  it('commander_dispatch 带 member 参数：选了就传给 dispatch，不选就不传', async () => {
    const calls: unknown[] = [];
    const now = new Date().toISOString();
    const make = () =>
      createCommanderTools({
        workspaces: [],
        squad: ['xiaohei-1', 'xiaohei-2'],
        dispatch: async (input) => {
          calls.push(input);
          return {
            id: 'task-1',
            title: input.title ?? 't',
            goal: input.goal,
            agent: input.agent,
            workspaceId: null,
            status: 'queued',
            permission: 'auto',
            worktree: false,
            createdAt: now,
            updatedAt: now,
            events: [],
            ...(input.memberId ? { memberId: input.memberId } : {}),
          };
        },
        followup: async () => {
          throw new Error('不该续聊');
        },
        list: async () => [],
        stop: async () => {
          throw new Error('不该停任务');
        },
      });
    const tools = make();
    const dispatch = tools[0] as unknown as {
      description: string;
      parameters: { properties?: Record<string, unknown> };
      execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError: boolean }>;
    };
    assert.ok(dispatch.description.includes('xiaohei-2（小黑 2，'), '工具描述里有队伍花名册');
    assert.ok(dispatch.parameters.properties && 'member' in dispatch.parameters.properties, 'schema 里有 member 参数');

    const result = await dispatch.execute('call-1', { goal: '查一下', agent: 'xiaohei', member: 'xiaohei-2' });
    assert.equal(result.isError, false);
    assert.match(result.content[0].text, /小黑 2（xiaohei-2）/);
    assert.deepEqual(calls[0], { goal: '查一下', agent: 'xiaohei', memberId: 'xiaohei-2' });

    await dispatch.execute('call-2', { goal: '再看一下', agent: 'xiaohei' });
    assert.deepEqual(calls[1], { goal: '再看一下', agent: 'xiaohei' });
  });
});

describe('多个指挥官会话的今日用量合计', () => {
  it('指挥官自己的用量把所有指挥官会话加起来', () =>
    withDir(async (dataDir) => {
      const noon = new Date(2026, 11, 30, 12, 0, 0).getTime();
      const line = (input: number) =>
        JSON.stringify({
          type: 'message',
          id: 'e1',
          timestamp: new Date(noon).toISOString(),
          message: {
            role: 'assistant',
            provider: 'ada',
            model: 'claude-fake',
            timestamp: noon,
            usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        });
      const fileA = chatSessionFile(dataDir, 'commander');
      const fileB = chatSessionFile(dataDir, 'session-commander-2');
      await mkdir(path.dirname(fileA), { recursive: true });
      await writeFile(fileA, `${line(100)}\n`, 'utf8');
      await writeFile(fileB, `${line(250)}\n`, 'utf8');
      const tracker = new CommanderUsageTracker(dataDir);
      const usage = await tracker.collect({
        tasks: [],
        commanderSessionIds: ['commander', 'session-commander-2'],
        agents: [...AGENTS],
        now: new Date(noon),
      });
      assert.equal(usage.commander.tokens, 350);
      assert.equal(usage.commander.responses, 2);
    }));
});

/** 在数据目录里放假的 claude / codex 命令，返回 bin 目录（加到 PATH 前面用）。 */
async function fakeWorkers(dataDir: string): Promise<string> {
  const bin = path.join(dataDir, 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(
    path.join(bin, 'claude'),
    ['#!/bin/sh', 'echo \'{"type":"system","subtype":"init","session_id":"s-fake-claude"}\'', 'echo \'{"type":"result","result":"好了","is_error":false}\''].join('\n'),
    { mode: 0o755 },
  );
  await writeFile(
    path.join(bin, 'codex'),
    ['#!/bin/sh', 'echo \'{"type":"thread.started","thread_id":"t-fake-codex"}\'', 'echo \'{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"好了"}}\''].join('\n'),
    { mode: 0o755 },
  );
  return bin;
}

/** 放行所有挂着的任务，等到它们都到终态。 */
async function drainTasks(commander: Commander, releases: (() => void)[], ids: string[]): Promise<void> {
  const terminal = (status: string) => status === 'done' || status === 'failed' || status === 'stopped';
  for (let i = 0; i < 300; i++) {
    while (releases.length > 0) releases.shift()!();
    if (ids.every((id) => terminal(commander.get(id)!.status))) break;
    await sleep(10);
  }
  for (const id of ids) assert.ok(terminal(commander.get(id)!.status), `任务 ${id} 没跑到终点`);
}

/** 在数据目录里放一个假 claude 命令，返回它的目录（加到 PATH 前面用）。 */
async function fakeClaude(dataDir: string): Promise<string> {
  const bin = path.join(dataDir, 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(
    path.join(bin, 'claude'),
    ['#!/bin/sh', 'echo \'{"type":"system","subtype":"init","session_id":"s-fake-claude"}\'', 'echo \'{"type":"result","result":"好了","is_error":false}\''].join('\n'),
    { mode: 0o755 },
  );
  return bin;
}

/** 供上层判断 agent 可用性（未直接使用的类型导出让 tsc 满意）。 */
export type _Agents = CommanderAgentView[];
