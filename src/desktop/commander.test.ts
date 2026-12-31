import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, it } from 'node:test';
import {
  CLAUDE_MODEL,
  CODEX_MODEL,
  COMMANDER_AGENTS,
  Commander,
  XIAOHEI_TASK_MODEL,
  briefText,
  cliSpec,
  commanderDelegatePrompt,
  commanderPrompt,
  createCommanderTools,
  describeTool,
  findCli,
  gitChanges,
  parseCliLine,
  parseReceipt,
  workerGoal,
  type CommanderHost,
} from './commander.ts';
import { CatalogStore, COMMANDER_SESSION_ID } from './catalog.ts';
import type { ApprovalDecision, CommanderTaskEvent, CommanderTaskView, CommanderView, HostEvent } from './protocol.ts';

const execFileAsync = promisify(execFile);

async function withDir(check: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-commander-'));
  try {
    await check(dataDir);
  } finally {
    // 后台的执行器可能还在收尾，删目录时重试几次。
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 等任务跑到某个状态（执行器是异步起的）。 */
async function waitFor(commander: Commander, taskId: string, status: CommanderTaskView['status']): Promise<CommanderTaskView> {
  for (let i = 0; i < 200; i++) {
    const task = commander.get(taskId);
    if (task?.status === status) return task;
    await sleep(10);
  }
  throw new Error(`任务 ${taskId} 没走到 ${status}，现在是 ${commander.get(taskId)?.status}`);
}

/** 读任务目录里的 events.jsonl（每条一行 JSON）。 */
async function readEventLog(dataDir: string, taskId: string): Promise<CommanderTaskEvent[]> {
  const file = path.join(dataDir, 'commander', 'tasks', taskId, 'events.jsonl');
  const text = await readFile(file, 'utf8');
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CommanderTaskEvent);
}

function fakeHost(overrides: Partial<CommanderHost> = {}): CommanderHost & { events: HostEvent[] } {
  const events: HostEvent[] = [];
  return {
    events,
    runXiaohei: async ({ onEvent }) => {
      onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
      onEvent({ type: 'tool.started', item: { id: 't-1', kind: 'tool', toolCallId: 'c-1', name: 'bash', timestamp: Date.now(), state: 'running', args: { command: 'npm test' } } });
      return { status: 'completed', reply: '改好了，测试全过。' };
    },
    cancelRun: () => undefined,
    answerApproval: async () => undefined,
    ...overrides,
  };
}

describe('Commander 任务存储与执行', () => {
  it('派给小黑的单会建会话、跑完记下结果，任务落盘重开还在', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const host = fakeHost();
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '修一下登录页', agent: 'xiaohei' });
      const done = await waitFor(commander, task.id, 'done');
      assert.equal(done.result, '改好了，测试全过。');
      assert.ok(done.sessionId);
      assert.ok(done.startedAt && done.endedAt);
      // 会话标题用的是任务标题
      const session = await catalog.getSession(done.sessionId!);
      assert.equal(session?.title, task.title);
      assert.equal(session?.modelId, XIAOHEI_TASK_MODEL, '任务会话绑 auto 模型');
      // 进度里有工具调用那一步
      assert.ok(done.events.some((event) => event.text.includes('运行命令')));
      // 重新打开：任务还在
      await commander.flush();
      const again = new Commander({ dataDir, catalog, host });
      await again.init();
      assert.equal(again.get(task.id)?.status, 'done');
      await commander.close();
    }));

  it('派给小黑没写仓库：默认落到 my-agent 仓库组，新会话不落自由对话', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const otherDir = path.join(dataDir, 'other-repo');
      const myAgentDir = path.join(dataDir, 'my-agent');
      await mkdir(otherDir, { recursive: true });
      await mkdir(myAgentDir, { recursive: true });
      await catalog.addWorkspace(otherDir);
      const myAgent = await catalog.addWorkspace(myAgentDir);
      const commander = new Commander({ dataDir, catalog, host: fakeHost() });
      await commander.init();
      const task = await commander.create({ goal: '改一下指挥官界面', agent: 'xiaohei' });
      assert.equal(task.workspaceId, myAgent.id, '没写仓库时默认落到 my-agent 仓库');
      const done = await waitFor(commander, task.id, 'done');
      const session = await catalog.getSession(done.sessionId!);
      assert.equal(session?.workspaceId, myAgent.id, '新会话要绑在 my-agent 仓库下');
      // 明确写了别的仓库就按写的来，不兜底
      const explicit = await commander.create({ goal: '改另一个仓库', agent: 'xiaohei', workspaceId: (await catalog.listWorkspaces()).find((item) => item.name === 'other-repo')!.id });
      assert.equal(explicit.workspaceName, 'other-repo');
      await waitFor(commander, explicit.id, 'done');
      await commander.close();
    }));

  it('创建时任务已经落盘：没跑完就退出的话，下次启动标成失败', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const host = fakeHost({
        runXiaohei: async ({ onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          // 一直挂着，模拟运行中退出。
          await new Promise(() => undefined);
          return { status: 'cancelled' };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '跑一个很久的任务', agent: 'xiaohei' });
      await waitFor(commander, task.id, 'running');
      await commander.flush();
      const again = new Commander({ dataDir, catalog, host });
      await again.init();
      const recovered = again.get(task.id);
      assert.equal(recovered?.status, 'failed');
      assert.match(recovered?.error ?? '', /上次退出/);
      await again.close();
      await commander.close();
    }));

  it('确认卡：运行停在 gate，回答后回到 running 并继续', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      let release: (() => void) | undefined;
      const decisions: { runId: string; approvalId: string; decision: ApprovalDecision }[] = [];
      const host = fakeHost({
        runXiaohei: async ({ onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          onEvent({
            type: 'approval.requested',
            toolCallId: 'call-1',
            approval: { id: 'approval-1', title: '运行命令', detail: 'npm run build', risk: '会改产物目录', state: 'pending' },
          });
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return { status: 'completed', reply: '好了' };
        },
        answerApproval: async (runId, approvalId, decision) => {
          decisions.push({ runId, approvalId, decision });
          release?.();
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '构建一下', agent: 'xiaohei' });
      const gate = await waitFor(commander, task.id, 'gate');
      assert.equal(gate.approval?.detail, 'npm run build');
      assert.equal(gate.approval?.risk, '会改产物目录');
      await commander.answerApproval(task.id, 'approval-1', 'allow');
      assert.deepEqual(decisions, [{ runId: 'run-1', approvalId: 'approval-1', decision: 'allow' }]);
      const done = await waitFor(commander, task.id, 'done');
      assert.equal(done.approval, undefined);
      assert.equal(done.result, '好了');
      await assert.rejects(() => commander.answerApproval(task.id, 'approval-1', 'allow'), /失效/);
      await commander.close();
    }));

  it('停止：运行中的任务标成 stopped，运行也收到取消', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const cancelled: string[] = [];
      let onEventRef: ((event: HostEvent) => void) | undefined;
      const host = fakeHost({
        runXiaohei: async ({ onEvent }) => {
          onEventRef = onEvent;
          onEvent({ type: 'run.started', runId: 'run-9', sessionId: 's-1' });
          await new Promise(() => undefined);
          return { status: 'cancelled' };
        },
        cancelRun: (runId) => {
          cancelled.push(runId);
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '停一下', agent: 'xiaohei' });
      await waitFor(commander, task.id, 'running');
      for (let i = 0; i < 100 && !onEventRef; i++) await sleep(10);
      assert.ok(onEventRef);
      const stopped = await commander.stop(task.id);
      assert.equal(stopped.status, 'stopped');
      assert.deepEqual(cancelled, ['run-9']);
      await commander.close();
    }));

  it('删掉已结束的任务可以，正在跑的拒绝', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const commander = new Commander({ dataDir, catalog, host: fakeHost() });
      await commander.init();
      const task = await commander.create({ goal: '删掉我', agent: 'xiaohei' });
      await waitFor(commander, task.id, 'done');
      await commander.remove(task.id);
      assert.equal(commander.get(task.id), undefined);
      await assert.rejects(() => commander.remove('task-missing'), /不存在/);
      await commander.close();
    }));

  it('创建时校验：空目标、不认识的 agent、不可用的 worker 都拒绝', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const commander = new Commander({ dataDir, catalog, host: fakeHost(), env: { HOME: dataDir, PATH: '' } });
      await commander.init();
      await assert.rejects(() => commander.create({ goal: '  ', agent: 'xiaohei' }), /不能为空/);
      await assert.rejects(
        () => commander.create({ goal: 'x', agent: 'nope' as never }),
        /没有这个 Agent/,
      );
      // 假环境里没有 claude 命令
      await assert.rejects(() => commander.create({ goal: 'x', agent: 'claude' }), /不能派单/);
    }));

  it('任务变化推给订阅者，退订后不再收', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const commander = new Commander({ dataDir, catalog, host: fakeHost() });
      await commander.init();
      const views: CommanderView[] = [];
      const unsubscribe = commander.subscribe((view) => views.push(view));
      const task = await commander.create({ goal: '订阅一下', agent: 'xiaohei' });
      await waitFor(commander, task.id, 'done');
      unsubscribe();
      const count = views.length;
      await commander.create({ goal: '再来一个', agent: 'xiaohei' });
      assert.ok(count >= 2);
      assert.equal(views.length, count);
      assert.equal(views[0].sessionId, COMMANDER_SESSION_ID);
      await commander.close();
    }));

  it('catalog 建指挥官会话：固定 id、带 commander 标记，重复调用不重复建', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const session = await catalog.ensureCommanderSession();
      assert.equal(session.id, COMMANDER_SESSION_ID);
      assert.equal(session.commander, true);
      const again = await catalog.ensureCommanderSession();
      assert.equal(again.id, session.id);
      assert.equal((await catalog.listSessions()).filter((item) => item.commander).length, 1);
    }));
});

describe('外部 CLI 输出解析', () => {
  it('claude：init / assistant / tool_use / result / 报错', () => {
    assert.deepEqual(parseCliLine('claude', JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-1' })), { session: 's-1' });
    assert.deepEqual(
      parseCliLine('claude', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: ' 看完了 ' }] } })),
      { text: '看完了' },
    );
    assert.deepEqual(
      parseCliLine('claude', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls -la' } }] } })),
      { tool: '调用 Bash：ls -la' },
    );
    assert.deepEqual(parseCliLine('claude', JSON.stringify({ type: 'result', result: '都改好了', is_error: false })), { result: '都改好了' });
    assert.deepEqual(
      parseCliLine('claude', JSON.stringify({ type: 'result', result: 'Failed to authenticate', is_error: true })),
      { result: 'Failed to authenticate', isError: true, error: 'Failed to authenticate' },
    );
    assert.equal(parseCliLine('claude', 'not json'), undefined);
    assert.equal(parseCliLine('claude', JSON.stringify({ type: 'user', message: {} })), undefined);
  });

  it('codex：thread / agent_message / 命令 / 配置警告不算错 / turn.failed', () => {
    assert.deepEqual(parseCliLine('codex', JSON.stringify({ type: 'thread.started', thread_id: 't-1' })), { session: 't-1' });
    assert.deepEqual(
      parseCliLine('codex', JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'ok' } })),
      { text: 'ok', result: 'ok' },
    );
    assert.deepEqual(
      parseCliLine('codex', JSON.stringify({ type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: 'npm test' } })),
      { tool: '运行 npm test' },
    );
    assert.equal(
      parseCliLine('codex', JSON.stringify({ type: 'item.completed', item: { type: 'error', message: 'Codex is ignoring 11 unrecognized configuration settings.' } })),
      undefined,
    );
    assert.deepEqual(
      parseCliLine('codex', JSON.stringify({ type: 'turn.failed', error: { message: 'Missing environment variable: `OPENAI_API_KEY`.' } })),
      { error: 'Missing environment variable: `OPENAI_API_KEY`.' },
    );
    assert.equal(parseCliLine('codex', JSON.stringify({ type: 'turn.completed', usage: {} })), undefined);
  });
});

describe('外部 CLI 参数和可用性', () => {
  async function withFakeCli(check: (env: NodeJS.ProcessEnv, dataDir: string) => Promise<void>): Promise<void> {
    await withDir(async (dataDir) => {
      const bin = path.join(dataDir, 'bin');
      await mkdir(bin, { recursive: true });
      for (const name of ['claude', 'codex']) await writeFile(path.join(bin, name), '#!/bin/sh\n', { mode: 0o755 });
      await writeFile(path.join(dataDir, '.claude-settings.json'), '{}');
      const env: NodeJS.ProcessEnv = { HOME: dataDir, PATH: bin };
      await check(env, dataDir);
    });
  }

  it('findCli 能在 PATH 里找到命令，找不到返回 undefined', async () => {
    await withFakeCli(async (env) => {
      assert.ok(findCli('claude', env)?.endsWith('/claude'));
      assert.equal(findCli('nope-not-here', env), undefined);
    });
  });

  it('detectAgents 的 detail 用能力一句话，不可用时写找不到的命令', async () => {
    await withFakeCli(async (env, dataDir) => {
      const commander = new Commander({ dataDir, catalog: new CatalogStore(dataDir), host: fakeHost(), env });
      await commander.init();
      const agents = commander.view().agents;
      assert.deepEqual(
        agents.map((agent) => [agent.id, agent.available]),
        [
          ['xiaohei', true],
          ['claude', true],
          ['codex', true],
        ],
      );
      for (const agent of agents) {
        assert.equal(agent.detail, COMMANDER_AGENTS.find((item) => item.id === agent.id)!.profile);
      }
      assert.ok(agents.every((agent) => !agent.detail.includes('app-server')));
      await commander.close();
    });
    await withDir(async (dataDir) => {
      const commander = new Commander({
        dataDir,
        catalog: new CatalogStore(dataDir),
        host: fakeHost(),
        env: { HOME: dataDir, PATH: '' },
      });
      await commander.init();
      const detail = (id: string) => commander.view().agents.find((agent) => agent.id === id)?.detail;
      assert.equal(detail('claude'), '本机没找到 claude 命令');
      assert.equal(detail('codex'), '本机没找到 codex 命令');
      assert.equal(detail('xiaohei'), COMMANDER_AGENTS.find((item) => item.id === 'xiaohei')!.profile);
      await commander.close();
    });
  });

  it('权限档映射到各自的 CLI 参数', async () => {
    await withFakeCli(async (env, dataDir) => {
      const claude = cliSpec('claude', 'auto', '修一下', dataDir, env)!;
      assert.ok(claude.args.includes('--output-format') && claude.args.includes('stream-json'));
      assert.ok(claude.args.includes('--permission-mode') && claude.args.includes('acceptEdits'));
      assert.ok(cliSpec('claude', 'readonly', 'x', dataDir, env)!.args.includes('plan'));
      assert.ok(cliSpec('claude', 'full', 'x', dataDir, env)!.args.includes('--dangerously-skip-permissions'));

      const codex = cliSpec('codex', 'auto', '修一下', dataDir, env)!;
      assert.ok(codex.args.includes('exec') && codex.args.includes('--json'));
      assert.ok(codex.args.includes('workspace-write'));
      assert.ok(cliSpec('codex', 'readonly', 'x', dataDir, env)!.args.includes('read-only'));
      assert.ok(cliSpec('codex', 'full', 'x', dataDir, env)!.args.includes('--dangerously-bypass-approvals-and-sandbox'));
    });
  });

  it('各队员派单默认都用 auto 模型（不是要计费的 flash）', async () => {
    await withFakeCli(async (env, dataDir) => {
      assert.equal(CODEX_MODEL, 'auto(free)[1M]');
      assert.equal(CLAUDE_MODEL, 'claude-auto[1m]');
      assert.equal(XIAOHEI_TASK_MODEL, 'magpie/auto/deepseek-v4.1-flash');
      for (const permission of ['readonly', 'auto', 'full'] as const) {
        const codex = cliSpec('codex', permission, 'x', dataDir, env)!;
        const codexAt = codex.args.indexOf('-m');
        assert.ok(codexAt >= 0);
        assert.equal(codex.args[codexAt + 1], 'auto(free)[1M]');

        const claude = cliSpec('claude', permission, 'x', dataDir, env)!;
        const claudeModelAt = claude.args.indexOf('--model');
        assert.ok(claudeModelAt >= 0);
        assert.equal(claude.args[claudeModelAt + 1], 'claude-auto[1m]');
      }
    });
  });

  it('两个外部 CLI 派单都显式传 max 思考档位（新会话和续聊都带）', async () => {
    await withFakeCli(async (env, dataDir) => {
      for (const resume of [undefined, 'sess-1']) {
        const claude = cliSpec('claude', 'auto', 'x', dataDir, env, resume)!;
        const claudeAt = claude.args.indexOf('--effort');
        assert.ok(claudeAt >= 0, 'claude 要带 --effort');
        assert.equal(claude.args[claudeAt + 1], 'max');

        const codex = cliSpec('codex', 'auto', 'x', dataDir, env, resume)!;
        assert.ok(codex.args.includes('model_reasoning_effort="max"'), 'codex 要带 -c model_reasoning_effort="max"');
        const codexAt = codex.args.indexOf('-c');
        assert.ok(codexAt >= 0);
        // 续聊时 -c 要放在 exec 子命令前面（exec resume 不认）
        if (resume) assert.ok(codexAt < codex.args.indexOf('exec'), '-c 在 resume 时放在 exec 前面');
      }
    });
  });

  it('cliSpec 传了派单模型就用它（含续聊），不传还是默认的 auto', async () => {
    await withFakeCli(async (env, dataDir) => {
      const claude = cliSpec('claude', 'auto', 'x', dataDir, env, undefined, 'claude-deepseek-v4.1-flash')!;
      assert.equal(claude.args[claude.args.indexOf('--model') + 1], 'claude-deepseek-v4.1-flash');
      const codex = cliSpec('codex', 'auto', 'x', dataDir, env, undefined, 'MiniMax-M3[1M]')!;
      assert.equal(codex.args[codex.args.indexOf('-m') + 1], 'MiniMax-M3[1M]');
      const codexResume = cliSpec('codex', 'auto', 'x', dataDir, env, 'sess-1', 'MiniMax-M3[1M]')!;
      assert.equal(codexResume.args[codexResume.args.indexOf('-m') + 1], 'MiniMax-M3[1M]');      // 空字符串 / 全空白当没传
      const blank = cliSpec('codex', 'auto', 'x', dataDir, env, undefined, '  ')!;
      assert.equal(blank.args[blank.args.indexOf('-m') + 1], CODEX_MODEL);
    });
  });

  it('claude 派单固定用 1M 的 auto，不读 ~/.claude/settings.json 里配的模型和 effort', async () => {
    await withDir(async (dataDir) => {
      const bin = path.join(dataDir, 'bin');
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
      await mkdir(path.join(dataDir, '.claude'), { recursive: true });
      await writeFile(
        path.join(dataDir, '.claude', 'settings.json'),
        JSON.stringify({
          env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4.1-flash' },
          effortLevel: 'xhigh',
        }),
        'utf8',
      );
      const spec = cliSpec('claude', 'auto', 'x', dataDir, { HOME: dataDir, PATH: bin })!;
      const at = spec.args.indexOf('--model');
      assert.ok(at >= 0);
      assert.equal(spec.args[at + 1], 'claude-auto[1m]');
      const effortAt = spec.args.indexOf('--effort');
      assert.ok(effortAt >= 0);
      assert.equal(spec.args[effortAt + 1], 'max');
    });
  });
});

describe('worker 能力画像', () => {
  const roster = COMMANDER_AGENTS.map((agent) => `${agent.id}（${agent.name}，${agent.profile}）`);

  it('COMMANDER_AGENTS 每个 worker 都有一句话能力', () => {
    assert.deepEqual(COMMANDER_AGENTS.map((agent) => agent.id), ['xiaohei', 'claude', 'codex']);
    for (const agent of COMMANDER_AGENTS) assert.ok(agent.profile.trim().length > 0, `${agent.id} 缺少能力描述`);
    const profile = (id: string) => COMMANDER_AGENTS.find((agent) => agent.id === id)?.profile ?? '';
    assert.match(profile('xiaohei'), /记忆/);
    assert.match(profile('claude'), /多文件重构/);
    assert.match(profile('codex'), /只读 review/);
  });

  it('commanderPrompt 和 commander_dispatch 的 worker 说明从能力表生成', () => {
    const prompt = commanderPrompt([{ id: 'ws-1', name: 'my-agent', path: '/tmp/my-agent' }]);
    assert.ok(prompt.includes(`可派的 worker（什么活派谁）：${roster.join('、')}。`));
    assert.match(prompt, /没说派给谁就按上面的擅长挑/);

    const tools = createCommanderTools({
      workspaces: [],
      dispatch: async () => {
        throw new Error('不该派单');
      },
      followup: async () => {
        throw new Error('不该续聊');
      },
      list: async () => [],
      stop: async () => {
        throw new Error('不该停任务');
      },
    });
    const dispatch = tools[0] as unknown as { description: string };
    assert.ok(dispatch.description.includes(`agent 选一个（什么活派谁）：${roster.join('、')}。`));
  });

  it('普通会话的派单说明只列另外两个 worker 的能力，@小黑 还是自己', () => {
    const text = commanderDelegatePrompt([], undefined);
    assert.ok(text.includes(roster[1]!));
    assert.ok(text.includes(roster[2]!));
    assert.ok(!text.includes(roster[0]!));
    assert.match(text, /@小黑 就是你自己/);
  });
});

describe('任务工具和辅助', () => {
  it('describeTool 给工具调用一句话说明', () => {
    assert.equal(describeTool('bash', { command: 'npm run build' }), '运行命令：npm run build');
    assert.equal(describeTool('edit', { path: 'src/a.ts' }), '改文件：src/a.ts');
    assert.equal(describeTool('search_web', {}), '联网搜索');
    assert.equal(describeTool('commander_dispatch', {}), '派单');
    assert.equal(describeTool('commander_followup', {}), '续聊任务');
    assert.equal(describeTool('unknown_tool', {}), '调用 unknown_tool');
  });

  it('createCommanderTools 的四个工具都注册了，派单和续聊调到 toolkit', async () => {
    const calls: unknown[] = [];
    const followups: unknown[] = [];
    const now = new Date().toISOString();
    const tools = createCommanderTools({
      workspaces: [{ id: 'ws-1', name: 'my-agent', path: '/tmp/my-agent' }],
      dispatch: async (input) => {
        calls.push(input);
        return {
          id: 'task-1',
          title: input.title ?? 't',
          goal: input.goal,
          agent: input.agent,
          workspaceId: 'ws-1',
          status: 'queued',
          permission: 'auto',
          worktree: false,
          createdAt: now,
          updatedAt: now,
          events: [],
        };
      },
      followup: async (input) => {
        followups.push(input);
        return {
          id: 'task-2',
          title: '原任务 · 续聊',
          goal: input.message,
          agent: 'xiaohei',
          workspaceId: null,
          parentTaskId: input.taskId,
          status: 'queued',
          permission: 'auto',
          worktree: false,
          createdAt: now,
          updatedAt: now,
          events: [],
        };
      },
      list: async () => [],
      stop: async () => {
        throw new Error('没有任务');
      },
    });
    assert.deepEqual(tools.map((tool) => tool.name), ['commander_dispatch', 'commander_followup', 'commander_tasks', 'commander_stop']);
    const dispatch = tools[0] as unknown as { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError: boolean }> };
    const result = await dispatch.execute('call-1', { goal: '修登录', agent: 'claude', workspace: 'my-agent' });
    assert.equal(result.isError, false);
    assert.match(result.content[0].text, /task-1/);
    assert.deepEqual(calls, [{ goal: '修登录', agent: 'claude', workspace: 'my-agent' }]);
    const followup = tools[1] as unknown as { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError: boolean }> };
    const followed = await followup.execute('call-2', { taskId: 'task-1', message: '再补个单测' });
    assert.equal(followed.isError, false);
    assert.match(followed.content[0].text, /task-2/);
    assert.deepEqual(followups, [{ taskId: 'task-1', message: '再补个单测' }]);
  });

  it('commander_tasks 把任务的改动清单带上', async () => {
    const base = {
      goal: '改一下',
      agent: 'claude' as const,
      workspaceId: null,
      status: 'done' as const,
      permission: 'auto' as const,
      worktree: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      events: [],
    };
    const tools = createCommanderTools({
      workspaces: [],
      dispatch: async () => {
        throw new Error('不该派单');
      },
      followup: async () => {
        throw new Error('不该续聊');
      },
      list: async () => [
        {
          ...base,
          id: 'task-1',
          title: '改两处',
          changes: [
            { file: 'src/a.ts', added: 3, removed: 1 },
            { file: 'src/b.ts', added: 5, removed: 0 },
          ],
        },
        {
          ...base,
          id: 'task-2',
          title: '改很多处',
          changes: Array.from({ length: 8 }, (_, index) => ({ file: `f${index}.ts`, added: 1, removed: 0 })),
        },
      ],
      stop: async () => {
        throw new Error('不该停任务');
      },
    });
    const tasks = tools[2] as unknown as {
      execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError: boolean }>;
    };
    const result = await tasks.execute('call-1', {});
    assert.equal(result.isError, false);
    assert.match(result.content[0].text, /改动：src\/a\.ts \+3 -1、src\/b\.ts \+5 -0/);
    assert.match(result.content[0].text, /改动：f0\.ts \+1 -0、.*等 8 个文件/);
  });

  it('gitChanges 列出改过和新建的文件行数', () =>
    withDir(async (dataDir) => {
      await execFileAsync('git', ['init', '-q'], { cwd: dataDir });
      await execFileAsync('git', ['config', 'user.email', 't@example.com'], { cwd: dataDir });
      await execFileAsync('git', ['config', 'user.name', 't'], { cwd: dataDir });
      await writeFile(path.join(dataDir, 'a.txt'), 'one\ntwo\n', 'utf8');
      await execFileAsync('git', ['add', '.'], { cwd: dataDir });
      await execFileAsync('git', ['commit', '-qm', 'init'], { cwd: dataDir });
      await writeFile(path.join(dataDir, 'a.txt'), 'one\nchanged\nthree\n', 'utf8');
      await writeFile(path.join(dataDir, 'b.txt'), 'new\nfile\n', 'utf8');
      const changes = await gitChanges(dataDir);
      assert.ok(changes);
      const a = changes.find((item) => item.file === 'a.txt');
      assert.deepEqual({ added: a?.added, removed: a?.removed }, { added: 2, removed: 1 });
      const b = changes.find((item) => item.file === 'b.txt');
      assert.deepEqual({ added: b?.added, removed: b?.removed }, { added: 2, removed: 0 });
      // 不是 git 仓库就返回 undefined
      await withDir(async (other) => assert.equal(await gitChanges(other), undefined));
    }));
});

describe('并行派单：同一轮派出的任务都结束后一次性回传', () => {
  it('两个任务都结束、这一轮也收尾后，整批一次回传；同一批只回传一次', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const finished: CommanderTaskView[][] = [];
      const resolvers = new Map<string, (reply: string) => void>();
      const host = fakeHost({
        runXiaohei: async ({ goal, onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          // goal 里带着 BRIEF 路径，从里面把任务 id 认出来。
          const taskId = goal.match(/tasks\/(task-[a-z0-9]+)\/BRIEF\.md/)?.[1] ?? goal;
          const reply = await new Promise<string>((resolve) => resolvers.set(taskId, resolve));
          return { status: 'completed', reply };
        },
        tasksFinished: (tasks) => finished.push(tasks),
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const a = await commander.create({ goal: 'A', agent: 'xiaohei', originSessionId: 'commander', batchId: 'batch-1' });
      const b = await commander.create({ goal: 'B', agent: 'xiaohei', originSessionId: 'commander', batchId: 'batch-1' });
      assert.equal(a.batchId, 'batch-1');
      for (let i = 0; i < 200 && resolvers.size < 2; i++) await sleep(10);
      assert.equal(resolvers.size, 2, '两个任务都应该跑起来了');
      resolvers.get(a.id)!('A 完成');
      await waitFor(commander, a.id, 'done');
      // A 结束了，但 B 还在跑、这一轮也还没收尾：先不回传。
      assert.equal(finished.length, 0);
      commander.closeBatch('batch-1');
      assert.equal(finished.length, 0, '这一轮收尾了，但 B 还在跑');
      resolvers.get(b.id)!('B 完成');
      await waitFor(commander, b.id, 'done');
      assert.equal(finished.length, 1, '整批一次性回传');
      assert.deepEqual(finished[0]!.map((item) => item.id).sort(), [a.id, b.id].sort());
      assert.equal(finished[0]!.find((item) => item.id === a.id)?.result, 'A 完成');
      commander.closeBatch('batch-1');
      assert.equal(finished.length, 1, '同一批只回传一次');
      await commander.close();
    }));

  it('这一轮收尾时任务都已经结束：closeBatch 当场回传；全被停掉就什么都不回传', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const finished: CommanderTaskView[][] = [];
      const host = fakeHost({
        runXiaohei: async ({ onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          await new Promise(() => undefined);
          return { status: 'cancelled' };
        },
        tasksFinished: (tasks) => finished.push(tasks),
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const a = await commander.create({ goal: 'A', agent: 'xiaohei', originSessionId: 'commander', batchId: 'batch-2' });
      await waitFor(commander, a.id, 'running');
      await commander.stop(a.id);
      commander.closeBatch('batch-2');
      assert.equal(finished.length, 0, '全部被用户停掉了，不用回传');
      await commander.close();
    }));

  it('没写 batchId 的老路径：任务结束就单独回传', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const finished: CommanderTaskView[][] = [];
      const host = fakeHost({ tasksFinished: (tasks) => finished.push(tasks) });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '修一下', agent: 'xiaohei', originSessionId: 's-1' });
      await waitFor(commander, task.id, 'done');
      assert.equal(finished.length, 1);
      assert.deepEqual(finished[0]!.map((item) => item.id), [task.id]);
      await commander.close();
    }));
});

describe('里程碑事件：events.jsonl 与 need_user 唤醒', () => {
  it('里程碑带序号和幂等 id，追加写进任务目录的 events.jsonl', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const commander = new Commander({ dataDir, catalog, host: fakeHost() });
      await commander.init();
      const task = await commander.create({ goal: '写里程碑', agent: 'xiaohei' });
      const done = await waitFor(commander, task.id, 'done');
      await commander.flush();
      const logged = await readEventLog(dataDir, task.id);
      assert.ok(logged.length >= 3, '至少记下派单、工具调用、完成');
      assert.deepEqual(logged.map((event) => event.seq), logged.map((_, index) => index + 1));
      for (const event of logged) {
        assert.equal(event.taskId, task.id);
        assert.equal(event.id, `${task.id}:${event.seq}`);
        assert.ok(event.at.length > 0);
        assert.ok(event.level === 'info' || event.level === 'need_user');
        assert.ok(event.text.length > 0);
      }
      assert.equal(new Set(logged.map((event) => event.id)).size, logged.length, '每条里程碑的幂等 id 唯一');
      assert.equal(logged[0]!.text, '已派单');
      assert.equal(logged.at(-1)!.text, '完成');
      // 视图里的时间线和落盘的日志一致
      assert.deepEqual(
        done.events.map((event) => [event.seq, event.id, event.taskId, event.level, event.text]),
        logged.map((event) => [event.seq, event.id, event.taskId, event.level, event.text]),
      );
      await commander.close();
    }));

  it('need_user 里程碑才唤醒指挥官：info 不叫，连续重复只记一条', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const noticed: { task: CommanderTaskView; event: CommanderTaskEvent }[] = [];
      let release: (() => void) | undefined;
      const host = fakeHost({
        runXiaohei: async ({ onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          onEvent({
            type: 'tool.started',
            item: { id: 't-1', kind: 'tool', toolCallId: 'c-1', name: 'bash', timestamp: Date.now(), state: 'running', args: { command: 'npm test' } },
          });
          const approval = { id: 'approval-1', title: '运行命令', detail: 'npm run build', risk: '会改产物目录', state: 'pending' as const };
          onEvent({ type: 'approval.requested', toolCallId: 'c-1', approval });
          // 同一个里程碑连着来两次：只记一条、只叫一次
          onEvent({ type: 'approval.requested', toolCallId: 'c-1', approval });
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return { status: 'completed', reply: '好了' };
        },
        answerApproval: async () => {
          release?.();
        },
        taskNeedsUser: (task, event) => noticed.push({ task, event }),
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '构建一下', agent: 'xiaohei', originSessionId: 'origin-1' });
      await waitFor(commander, task.id, 'gate');
      assert.equal(noticed.length, 1, 'info 里程碑不唤醒，只有 need_user 才唤醒');
      const event = noticed[0]!.event;
      assert.equal(event.level, 'need_user');
      assert.equal(event.taskId, task.id);
      assert.equal(event.id, `${task.id}:${event.seq}`);
      assert.match(event.text, /等你确认：运行命令/);
      assert.equal(noticed[0]!.task.status, 'gate');
      assert.equal(noticed[0]!.task.approval?.title, '运行命令');
      await commander.flush();
      const logged = await readEventLog(dataDir, task.id);
      assert.equal(logged.filter((item) => item.text.includes('等你确认：运行命令')).length, 1, '连续重复只记一条');
      assert.equal(logged.find((item) => item.text.includes('等你确认：运行命令'))?.level, 'need_user');
      assert.equal(logged.find((item) => item.text.includes('运行命令：npm test'))?.level, 'info');
      await commander.answerApproval(task.id, 'approval-1', 'allow');
      await waitFor(commander, task.id, 'done');
      assert.equal(noticed.length, 1, '完成（info）不再唤醒');
      await commander.close();
    }));

  it('先完成先亮：单个任务一结束就推给订阅者，不等同批其他任务', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const resolvers = new Map<string, (reply: string) => void>();
      const host = fakeHost({
        runXiaohei: async ({ goal, onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          const taskId = goal.match(/tasks\/(task-[a-z0-9]+)\/BRIEF\.md/)?.[1] ?? goal;
          const reply = await new Promise<string>((resolve) => resolvers.set(taskId, resolve));
          return { status: 'completed', reply };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const views: CommanderView[] = [];
      commander.subscribe((view) => views.push(view));
      const a = await commander.create({ goal: 'A', agent: 'xiaohei', originSessionId: 'commander', batchId: 'batch-live' });
      const b = await commander.create({ goal: 'B', agent: 'xiaohei', originSessionId: 'commander', batchId: 'batch-live' });
      for (let i = 0; i < 200 && resolvers.size < 2; i++) await sleep(10);
      assert.equal(resolvers.size, 2, '两个任务都跑起来了');
      resolvers.get(a.id)!('A 完成');
      await waitFor(commander, a.id, 'done');
      const latest = views.at(-1)!;
      const aView = latest.tasks.find((item) => item.id === a.id)!;
      const bView = latest.tasks.find((item) => item.id === b.id)!;
      assert.equal(aView.status, 'done', 'A 完成立刻推出去，不等整批');
      assert.ok(aView.endedAt);
      assert.equal(bView.status, 'running');
      assert.equal(bView.endedAt, undefined);
      resolvers.get(b.id)!('B 完成');
      await waitFor(commander, b.id, 'done');
      await commander.close();
    }));

  it('老数据里的里程碑没有序号 / 幂等 id / 级别：加载时按顺序补上', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      await mkdir(path.join(dataDir, 'commander'), { recursive: true });
      await writeFile(
        path.join(dataDir, 'commander', 'tasks.json'),
        JSON.stringify({
          version: 1,
          tasks: [
            {
              id: 'task-old',
              title: '老任务',
              goal: '看看',
              agent: 'xiaohei',
              workspaceId: null,
              status: 'done',
              permission: 'auto',
              worktree: false,
              createdAt: '2026-12-30T10:00:00.000Z',
              updatedAt: '2026-12-30T10:00:00.000Z',
              events: [
                { at: '2026-12-30T10:00:00.000Z', text: '已派单' },
                { at: '2026-12-30T10:01:00.000Z', text: '完成' },
              ],
            },
          ],
        }),
        'utf8',
      );
      const commander = new Commander({ dataDir, catalog, host: fakeHost() });
      await commander.init();
      const task = commander.get('task-old')!;
      assert.deepEqual(
        task.events.map((event) => [event.seq, event.id, event.taskId, event.level, event.text]),
        [
          [1, 'task-old:1', 'task-old', 'info', '已派单'],
          [2, 'task-old:2', 'task-old', 'info', '完成'],
        ],
      );
      await commander.close();
    }));
});

describe('共享上下文：BRIEF.md / RECEIPT.json', () => {
  const baseTask = (patch: Partial<CommanderTaskView> = {}): CommanderTaskView => ({
    id: 'task-aaaa',
    title: '写共享上下文',
    goal: '改 src/desktop/commander.ts，加 BRIEF 落盘',
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceName: 'my-agent',
    status: 'running',
    permission: 'auto',
    worktree: true,
    createdAt: '2026-12-30T10:00:00.000Z',
    updatedAt: '2026-12-30T10:00:00.000Z',
    events: [],
    ...patch,
  });

  /** 从给 worker 的指令里把 BRIEF 路径提出来（任务目录 = BRIEF 所在目录）。 */
  function briefPathFromGoal(goal: string): string {
    const match = goal.match(/：(\S+BRIEF\.md)/);
    assert.ok(match, 'goal 里应该有 BRIEF 路径');
    return match[1]!;
  }

  it('briefText：目标、仓库、权限、worktree、同批并行任务和交付单格式都写上', () => {
    const task = baseTask();
    const sibling = baseTask({ id: 'task-bbbb', title: '改界面', goal: '改 desktop/renderer/src/App.tsx 的样式', agent: 'codex' });
    const text = briefText(
      task,
      { taskDir: '/data/commander/tasks/task-aaaa', cwd: '/repo/.worktrees/aaaa', workspaceName: 'my-agent', workspacePath: '/repo', worktreeBranch: 'commander/aaaa' },
      [sibling],
    );
    assert.match(text, /# 任务简报 · task-aaaa/);
    assert.match(text, /Worker：Claude Code（claude）/);
    assert.match(text, /权限档：auto（自动（改文件直接改、命令先审））/);
    assert.match(text, /仓库：my-agent（\/repo）/);
    assert.match(text, /工作目录：\/repo\/\.worktrees\/aaaa/);
    assert.match(text, /独立 worktree：分支 commander\/aaaa/);
    assert.match(text, /改 src\/desktop\/commander\.ts，加 BRIEF 落盘/);
    assert.match(text, /Codex「改界面」（task-bbbb）：目标摘要：改 desktop\/renderer\/src\/App\.tsx 的样式（涉及文件：desktop\/renderer\/src\/App\.tsx）/);
    assert.match(text, /"summary"/);
    assert.match(text, /\/data\/commander\/tasks\/task-aaaa\/RECEIPT\.json/);
  });

  it('briefText：没有同批任务、没有仓库、只读档时写清楚', () => {
    const task = baseTask({ agent: 'xiaohei', workspaceId: null, workspaceName: undefined, worktree: false, permission: 'readonly' });
    const text = briefText(task, { taskDir: '/data/commander/tasks/task-aaaa', cwd: '/data/commander/scratch' }, []);
    assert.match(text, /仓库：无（scratch 临时目录）/);
    assert.match(text, /这一轮没有同批并行任务/);
    assert.match(text, /当前是只读档/);
    assert.doesNotMatch(text, /独立 worktree/);
  });

  it('workerGoal：先读 BRIEF，原目标照抄，写清交付单和沙箱兜底路径', () => {
    const task = baseTask();
    const goal = workerGoal(task, '/data/commander/tasks/task-aaaa/BRIEF.md', '/repo/.worktrees/aaaa');
    assert.match(goal, /^先读任务简报.*\/data\/commander\/tasks\/task-aaaa\/BRIEF\.md/);
    assert.ok(goal.includes(task.goal), '原目标原样保留');
    assert.match(goal, /\/data\/commander\/tasks\/task-aaaa\/RECEIPT\.json/);
    assert.match(goal, /\.commander-receipt\.json/);
    assert.match(goal, /"changedFiles"/);
  });

  it('parseReceipt：字段归一，坏数据 / 空数据返回 undefined', () => {
    const parsed = parseReceipt(
      JSON.stringify({
        summary: '  改好了  ',
        changedFiles: ['src/a.ts', 3, ''],
        assumptions: '不是数组',
        blocked: ['等接口'],
        artifacts: ['preview/x.html'],
      }),
    );
    assert.deepEqual(parsed, {
      summary: '改好了',
      changedFiles: ['src/a.ts'],
      assumptions: [],
      blocked: ['等接口'],
      artifacts: ['preview/x.html'],
    });
    assert.equal(parseReceipt('{坏'), undefined);
    assert.equal(parseReceipt('[]'), undefined);
    assert.equal(parseReceipt('{"summary":"","changedFiles":[]}'), undefined);
  });

  it('起跑前把 BRIEF.md 写到任务目录，worker 收到的指令带 BRIEF 路径', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const repo = path.join(dataDir, 'repo');
      await mkdir(repo, { recursive: true });
      const workspace = await catalog.addWorkspace(repo);
      let seenGoal = '';
      const host = fakeHost({
        runXiaohei: async ({ goal, onEvent }) => {
          seenGoal = goal;
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          return { status: 'completed', reply: '好了' };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '修一下登录', agent: 'xiaohei', workspaceId: workspace.id });
      const done = await waitFor(commander, task.id, 'done');
      const briefPath = path.join(dataDir, 'commander', 'tasks', task.id, 'BRIEF.md');
      const brief = await readFile(briefPath, 'utf8');
      assert.match(brief, /修一下登录/);
      assert.ok(brief.includes(`仓库：${workspace.name}（${workspace.path}）`), 'BRIEF 里写仓库名和路径');
      assert.match(brief, /权限档：auto（自动（改文件直接改、命令先审））/);
      assert.ok(seenGoal.includes(briefPath), '给 worker 的指令里带 BRIEF 路径');
      assert.ok(seenGoal.includes(path.join(dataDir, 'commander', 'tasks', task.id, 'RECEIPT.json')), '指令里带交付单路径');
      assert.equal(done.goal, '修一下登录', '任务上存的目标还是原文');
      await commander.close();
    }));

  it('任务结束时读 RECEIPT.json 挂到任务上，回传里带着交付单，重开还在', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const finished: CommanderTaskView[][] = [];
      const receipt = {
        summary: '落了 BRIEF 和 RECEIPT',
        changedFiles: ['src/desktop/commander.ts'],
        assumptions: ['只读任务不用写'],
        blocked: [],
        artifacts: ['preview/x.html'],
      };
      const host = fakeHost({
        runXiaohei: async ({ goal, onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          const receiptPath = path.join(path.dirname(briefPathFromGoal(goal)), 'RECEIPT.json');
          await writeFile(receiptPath, JSON.stringify(receipt), 'utf8');
          return { status: 'completed', reply: '改完啦' };
        },
        tasksFinished: (tasks) => finished.push(tasks),
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '写共享上下文', agent: 'xiaohei', originSessionId: 's-1' });
      const done = await waitFor(commander, task.id, 'done');
      assert.deepEqual(done.receipt, receipt);
      assert.equal(finished.length, 1);
      assert.deepEqual(finished[0]![0]!.receipt, receipt, '回传的任务带交付单');
      await commander.flush();
      const again = new Commander({ dataDir, catalog, host });
      await again.init();
      assert.deepEqual(again.get(task.id)?.receipt, receipt, '落盘重开还在');
      await commander.close();
    }));

  it('沙箱只能写工作目录时：读走 .commander-receipt.json 挪进任务目录，git 改动里不留脏文件', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const repo = path.join(dataDir, 'repo');
      await mkdir(repo, { recursive: true });
      await execFileAsync('git', ['init', '-q'], { cwd: repo });
      await execFileAsync('git', ['config', 'user.email', 't@example.com'], { cwd: repo });
      await execFileAsync('git', ['config', 'user.name', 't'], { cwd: repo });
      await writeFile(path.join(repo, 'a.txt'), 'one\n', 'utf8');
      await execFileAsync('git', ['add', '.'], { cwd: repo });
      await execFileAsync('git', ['commit', '-qm', 'init'], { cwd: repo });
      const workspace = await catalog.addWorkspace(repo);
      const host = fakeHost({
        runXiaohei: async ({ onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          await writeFile(path.join(repo, '.commander-receipt.json'), JSON.stringify({ summary: '走兜底路径', changedFiles: ['a.txt'] }), 'utf8');
          await writeFile(path.join(repo, 'a.txt'), 'one\ntwo\n', 'utf8');
          return { status: 'completed', reply: '好了' };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '改 a.txt', agent: 'xiaohei', workspaceId: workspace.id });
      const done = await waitFor(commander, task.id, 'done');
      assert.deepEqual(done.receipt, { summary: '走兜底路径', changedFiles: ['a.txt'], assumptions: [], blocked: [], artifacts: [] });
      assert.equal(existsSync(path.join(repo, '.commander-receipt.json')), false, '工作目录里的兜底文件要删掉');
      assert.equal(existsSync(path.join(dataDir, 'commander', 'tasks', task.id, 'RECEIPT.json')), true, '挪进了任务目录');
      assert.deepEqual(done.changes?.map((change) => change.file), ['a.txt'], 'git 改动里不含兜底文件');
      await commander.close();
    }));

  it('RECEIPT.json 坏了：不用它，记一条进度，回传里用 git 改动兜底', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const host = fakeHost({
        runXiaohei: async ({ goal, onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          await writeFile(path.join(path.dirname(briefPathFromGoal(goal)), 'RECEIPT.json'), '{不是 JSON', 'utf8');
          return { status: 'completed', reply: '好了' };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '写点东西', agent: 'xiaohei' });
      const done = await waitFor(commander, task.id, 'done');
      assert.equal(done.receipt, undefined);
      assert.ok(done.events.some((event) => event.text.includes('RECEIPT.json 格式不对')), '进度里能看到交付单格式不对');
      await commander.close();
    }));

  it('同批并行任务：后派的补进先跑任务的 BRIEF，后来者也能看到前面的', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      let release: (() => void) | undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const host = fakeHost({
        runXiaohei: async ({ onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          await hold;
          return { status: 'completed', reply: '好了' };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const a = await commander.create({ goal: '改 src/a.ts', title: '任务甲', agent: 'xiaohei', batchId: 'batch-1' });
      const b = await commander.create({ goal: '改 src/b.ts', title: '任务乙', agent: 'xiaohei', batchId: 'batch-1' });
      await waitFor(commander, a.id, 'running');
      await waitFor(commander, b.id, 'running');
      // 状态先变 running，BRIEF 紧接着才写、同批列表还会补一遍：等两份都落盘且对得上再断言。
      const briefOf = (taskId: string) => path.join(dataDir, 'commander', 'tasks', taskId, 'BRIEF.md');
      let briefA = '';
      let briefB = '';
      for (let i = 0; i < 200; i++) {
        briefA = await readFile(briefOf(a.id), 'utf8').catch(() => '');
        briefB = await readFile(briefOf(b.id), 'utf8').catch(() => '');
        if (briefA.includes(b.id) && briefB.includes(a.id)) break;
        await sleep(10);
      }
      assert.ok(briefA.includes(`（${b.id}）：目标摘要：改 src/b.ts（涉及文件：src/b.ts）`), '先跑的 BRIEF 补上了后派的同批任务');
      assert.ok(briefB.includes(`（${a.id}）：目标摘要：改 src/a.ts（涉及文件：src/a.ts）`), '后来者的 BRIEF 看得到先跑的');
      assert.doesNotMatch(briefA, /这一轮没有同批并行任务/);
      release?.();
      await waitFor(commander, a.id, 'done');
      await waitFor(commander, b.id, 'done');
      await commander.close();
    }));
});

describe('续聊 resume / commander_followup', () => {
  async function withFakeClis(check: (env: NodeJS.ProcessEnv, dataDir: string) => void | Promise<void>): Promise<void> {
    await withDir(async (dataDir) => {
      const bin = path.join(dataDir, 'bin');
      await mkdir(bin, { recursive: true });
      for (const name of ['claude', 'codex']) await writeFile(path.join(bin, name), '#!/bin/sh\n', { mode: 0o755 });
      await check({ HOME: dataDir, PATH: bin }, dataDir);
    });
  }

  it('两个外部 CLI 续聊的 resume 参数位置正确，权限档照传', async () => {
    await withFakeClis((env, dataDir) => {
      const claude = cliSpec('claude', 'auto', '接着改', dataDir, env, 'sess-c')!;
      const claudeResume = claude.args.indexOf('--resume');
      assert.ok(claudeResume >= 0 && claudeResume < claude.args.indexOf('--output-format'));
      assert.equal(claude.args[claudeResume + 1], 'sess-c');
      assert.equal(claude.args[0], '-p');
      assert.equal(claude.args[1], '接着改');
      assert.ok(claude.args.includes('--permission-mode') && claude.args.includes('acceptEdits'));
      assert.ok(cliSpec('claude', 'full', 'x', dataDir, env, 'sess-c')!.args.includes('--dangerously-skip-permissions'));

      const codex = cliSpec('codex', 'auto', '接着改', dataDir, env, 'sess-x')!;
      const execAt = codex.args.indexOf('exec');
      const resumeAt = codex.args.indexOf('resume');
      assert.ok(execAt >= 0 && resumeAt === execAt + 1, 'codex 续聊是 exec resume');
      // -C / -s 要放在 exec 前面（codex 的 resume 子命令不认这两个）
      const cAt = codex.args.indexOf('-C');
      const sAt = codex.args.indexOf('-s');
      assert.ok(cAt >= 0 && cAt < execAt && codex.args[cAt + 1] === dataDir);
      assert.ok(sAt >= 0 && sAt < execAt && codex.args[sAt + 1] === 'workspace-write');
      assert.ok(codex.args.includes('--skip-git-repo-check') && codex.args.includes('--json'));
      assert.equal(codex.args.at(-2), 'sess-x');
      assert.equal(codex.args.at(-1), '接着改');
      const codexFull = cliSpec('codex', 'full', 'x', dataDir, env, 'sess-x')!;
      assert.ok(codexFull.args.includes('--dangerously-bypass-approvals-and-sandbox'));
      assert.ok(codexFull.args.indexOf('--dangerously-bypass-approvals-and-sandbox') < codexFull.args.indexOf('exec'));
      assert.ok(cliSpec('codex', 'readonly', 'x', dataDir, env, 'sess-x')!.args.includes('read-only'));
      assert.ok(cliSpec('codex', 'auto', '接着改', dataDir, env, 'sess-x')!.args.includes('approval_policy="never"'));
    });
  });

  it('小黑续聊复用原会话再跑一轮，新任务挂 parentTaskId', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const calls: { sessionId: string; goal: string }[] = [];
      const host = fakeHost({
        runXiaohei: async ({ sessionId, goal, onEvent }) => {
          calls.push({ sessionId, goal });
          onEvent({ type: 'run.started', runId: `run-${calls.length}`, sessionId });
          return { status: 'completed', reply: `第 ${calls.length} 轮完成` };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const parent = await commander.create({ goal: '修登录页', agent: 'xiaohei' });
      const doneParent = await waitFor(commander, parent.id, 'done');
      assert.ok(doneParent.sessionId);
      // 老任务的会话可能还绑着 flash：续聊前改绑 auto，避免计费额度用完 402。
      await catalog.setSessionModel(doneParent.sessionId!, 'magpie/auto/deepseek-v4.1-flash');
      const followup = await commander.followup({ taskId: parent.id, message: '再补一个边界用例', originSessionId: 'origin-1' });
      assert.equal(followup.parentTaskId, parent.id);
      assert.equal(followup.agent, 'xiaohei');
      assert.equal(followup.goal, '再补一个边界用例');
      assert.equal(followup.sessionId, doneParent.sessionId, '新任务一开始就挂着原会话');
      const done = await waitFor(commander, followup.id, 'done');
      assert.equal(done.result, '第 2 轮完成');
      assert.equal(done.sessionId, doneParent.sessionId);
      assert.equal(calls.length, 2);
      assert.equal(calls[1]!.sessionId, doneParent.sessionId, '续聊用的是同一个会话');
      assert.equal(calls[1]!.goal, '再补一个边界用例', '续聊直接把 message 发过去，不再包 BRIEF');
      assert.equal((await catalog.listSessions()).length, 1, '没有另开新会话');
      assert.equal((await catalog.getSession(doneParent.sessionId!))?.modelId, XIAOHEI_TASK_MODEL, '续聊把老会话改绑 auto');
      await commander.close();
    }));

  it('小黑续聊接不上且还没干活：自动回退新会话；已经开始干活后失败就不重试', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const calls: { sessionId: string; goal: string }[] = [];
      const host = fakeHost({
        runXiaohei: async ({ sessionId, goal, onEvent }) => {
          calls.push({ sessionId, goal });
          onEvent({ type: 'run.started', runId: `run-${calls.length}`, sessionId });
          if (calls.length === 1) return { status: 'completed', reply: '第一轮好了' };
          if (calls.length === 2) return { status: 'failed', error: '会话坏了' };
          if (calls.length === 4) {
            onEvent({ type: 'tool.started', item: { id: 't-1', kind: 'tool', toolCallId: 'c-1', name: 'read', timestamp: Date.now(), state: 'running', args: { path: 'a.ts' } } });
            return { status: 'failed', error: '做到一半失败了' };
          }
          return { status: 'completed', reply: '新会话接上了' };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const parent = await commander.create({ goal: '先做第一版', agent: 'xiaohei' });
      const doneParent = await waitFor(commander, parent.id, 'done');

      const recovered = await commander.followup({ taskId: parent.id, message: '接着改' });
      const doneRecovered = await waitFor(commander, recovered.id, 'done');
      assert.equal(doneRecovered.result, '新会话接上了');
      assert.equal(calls.length, 3);
      assert.equal(calls[1]!.sessionId, doneParent.sessionId);
      assert.notEqual(calls[2]!.sessionId, doneParent.sessionId, '回退到新会话');
      assert.equal(doneRecovered.sessionId, calls[2]!.sessionId);
      assert.ok(doneRecovered.events.some((event) => event.text.includes('续聊失败，改开新会话继续')));

      // 第二次续聊接到新会话上：已经开始调用工具后失败，不重试新会话
      const second = await commander.followup({ taskId: recovered.id, message: '再改一点' });
      assert.equal(second.sessionId, doneRecovered.sessionId, '顺着续聊链接到回退后的新会话');
      const failed = await waitFor(commander, second.id, 'failed');
      assert.equal(failed.error, '做到一半失败了');
      assert.equal(calls.length, 4, '已经开始干活后失败，不再另起新会话重试');
      await commander.close();
    }));

  it('同一个任务的续聊排队串行：前一个结束才起下一个', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const started: string[] = [];
      const pending = new Map<string, (reply: string) => void>();
      let count = 0;
      const host = fakeHost({
        runXiaohei: async ({ sessionId, goal, onEvent }) => {
          const index = count++;
          onEvent({ type: 'run.started', runId: `run-${index}`, sessionId });
          if (index === 0) return { status: 'completed', reply: '父任务好了' };
          started.push(goal);
          const reply = await new Promise<string>((resolve) => pending.set(goal, resolve));
          return { status: 'completed', reply };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const parent = await commander.create({ goal: '先做这个', agent: 'xiaohei' });
      const doneParent = await waitFor(commander, parent.id, 'done');

      const first = await commander.followup({ taskId: parent.id, message: '第一步' });
      const second = await commander.followup({ taskId: parent.id, message: '第二步' });
      for (let i = 0; i < 200 && pending.size < 1; i++) await sleep(10);
      assert.deepEqual(started, ['第一步']);
      assert.equal(commander.get(second.id)?.status, 'queued', '第二个续聊排队等着');

      pending.get('第一步')!('第一步好了');
      await waitFor(commander, first.id, 'done');
      for (let i = 0; i < 200 && pending.size < 2; i++) await sleep(10);
      assert.deepEqual(started, ['第一步', '第二步']);

      // 对续聊任务再续聊：还是同一条链（根任务），排在当前队尾，会话也沿用原会话
      const third = await commander.followup({ taskId: first.id, message: '第三步' });
      assert.equal(third.parentTaskId, first.id);
      assert.equal(third.sessionId, doneParent.sessionId);
      await sleep(30);
      assert.deepEqual(started, ['第一步', '第二步'], '第三步要等第二步结束');
      assert.equal(commander.get(third.id)?.status, 'queued');

      pending.get('第二步')!('第二步好了');
      const doneSecond = await waitFor(commander, second.id, 'done');
      assert.equal(doneSecond.result, '第二步好了');
      for (let i = 0; i < 200 && pending.size < 3; i++) await sleep(10);
      assert.deepEqual(started, ['第一步', '第二步', '第三步']);
      pending.get('第三步')!('第三步好了');
      const doneThird = await waitFor(commander, third.id, 'done');
      assert.equal(doneThird.result, '第三步好了');
      assert.equal(doneThird.sessionId, doneParent.sessionId);
      await commander.close();
    }));

  it('续聊校验：任务不存在、内容为空、任务还在跑都拒绝', () =>
    withDir(async (dataDir) => {
      const host = fakeHost({
        runXiaohei: async ({ onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          await new Promise(() => undefined);
          return { status: 'cancelled' };
        },
      });
      const commander = new Commander({ dataDir, catalog: new CatalogStore(dataDir), host });
      await commander.init();
      await assert.rejects(commander.followup({ taskId: 'task-nope', message: 'x' }), /任务不存在/);
      const running = await commander.create({ goal: '慢慢做', agent: 'xiaohei' });
      await waitFor(commander, running.id, 'running');
      await assert.rejects(commander.followup({ taskId: running.id, message: '接着聊' }), /任务还在跑/);
      await commander.stop(running.id);
      await assert.rejects(commander.followup({ taskId: running.id, message: '   ' }), /续聊内容不能为空/);
      await commander.close();
    }));

  it('claude 续聊带 --resume 原会话，权限档照传', () =>
    withDir(async (dataDir) => {
      const bin = path.join(dataDir, 'bin');
      await mkdir(bin, { recursive: true });
      const log = path.join(dataDir, 'claude-args.log');
      await writeFile(
        path.join(bin, 'claude'),
        [
          '#!/bin/sh',
          `echo "$@" | tr '\\n' ' ' >> "${log}"; echo >> "${log}"`,
          `echo '{"type":"system","subtype":"init","session_id":"sess-1"}'`,
          `echo '{"type":"result","result":"改好了","is_error":false}'`,
        ].join('\n'),
        { mode: 0o755 },
      );
      const env: NodeJS.ProcessEnv = { HOME: dataDir, PATH: bin };
      const commander = new Commander({ dataDir, catalog: new CatalogStore(dataDir), host: fakeHost(), env });
      await commander.init();
      const parent = await commander.create({ goal: '修一下', agent: 'claude', permission: 'auto' });
      const doneParent = await waitFor(commander, parent.id, 'done');
      assert.equal(doneParent.externalSessionId, 'sess-1');
      const followup = await commander.followup({ taskId: parent.id, message: '再补一处' });
      assert.equal(followup.parentTaskId, parent.id);
      assert.equal(followup.externalSessionId, 'sess-1');
      const done = await waitFor(commander, followup.id, 'done');
      assert.equal(done.result, '改好了');
      assert.equal(done.externalSessionId, 'sess-1');
      const lines = (await readFile(log, 'utf8')).trim().split('\n');
      assert.equal(lines.length, 2);
      assert.ok(!lines[0]!.includes('--resume'));
      assert.ok(lines[1]!.includes('--resume sess-1'));
      assert.ok(lines[1]!.includes('再补一处'));
      assert.ok(lines[1]!.includes('--permission-mode acceptEdits'));
      await commander.close();
    }));

  it('外部 CLI 续聊 resume 失败且还没干活：自动回退新会话', () =>
    withDir(async (dataDir) => {
      const bin = path.join(dataDir, 'bin');
      await mkdir(bin, { recursive: true });
      const log = path.join(dataDir, 'claude-args.log');
      const counter = path.join(dataDir, 'counter');
      const script = [
        '#!/bin/sh',
        `echo "$@" | tr '\\n' ' ' >> "${log}"; echo >> "${log}"`,
        'case "$*" in',
        `  *--resume*) echo '{"type":"result","result":"没有这个会话","is_error":true}'; exit 1 ;;`,
        'esac',
        `count=$(cat "${counter}" 2>/dev/null || echo 0)`,
        'count=$((count+1))',
        `echo "$count" > "${counter}"`,
        `printf '{"type":"system","subtype":"init","session_id":"sess-%s"}\\n' "$count"`,
        `echo '{"type":"result","result":"新会话好了","is_error":false}'`,
      ].join('\n');
      await writeFile(path.join(bin, 'claude'), script, { mode: 0o755 });
      const env: NodeJS.ProcessEnv = { HOME: dataDir, PATH: bin };
      const commander = new Commander({ dataDir, catalog: new CatalogStore(dataDir), host: fakeHost(), env });
      await commander.init();
      const parent = await commander.create({ goal: '先做第一版', agent: 'claude' });
      const doneParent = await waitFor(commander, parent.id, 'done');
      assert.equal(doneParent.externalSessionId, 'sess-1');
      const followup = await commander.followup({ taskId: parent.id, message: '接着改' });
      const done = await waitFor(commander, followup.id, 'done');
      assert.equal(done.result, '新会话好了');
      assert.equal(done.externalSessionId, 'sess-2', '回退后记的是新会话 id');
      const lines = (await readFile(log, 'utf8')).trim().split('\n');
      assert.equal(lines.length, 3, 'resume 失败后重试了一次新会话');
      assert.ok(lines[0]!.includes('先做第一版') && !lines[0]!.includes('--resume'));
      assert.ok(lines[1]!.includes('--resume sess-1') && lines[1]!.includes('接着改'));
      assert.ok(lines[2]!.includes('接着改') && !lines[2]!.includes('--resume'));
      assert.ok(done.events.some((event) => event.text.includes('续聊失败，改开新会话继续')));
      await commander.close();
    }));

  it('外部 CLI 续聊已经开始输出后失败：不重试新会话，直接记失败', () =>
    withDir(async (dataDir) => {
      const bin = path.join(dataDir, 'bin');
      await mkdir(bin, { recursive: true });
      const log = path.join(dataDir, 'claude-args.log');
      const script = [
        '#!/bin/sh',
        `echo "$@" | tr '\\n' ' ' >> "${log}"; echo >> "${log}"`,
        'case "$*" in',
        '  *--resume*)',
        `    echo '{"type":"system","subtype":"init","session_id":"sess-1"}'`,
        `    echo '{"type":"assistant","message":{"content":[{"type":"text","text":"我接着改……"}]}}'`,
        `    echo '{"type":"result","result":"改到一半失败了","is_error":true}'`,
        '    exit 1 ;;',
        'esac',
        `echo '{"type":"system","subtype":"init","session_id":"sess-1"}'`,
        `echo '{"type":"result","result":"第一版好了","is_error":false}'`,
      ].join('\n');
      await writeFile(path.join(bin, 'claude'), script, { mode: 0o755 });
      const env: NodeJS.ProcessEnv = { HOME: dataDir, PATH: bin };
      const commander = new Commander({ dataDir, catalog: new CatalogStore(dataDir), host: fakeHost(), env });
      await commander.init();
      const parent = await commander.create({ goal: '先做第一版', agent: 'claude' });
      const doneParent = await waitFor(commander, parent.id, 'done');
      assert.equal(doneParent.externalSessionId, 'sess-1');
      const followup = await commander.followup({ taskId: parent.id, message: '接着改' });
      const failed = await waitFor(commander, followup.id, 'failed');
      assert.equal(failed.error, '改到一半失败了');
      const lines = (await readFile(log, 'utf8')).trim().split('\n');
      assert.equal(lines.length, 2, '已经开始干活后失败，不再另起新会话重试');
      assert.ok(lines[1]!.includes('--resume sess-1'));
      await commander.close();
    }));
});

describe('worktree 隔离与合回', () => {
  async function makeRepo(dir: string, files: Record<string, string> = { 'a.txt': 'base\n' }): Promise<string> {
    await mkdir(dir, { recursive: true });
    await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.name', 'tester'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir });
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), content, 'utf8');
    }
    await execFileAsync('git', ['add', '-A'], { cwd: dir });
    await execFileAsync('git', ['commit', '-qm', 'init'], { cwd: dir });
    return (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' })).stdout.trim();
  }

  async function gitOut(dir: string, args: string[]): Promise<string> {
    return (await execFileAsync('git', args, { cwd: dir, encoding: 'utf8' })).stdout.trim();
  }

  it('同一仓库有并发写任务时，后起的写任务自动 worktree；只读任务不开', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const repo = path.join(dataDir, 'repo');
      const baseSha = await makeRepo(repo);
      const workspace = await catalog.addWorkspace(repo);
      const resolvers = new Map<string, () => void>();
      const host = fakeHost({
        runXiaohei: async ({ goal, permission, onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          if (permission === 'readonly') return { status: 'completed', reply: '看完了' };
          const taskId = goal.match(/tasks\/(task-[a-z0-9]+)\/BRIEF\.md/)?.[1];
          if (taskId) await new Promise<void>((resolve) => resolvers.set(taskId, resolve));
          return { status: 'completed', reply: '改好了' };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const first = await commander.create({ goal: '写第一个', agent: 'xiaohei', workspaceId: workspace.id });
      assert.equal(first.worktree, false, '只有一个写任务时不用隔离');
      await waitFor(commander, first.id, 'running');
      const second = await commander.create({ goal: '写第二个', agent: 'xiaohei', workspaceId: workspace.id });
      assert.equal(second.worktree, true, '同仓库有并发写任务，后起的自动 worktree');
      await waitFor(commander, second.id, 'running');
      const readonly = await commander.create({ goal: '只读看看', agent: 'xiaohei', workspaceId: workspace.id, permission: 'readonly' });
      assert.equal(readonly.worktree, false, '只读任务不开 worktree');
      await waitFor(commander, readonly.id, 'done');
      const third = await commander.create({ goal: '写第三个', agent: 'xiaohei', workspaceId: workspace.id });
      assert.equal(third.worktree, true, '后起的写任务都隔离');
      await waitFor(commander, third.id, 'running');
      for (let i = 0; i < 200 && resolvers.size < 3; i++) await sleep(10);
      assert.equal(resolvers.size, 3, '三个写任务都跑起来了');
      for (const resolve of resolvers.values()) resolve();
      const doneSecond = await waitFor(commander, second.id, 'done');
      await waitFor(commander, third.id, 'done');
      await waitFor(commander, first.id, 'done');
      assert.equal(doneSecond.worktreeBranch, `commander/${second.id.replace(/^task-/, '').slice(0, 8)}`);
      assert.equal(doneSecond.worktreeBaseSha, baseSha);
      assert.equal(doneSecond.worktreeBaseBranch, 'main');
      assert.ok(doneSecond.worktreeDir?.endsWith(path.join('.worktrees', second.id.replace(/^task-/, '').slice(0, 8))));
      assert.equal(doneSecond.merge?.status, 'merged', '没改动的 worktree 任务完成后自动标成已合回');
      assert.match(doneSecond.merge?.summary ?? '', /^已合回 main（没有新改动）/);
      assert.equal(first.worktreeBranch, undefined, '没隔离的任务不记 worktree 字段');
      await commander.close();
    }));

  it('只读侦察不开 worktree（即使同仓库有并发写任务）', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const repo = path.join(dataDir, 'repo');
      await makeRepo(repo);
      const workspace = await catalog.addWorkspace(repo);
      const bin = path.join(dataDir, 'bin');
      await mkdir(bin, { recursive: true });
      await writeFile(
        path.join(bin, 'claude'),
        [
          '#!/bin/sh',
          `echo '{"type":"system","subtype":"init","session_id":"s-claude"}'`,
          `echo '{"type":"result","result":"查到了","is_error":false}'`,
        ].join('\n'),
        { mode: 0o755 },
      );
      const host = fakeHost({
        runXiaohei: async ({ onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          await new Promise(() => undefined);
          return { status: 'cancelled' };
        },
      });
      const commander = new Commander({ dataDir, catalog, host, env: { HOME: dataDir, PATH: bin } });
      await commander.init();
      const writer = await commander.create({ goal: '写点东西', agent: 'xiaohei', workspaceId: workspace.id });
      await waitFor(commander, writer.id, 'running');
      const scout = await commander.create({ goal: '查一下', agent: 'claude', workspaceId: workspace.id, permission: 'readonly' });
      assert.equal(scout.worktree, false);
      const done = await waitFor(commander, scout.id, 'done');
      assert.equal(done.result, '查到了');
      assert.equal(done.worktreeBranch, undefined);
      await commander.stop(writer.id);
      await commander.close();
    }));

  it('worktree 任务记录分支 / baseSha / 目录，完成后自动合回：主仓库干净时直接 merge 并自动提交改动', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const repo = path.join(dataDir, 'repo');
      const baseSha = await makeRepo(repo);
      const workspace = await catalog.addWorkspace(repo);
      const host = fakeHost({
        runXiaohei: async ({ goal, workspace: cwdWorkspace, onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          if (cwdWorkspace) {
            const name = goal.includes('再补一个文件') ? 'followup.txt' : 'worktree-note.txt';
            await writeFile(path.join(cwdWorkspace.path, name), `${name}\n`, 'utf8');
          }
          return { status: 'completed', reply: '写好了' };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '写个文件', agent: 'xiaohei', workspaceId: workspace.id, worktree: true });
      const done = await waitFor(commander, task.id, 'done');
      const short = task.id.replace(/^task-/, '').slice(0, 8);
      assert.equal(done.worktreeBranch, `commander/${short}`);
      assert.equal(done.worktreeBaseSha, baseSha);
      assert.equal(done.worktreeBaseBranch, 'main');
      assert.equal(done.worktreeDir, path.join(workspace.path, '.worktrees', short));
      assert.ok(existsSync(path.join(workspace.path, '.worktrees', short, 'worktree-note.txt')));
      assert.ok(done.changes?.some((change) => change.file === 'worktree-note.txt'));
      // 完成后自动合回：worktree 里的改动自动提交到分支并 merge 进 main
      assert.equal(done.merge?.status, 'merged');
      assert.match(done.merge?.summary ?? '', /^已合回 main（/);
      assert.ok(done.merge?.commit && /^[0-9a-f]{40}$/.test(done.merge.commit));
      assert.equal(await readFile(path.join(repo, 'worktree-note.txt'), 'utf8'), 'worktree-note.txt\n');
      assert.equal(await gitOut(repo, ['status', '--porcelain']), '');
      assert.ok((await gitOut(repo, ['ls-files', 'worktree-note.txt'])).includes('worktree-note.txt'));
      // 再手合一次是幂等的
      const again = await commander.merge(done.id);
      assert.equal(again.merge?.status, 'merged');
      // 续聊沿用同一个 worktree；续聊任务完成后也自动合回
      const followup = await commander.followup({ taskId: done.id, message: '再补一个文件' });
      assert.equal(followup.worktree, true);
      assert.equal(followup.worktreeBranch, done.worktreeBranch);
      assert.equal(followup.worktreeBaseSha, baseSha);
      assert.equal(followup.worktreeDir, done.worktreeDir);
      const doneFollowup = await waitFor(commander, followup.id, 'done');
      assert.equal(doneFollowup.merge?.status, 'merged');
      assert.equal(await readFile(path.join(repo, 'followup.txt'), 'utf8'), 'followup.txt\n');
      assert.equal(await gitOut(repo, ['status', '--porcelain']), '');
      await commander.close();
    }));

  it('主仓库有未提交改动但不重叠：自动 apply 到主仓库工作区（不提交），不碰用户正在改的文件', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const repo = path.join(dataDir, 'repo');
      const baseSha = await makeRepo(repo, { 'a.txt': 'base a\n', 'b.txt': 'base b\n' });
      const workspace = await catalog.addWorkspace(repo);
      const host = fakeHost({
        runXiaohei: async ({ workspace: cwdWorkspace, onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          if (cwdWorkspace) {
            await writeFile(path.join(cwdWorkspace.path, 'a.txt'), 'worktree a\n', 'utf8');
            await writeFile(path.join(cwdWorkspace.path, 'note.txt'), 'from worktree\n', 'utf8');
          }
          // 主仓库里用户正在改另一个文件（未提交）
          await writeFile(path.join(repo, 'b.txt'), 'wip b\n', 'utf8');
          return { status: 'completed', reply: '写好了' };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '改文件', agent: 'xiaohei', workspaceId: workspace.id, worktree: true });
      const done = await waitFor(commander, task.id, 'done');
      assert.equal(done.merge?.status, 'merged');
      assert.equal(done.merge?.summary, '已合回 main 工作区（未提交）');
      assert.equal(done.merge?.commit, undefined, 'apply 到工作区没有合并提交');
      // 主仓库工作区：worktree 的改动已经在了，用户自己的改动没被动，也没有产生提交
      assert.equal(await readFile(path.join(repo, 'a.txt'), 'utf8'), 'worktree a\n');
      assert.equal(await readFile(path.join(repo, 'note.txt'), 'utf8'), 'from worktree\n');
      assert.equal(await readFile(path.join(repo, 'b.txt'), 'utf8'), 'wip b\n');
      assert.equal(await gitOut(repo, ['rev-parse', 'HEAD']), baseSha, '工作区 apply 不产生提交');
      const status = await gitOut(repo, ['status', '--porcelain']);
      assert.match(status, /M a\.txt/);
      assert.match(status, /M b\.txt/);
      assert.match(status, /\?\? note\.txt/);
      await commander.close();
    }));

  it('主仓库有未提交改动且和 worktree 改的文件重叠：留待合回并标出冲突文件，手动合回还能用', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const repo = path.join(dataDir, 'repo');
      await makeRepo(repo, { 'a.txt': 'base\n', 'b.txt': 'base b\n' });
      const workspace = await catalog.addWorkspace(repo);
      const host = fakeHost({
        runXiaohei: async ({ workspace: cwdWorkspace, onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          if (cwdWorkspace) {
            await writeFile(path.join(cwdWorkspace.path, 'a.txt'), 'worktree a\n', 'utf8');
            await writeFile(path.join(cwdWorkspace.path, 'note.txt'), 'from worktree\n', 'utf8');
          }
          await writeFile(path.join(repo, 'a.txt'), 'main wip\n', 'utf8');
          return { status: 'completed', reply: '改好了' };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '改 a.txt', agent: 'xiaohei', workspaceId: workspace.id, worktree: true });
      const done = await waitFor(commander, task.id, 'done');
      assert.equal(done.merge?.status, 'pending');
      assert.deepEqual(done.merge?.conflicts, ['a.txt']);
      assert.match(done.merge?.summary ?? '', /重叠.*a\.txt/);
      assert.ok(done.events.some((event) => event.level === 'info' && event.text.includes('自动合回先跳过')));
      // 主仓库工作区没被动过
      assert.equal(await readFile(path.join(repo, 'a.txt'), 'utf8'), 'main wip\n');
      assert.equal(existsSync(path.join(repo, 'note.txt')), false);
      // worktree 的改动已经提交到分支，不会丢
      assert.equal(await gitOut(repo, ['show', `${done.worktreeBranch}:a.txt`]), 'worktree a');
      // 原来的手动合回保留：主仓库还脏时拒绝并提示具体文件
      await assert.rejects(() => commander.merge(done.id), /主仓库有未提交改动.*a\.txt/);
      // 把主仓库的未提交改动收掉，手动合回就能成功
      await execFileAsync('git', ['checkout', '--', 'a.txt'], { cwd: repo });
      const merged = await commander.merge(done.id);
      assert.equal(merged.merge?.status, 'merged');
      assert.match(merged.merge?.summary ?? '', /^已合回 main（/);
      assert.equal(await readFile(path.join(repo, 'a.txt'), 'utf8'), 'worktree a\n');
      assert.equal(await readFile(path.join(repo, 'note.txt'), 'utf8'), 'from worktree\n');
      assert.equal(await gitOut(repo, ['status', '--porcelain']), '');
      await commander.close();
    }));

  it('自动合回有冲突：标冲突并列出冲突文件，主仓库保持干净不自动解决', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const repo = path.join(dataDir, 'repo');
      await makeRepo(repo, { 'a.txt': 'base\n' });
      const workspace = await catalog.addWorkspace(repo);
      const host = fakeHost({
        runXiaohei: async ({ workspace: cwdWorkspace, onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          if (cwdWorkspace) await writeFile(path.join(cwdWorkspace.path, 'a.txt'), 'worktree\n', 'utf8');
          // 任务跑的同时主仓库已经提交了一份冲突改动
          await writeFile(path.join(repo, 'a.txt'), 'main\n', 'utf8');
          await execFileAsync('git', ['add', 'a.txt'], { cwd: repo });
          await execFileAsync('git', ['commit', '-qm', 'main side'], { cwd: repo });
          return { status: 'completed', reply: '改了 a.txt' };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '改 a.txt', agent: 'xiaohei', workspaceId: workspace.id, worktree: true });
      const done = await waitFor(commander, task.id, 'done');
      assert.equal(done.merge?.status, 'conflict');
      assert.deepEqual(done.merge?.conflicts, ['a.txt']);
      assert.match(done.merge?.summary ?? '', /冲突/);
      assert.ok(done.events.some((event) => event.text.includes('合回冲突')));
      // 主仓库没有被留在合并冲突状态：a.txt 还是 main 分支上提交的内容，工作区干净
      assert.equal(await readFile(path.join(repo, 'a.txt'), 'utf8'), 'main\n');
      assert.equal(await gitOut(repo, ['status', '--porcelain']), '');
      await assert.rejects(() => gitOut(repo, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']));
      // worktree 分支上的改动已经自动提交过，交回指挥官处理时不会丢
      assert.equal(await gitOut(repo, ['show', `${done.worktreeBranch}:a.txt`]), 'worktree');
      // 手动合回时冲突状态还会再报一次，不会自动合
      const again = await commander.merge(done.id);
      assert.equal(again.merge?.status, 'conflict');
      await commander.close();
    }));

  it('合回冲突是 need_user 里程碑：重叠留待合回只是 info，手动合回冲突才叫醒发起会话', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const repo = path.join(dataDir, 'repo');
      await makeRepo(repo, { 'a.txt': 'base\n' });
      const workspace = await catalog.addWorkspace(repo);
      const noticed: { task: CommanderTaskView; event: CommanderTaskEvent }[] = [];
      const host = fakeHost({
        runXiaohei: async ({ workspace: cwdWorkspace, onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          if (cwdWorkspace) await writeFile(path.join(cwdWorkspace.path, 'a.txt'), 'worktree\n', 'utf8');
          await writeFile(path.join(repo, 'a.txt'), 'main\n', 'utf8');
          return { status: 'completed', reply: '改了 a.txt' };
        },
        taskNeedsUser: (task, event) => noticed.push({ task, event }),
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({
        goal: '改 a.txt',
        agent: 'xiaohei',
        workspaceId: workspace.id,
        worktree: true,
        originSessionId: 'origin-1',
      });
      const done = await waitFor(commander, task.id, 'done');
      assert.equal(done.merge?.status, 'pending', '和主仓库未提交改动重叠：留待合回');
      assert.deepEqual(done.merge?.conflicts, ['a.txt']);
      assert.equal(noticed.length, 0, '完成和重叠跳过都是 info，不唤醒');
      // 主仓库把这份改动提交掉，再手动合回：这时才真的冲突，need_user 唤醒
      await execFileAsync('git', ['add', 'a.txt'], { cwd: repo });
      await execFileAsync('git', ['commit', '-qm', 'main side'], { cwd: repo });
      const conflicted = await commander.merge(done.id);
      assert.equal(conflicted.merge?.status, 'conflict');
      assert.equal(noticed.length, 1, '合回冲突立刻叫醒指挥官');
      assert.equal(noticed[0]!.event.level, 'need_user');
      assert.match(noticed[0]!.event.text, /合回冲突：a\.txt/);
      assert.equal(noticed[0]!.task.merge?.status, 'conflict');
      assert.equal(conflicted.events.at(-1)?.level, 'need_user');
      await commander.flush();
      const logged = await readEventLog(dataDir, task.id);
      assert.equal(logged.at(-1)?.level, 'need_user');
      assert.equal(logged.at(-1)?.id, `${task.id}:${logged.at(-1)?.seq}`);
      await commander.close();
    }));

  it('主仓库不在任务的基础分支上：不自动合回，留待合回并说明原因', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const repo = path.join(dataDir, 'repo');
      await makeRepo(repo);
      const workspace = await catalog.addWorkspace(repo);
      const host = fakeHost({
        runXiaohei: async ({ workspace: cwdWorkspace, onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          if (cwdWorkspace) await writeFile(path.join(cwdWorkspace.path, 'note.txt'), 'from worktree\n', 'utf8');
          await execFileAsync('git', ['checkout', '-q', '-b', 'other'], { cwd: repo });
          return { status: 'completed', reply: '写好了' };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const task = await commander.create({ goal: '写个文件', agent: 'xiaohei', workspaceId: workspace.id, worktree: true });
      const done = await waitFor(commander, task.id, 'done');
      assert.equal(done.merge?.status, 'pending');
      assert.match(done.merge?.summary ?? '', /主仓库现在在分支 other.*main/);
      assert.equal(existsSync(path.join(repo, 'note.txt')), false, '没切回基础分支时不动主仓库');
      await execFileAsync('git', ['checkout', '-q', 'main'], { cwd: repo });
      const merged = await commander.merge(done.id);
      assert.equal(merged.merge?.status, 'merged');
      assert.equal(await readFile(path.join(repo, 'note.txt'), 'utf8'), 'from worktree\n');
      await commander.close();
    }));

  it('启动对账：改动已经手动同步进主仓库工作区的待合回任务，重启后自动标成已合回', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const repo = path.join(dataDir, 'repo');
      await makeRepo(repo, { 'a.txt': 'base a\n', 'b.txt': 'base b\n' });
      const workspace = await catalog.addWorkspace(repo);
      // 主仓库里 a.txt / b.txt 都有未提交改动：两个 worktree 任务完成时都会因为重叠留待合回
      await writeFile(path.join(repo, 'a.txt'), 'wip a\n', 'utf8');
      await writeFile(path.join(repo, 'b.txt'), 'wip b\n', 'utf8');
      const host = fakeHost({
        runXiaohei: async ({ goal, workspace: cwdWorkspace, onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          if (cwdWorkspace) {
            const file = goal.includes('改 b') ? 'b.txt' : 'a.txt';
            await writeFile(path.join(cwdWorkspace.path, file), `worktree ${file}\n`, 'utf8');
          }
          return { status: 'completed', reply: '改好了' };
        },
      });
      const first = new Commander({ dataDir, catalog, host });
      await first.init();
      const taskA = await first.create({ goal: '改 a', agent: 'xiaohei', workspaceId: workspace.id, worktree: true });
      const taskB = await first.create({ goal: '改 b', agent: 'xiaohei', workspaceId: workspace.id, worktree: true });
      const doneA = await waitFor(first, taskA.id, 'done');
      const doneB = await waitFor(first, taskB.id, 'done');
      assert.equal(doneA.merge?.status, 'pending');
      assert.equal(doneB.merge?.status, 'pending');
      await first.flush();
      await first.close();
      // 模拟用户手动把 a.txt 的 worktree 改动同步进了主仓库工作区（b.txt 没同步）
      await writeFile(path.join(repo, 'a.txt'), 'worktree a.txt\n', 'utf8');
      const again = new Commander({ dataDir, catalog, host });
      await again.init();
      const mergedA = again.get(taskA.id);
      const leftB = again.get(taskB.id);
      assert.equal(mergedA?.merge?.status, 'merged', '已经手动同步的标成已合回');
      assert.equal(mergedA?.merge?.summary, '已合回 main 工作区（改动已在主仓库）');
      assert.equal(leftB?.merge?.status, 'pending', '没同步的还是待合回');
      await again.flush();
      await again.close();
    }));

  it('重启后序号接着 events.jsonl 已有的往下编，日志比任务文件多一条也不重号', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const repo = path.join(dataDir, 'repo');
      await makeRepo(repo, { 'a.txt': 'base\n' });
      const workspace = await catalog.addWorkspace(repo);
      const host = fakeHost({
        runXiaohei: async ({ workspace: cwdWorkspace, onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          if (cwdWorkspace) await writeFile(path.join(cwdWorkspace.path, 'a.txt'), 'worktree\n', 'utf8');
          // 主仓库也有未提交改动：任务完成时自动合回因为重叠先跳过，留待合回
          await writeFile(path.join(repo, 'a.txt'), 'wip\n', 'utf8');
          return { status: 'completed', reply: '改了 a.txt' };
        },
      });
      const first = new Commander({ dataDir, catalog, host });
      await first.init();
      const task = await first.create({ goal: '改 a.txt', agent: 'xiaohei', workspaceId: workspace.id, worktree: true });
      const done = await waitFor(first, task.id, 'done');
      assert.equal(done.merge?.status, 'pending');
      await first.flush();
      await first.close();
      const logFile = path.join(dataDir, 'commander', 'tasks', task.id, 'events.jsonl');
      const before = await readEventLog(dataDir, task.id);
      const lastSeq = before.at(-1)!.seq;
      // 模拟崩溃：events.jsonl 比 tasks.json 多写了一条
      await appendFile(
        logFile,
        `${JSON.stringify({ seq: lastSeq + 1, id: `${task.id}:${lastSeq + 1}`, taskId: task.id, at: new Date().toISOString(), level: 'info', text: '崩溃前多写的一条' })}\n`,
        'utf8',
      );
      const again = new Commander({ dataDir, catalog, host });
      await again.init();
      await writeFile(path.join(repo, 'a.txt'), 'main\n', 'utf8');
      await execFileAsync('git', ['add', 'a.txt'], { cwd: repo });
      await execFileAsync('git', ['commit', '-qm', 'main side'], { cwd: repo });
      const conflicted = await again.merge(done.id);
      assert.equal(conflicted.merge?.status, 'conflict');
      await again.flush();
      const after = await readEventLog(dataDir, task.id);
      assert.equal(after.at(-1)?.seq, lastSeq + 2, '跳过日志里已有的序号，不重号');
      assert.equal(after.at(-1)?.id, `${task.id}:${lastSeq + 2}`);
      await again.close();
    }));

  it('合回前置条件：没 worktree、还在跑、找不到任务都拒绝', () =>
    withDir(async (dataDir) => {
      const catalog = new CatalogStore(dataDir);
      const repo = path.join(dataDir, 'repo');
      await makeRepo(repo);
      const workspace = await catalog.addWorkspace(repo);
      let release: (() => void) | undefined;
      const host = fakeHost({
        runXiaohei: async ({ goal, onEvent }) => {
          onEvent({ type: 'run.started', runId: 'run-1', sessionId: 's-1' });
          if (goal.includes('跑久一点')) {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          return { status: 'completed', reply: '好了' };
        },
      });
      const commander = new Commander({ dataDir, catalog, host });
      await commander.init();
      const normal = await commander.create({ goal: '普通任务', agent: 'xiaohei', workspaceId: workspace.id });
      await waitFor(commander, normal.id, 'done');
      await assert.rejects(() => commander.merge(normal.id), /没有独立 worktree/);
      const long = await commander.create({ goal: '跑久一点', agent: 'xiaohei', workspaceId: workspace.id, worktree: true });
      await waitFor(commander, long.id, 'running');
      for (let i = 0; i < 200 && !release; i++) await sleep(10);
      await assert.rejects(() => commander.merge(long.id), /等它结束/);
      await assert.rejects(() => commander.merge('task-missing'), /不存在/);
      release?.();
      await waitFor(commander, long.id, 'done');
      await commander.close();
    }));

  it('commander_tasks 带上 worktree 分支和合回 / 冲突状态', async () => {
    const now = new Date().toISOString();
    const base = {
      title: '改 a.txt',
      goal: '改 a.txt',
      agent: 'claude' as const,
      workspaceId: null,
      status: 'done' as const,
      permission: 'auto' as const,
      createdAt: now,
      updatedAt: now,
      events: [],
    };
    const tools = createCommanderTools({
      workspaces: [],
      dispatch: async () => {
        throw new Error('不该派单');
      },
      followup: async () => {
        throw new Error('不该续聊');
      },
      list: async () => [
        { ...base, id: 'task-aaaa', worktree: true, worktreeBranch: 'commander/aaaa1111', merge: { status: 'pending' } },
        {
          ...base,
          id: 'task-bbbb',
          worktree: true,
          worktreeBranch: 'commander/bbbb2222',
          merge: { status: 'conflict', conflicts: ['src/a.ts'] },
        },
        {
          ...base,
          id: 'task-cccc',
          worktree: true,
          worktreeBranch: 'commander/cccc3333',
          merge: { status: 'merged', summary: '已合回 main（abc12345）' },
        },
        {
          ...base,
          id: 'task-dddd',
          worktree: true,
          worktreeBranch: 'commander/dddd4444',
          merge: { status: 'pending', conflicts: ['src/b.ts'] },
        },
      ],
      stop: async () => {
        throw new Error('不该停任务');
      },
    });
    const tasksTool = tools[2] as unknown as {
      execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError: boolean }>;
    };
    const result = await tasksTool.execute('call-1', {});
    assert.equal(result.isError, false);
    assert.match(result.content[0].text, /worktree：commander\/aaaa1111 · 待合回/);
    assert.match(result.content[0].text, /worktree：commander\/bbbb2222 · 冲突：src\/a\.ts（交回指挥官处理）/);
    assert.match(result.content[0].text, /worktree：commander\/cccc3333 · 已合回 main（abc12345）/);
    assert.match(result.content[0].text, /worktree：commander\/dddd4444 · 待合回：src\/b\.ts/);
  });
});
