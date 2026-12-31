import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CODEX_MODEL, Commander, parseCliLine, type CommanderHost } from './commander.ts';
import { CatalogStore } from './catalog.ts';
import type { CommanderTaskView } from './protocol.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withDir(check: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-commander-cli-usage-'));
  try {
    await check(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function fakeHost(): CommanderHost {
  return {
    runXiaohei: async () => ({ status: 'completed', reply: '好了' }),
    cancelRun: () => undefined,
    answerApproval: async () => undefined,
  };
}

async function waitFor(commander: Commander, taskId: string, status: CommanderTaskView['status']): Promise<CommanderTaskView> {
  for (let i = 0; i < 300; i++) {
    const task = commander.get(taskId);
    if (task?.status === status) return task;
    await sleep(10);
  }
  throw new Error(`任务 ${taskId} 没走到 ${status}，现在是 ${commander.get(taskId)?.status}`);
}

describe('外部 CLI 输出的 usage 解析', () => {
  it('claude：assistant 的单次响应用量和 result 的合计用量', () => {
    const assistant = parseCliLine(
      'claude',
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_1',
          model: 'deepseek-v4.1-flash',
          content: [{ type: 'text', text: 'ok' }],
          usage: { input_tokens: 28301, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 50 },
        },
      }),
    );
    assert.ok(assistant?.usage);
    assert.equal(assistant.usage.kind, 'response');
    assert.equal(assistant.usage.id, 'msg_1');
    assert.deepEqual(assistant.usage.usage, {
      input: 28301,
      output: 1,
      cacheRead: 100,
      cacheWrite: 50,
      model: 'deepseek-v4.1-flash',
    });

    const result = parseCliLine(
      'claude',
      JSON.stringify({
        type: 'result',
        result: 'ok',
        total_cost_usd: 0.142805,
        usage: { input_tokens: 28301, output_tokens: 52, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        modelUsage: { 'deepseek-v4.1-flash[1m]': { costUSD: 0.142805 } },
      }),
    );
    assert.equal(result?.result, 'ok');
    assert.deepEqual(result?.usage, {
      kind: 'total',
      usage: {
        input: 28301,
        output: 52,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0.142805,
        model: 'deepseek-v4.1-flash[1m]',
      },
    });

    // 没给 total_cost_usd 时从 modelUsage 的 costUSD 相加；没给 usage 时从 modelUsage 的 token 汇总
    const fromModels = parseCliLine(
      'claude',
      JSON.stringify({
        type: 'result',
        result: '查到了',
        modelUsage: {
          'DeepSeek-V4.1-Flash': {
            inputTokens: 100,
            outputTokens: 20,
            cacheReadInputTokens: 300,
            cacheCreationInputTokens: 0,
            costUSD: 0.006,
          },
        },
      }),
    );
    assert.deepEqual(fromModels?.usage, {
      kind: 'total',
      usage: {
        input: 100,
        output: 20,
        cacheRead: 300,
        cacheWrite: 0,
        costUsd: 0.006,
        model: 'DeepSeek-V4.1-Flash',
      },
    });
    // result 没有任何用量信息时不带 usage 字段（老格式不受影响）
    assert.deepEqual(
      parseCliLine('claude', JSON.stringify({ type: 'result', result: '都没改' })),
      { result: '都没改' },
    );
  });

  it('codex：turn.completed 的用量（input_tokens 含缓存命中，换算成应用口径），空 usage 返回 undefined', () => {
    const event = parseCliLine(
      'codex',
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 25000, cached_input_tokens: 20000, output_tokens: 100 } }),
    );
    assert.deepEqual(event, {
      usage: {
        kind: 'delta',
        usage: { input: 5000, output: 100, cacheRead: 20000, cacheWrite: 0, model: CODEX_MODEL },
      },
    });
    assert.equal(parseCliLine('codex', JSON.stringify({ type: 'turn.completed', usage: {} })), undefined);
    assert.equal(parseCliLine('codex', JSON.stringify({ type: 'turn.completed' })), undefined);
  });

  it('codex：用量按任务上的模型记（改过派单模型时，算钱也按那个模型）', () => {
    const event = parseCliLine(
      'codex',
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 25000, cached_input_tokens: 20000, output_tokens: 100 } }),
      'MiniMax-M3[1M]',
    );
    assert.equal(event?.usage?.usage.model, 'MiniMax-M3[1M]');
  });
});

describe('外部 CLI 任务把 usage 记到任务上并计入今日用量', () => {
  it('claude：result 的合计覆盖 assistant 的重复分片，任务和今日统计都记上', () =>
    withDir(async (dataDir) => {
      const bin = path.join(dataDir, 'bin');
      await mkdir(bin, { recursive: true });
      const script = [
        '#!/bin/sh',
        `echo '{"type":"system","subtype":"init","session_id":"sess-1"}'`,
        // 同一个响应的两个分片（同一个 message.id）：只算一次，而且会被 result 的合计覆盖
        `echo '{"type":"assistant","message":{"id":"msg_1","model":"deepseek-v4.1-flash","content":[{"type":"text","text":"我看看"}],"usage":{"input_tokens":100,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}'`,
        `echo '{"type":"assistant","message":{"id":"msg_1","model":"deepseek-v4.1-flash","content":[{"type":"text","text":"ok"}],"usage":{"input_tokens":100,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}'`,
        `echo '{"type":"result","result":"改好了","is_error":false,"total_cost_usd":0.123,"usage":{"input_tokens":1000,"output_tokens":200,"cache_read_input_tokens":500,"cache_creation_input_tokens":50}}'`,
      ].join('\n');
      await writeFile(path.join(bin, 'claude'), script, { mode: 0o755 });
      const env: NodeJS.ProcessEnv = { HOME: dataDir, PATH: bin };
      const commander = new Commander({ dataDir, catalog: new CatalogStore(dataDir), host: fakeHost(), env });
      await commander.init();
      const task = await commander.create({ goal: '改点东西', agent: 'claude' });
      const done = await waitFor(commander, task.id, 'done');
      assert.equal(done.result, '改好了');
      assert.ok(done.usage, '任务上要挂 usage');
      assert.equal(done.usage.unavailable, undefined);
      assert.equal(done.usage.tokens, 1750);
      assert.equal(done.usage.input, 1000);
      assert.equal(done.usage.output, 200);
      assert.equal(done.usage.cacheRead, 500);
      assert.equal(done.usage.cacheWrite, 50);
      assert.equal(done.usage.costUsd, 0.123);
      await commander.refreshUsage();
      const view = commander.view();
      assert.equal(view.usage.agents.claude.tokens, 1750);
      assert.equal(view.usage.agents.claude.costUsd, 0.123);
      assert.equal(view.usage.agents.claude.responses, 1);
      assert.equal(view.usage.agents.claude.available, true);
      assert.equal(view.usage.total.tokens, 1750);
      assert.equal(view.usage.date, localDayKey(new Date()));
      await commander.close();
    }));

  it('codex：多次 turn.completed 累加', () =>
    withDir(async (dataDir) => {
      const bin = path.join(dataDir, 'bin');
      await mkdir(bin, { recursive: true });
      const script = [
        '#!/bin/sh',
        `echo '{"type":"thread.started","thread_id":"t-1"}'`,
        `echo '{"type":"turn.completed","usage":{"input_tokens":10000,"cached_input_tokens":8000,"output_tokens":50}}'`,
        `echo '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"搞定"}}'`,
        `echo '{"type":"turn.completed","usage":{"input_tokens":10000,"cached_input_tokens":8000,"output_tokens":50}}'`,
      ].join('\n');
      await writeFile(path.join(bin, 'codex'), script, { mode: 0o755 });
      const env: NodeJS.ProcessEnv = { HOME: dataDir, PATH: bin };
      const commander = new Commander({ dataDir, catalog: new CatalogStore(dataDir), host: fakeHost(), env });
      await commander.init();
      const task = await commander.create({ goal: '写点代码', agent: 'codex' });
      const done = await waitFor(commander, task.id, 'done');
      assert.equal(done.usage?.tokens, 20100);
      assert.equal(done.usage?.input, 4000);
      assert.equal(done.usage?.cacheRead, 16000);
      assert.equal(done.usage?.output, 100);
      // 没有目录价可估，CLI 也没自报费用：费用缺省。
      assert.equal(done.usage?.costUsd, undefined);
      await commander.refreshUsage();
      assert.equal(commander.view().usage.agents.codex.tokens, 20100);
      assert.equal(commander.view().usage.agents.codex.costUsd, undefined);
      await commander.close();
    }));

  it('解析不到用量：任务记 unavailable，今日统计里该 Agent 标不可用（不冒充 0 元）', () =>
    withDir(async (dataDir) => {
      const bin = path.join(dataDir, 'bin');
      await mkdir(bin, { recursive: true });
      const script = ['#!/bin/sh', `echo '{"type":"result","result":"查到了","is_error":false}'`].join('\n');
      await writeFile(path.join(bin, 'claude'), script, { mode: 0o755 });
      const env: NodeJS.ProcessEnv = { HOME: dataDir, PATH: bin };
      const commander = new Commander({ dataDir, catalog: new CatalogStore(dataDir), host: fakeHost(), env });
      await commander.init();
      const task = await commander.create({ goal: '查一下', agent: 'claude' });
      const done = await waitFor(commander, task.id, 'done');
      assert.equal(done.usage?.unavailable, true);
      assert.equal(done.usage?.tokens, 0);
      assert.equal(done.usage?.costUsd, undefined);
      await commander.refreshUsage();
      const view = commander.view();
      assert.equal(view.usage.agents.claude.available, false);
      assert.match(view.usage.agents.claude.note ?? '', /1 个 CLI 任务没解析到用量/);
      assert.equal(view.usage.agents.claude.costUsd, undefined);
      assert.equal(view.usage.total.available, false);
      assert.match(view.usage.total.note ?? '', /Claude Code/);
      await commander.close();
    }));
});

function localDayKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
