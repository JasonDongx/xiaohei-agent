import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  CommanderAgentView,
  CommanderTaskView,
  CommanderTodayUsageView,
  CommanderUsageView,
} from './protocol.ts';
import {
  CHAIN_AGENT_IDS,
  chainAgentCards,
  commanderCardState,
  defaultTaskForAgent,
  emptyTodayUsage,
  formatClock,
  formatUsageCost,
  formatUsageTokens,
  taskStateOf,
  tasksCreatedToday,
  tasksForAgent,
  todayTaskStats,
  usageHint,
  usageMetric,
  usagePercent,
} from '../../desktop/renderer/src/commander-chain.ts';

function localIso(day: number, hour: number, minute = 0): string {
  return new Date(2026, 11, day, hour, minute, 0).toISOString();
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
    createdAt: localIso(30, 9),
    updatedAt: localIso(30, 9, 1),
    events: [],
    ...patch,
  };
}

const agents: CommanderAgentView[] = [
  { id: 'xiaohei', name: '小黑', available: true, detail: '应用内新开会话' },
  { id: 'claude', name: 'Claude Code', available: true, detail: '大改动' },
  { id: 'codex', name: 'Codex', available: true, detail: '独立实现' },
];

function usage(patch: Partial<CommanderUsageView> = {}): CommanderUsageView {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    tokens: 0,
    costUsd: 0,
    responses: 0,
    available: true,
    ...patch,
  };
}

function todayUsage(patch: Partial<CommanderTodayUsageView> = {}): CommanderTodayUsageView {
  const base = emptyTodayUsage(new Date(2026, 11, 30, 12));
  return { ...base, ...patch };
}

const now = new Date(2026, 11, 30, 12, 0, 0);

describe('指挥链 · Agent 卡', () => {
  it('没任务时三张卡都待命，任务文案是空态；不可用的 Agent 显示原因', () => {
    const list: CommanderAgentView[] = [
      ...agents.slice(0, 2),
      { id: 'codex', name: 'Codex', available: false, detail: '本机没找到 codex 命令' },
    ];
    const cards = chainAgentCards(list, [], todayUsage(), now);
    assert.deepEqual(
      cards.map((card) => [card.id, card.state, card.statusText, card.tone, card.taskLine]),
      [
        ['xiaohei', 'idle', '待命', 'idle', '等指挥官派单'],
        ['claude', 'idle', '待命', 'idle', '等指挥官派单'],
        ['codex', 'unavailable', '不可用', 'idle', '本机没找到 codex 命令'],
      ],
    );
    assert.equal(cards[0]!.usage.tokens, 0);
  });

  it('SSE 还没连上时用三个固定的 Agent，今日用量用传进来的分项', () => {
    const usageView = todayUsage({
      agents: {
        xiaohei: usage({ tokens: 1200, costUsd: 0.03, responses: 2 }),
        claude: usage({ tokens: 500, costUsd: 0.01, responses: 1 }),
        codex: usage({ available: false, costUsd: undefined, note: '1 个 CLI 任务没解析到用量' }),
      },
    });
    const cards = chainAgentCards([], [], usageView, now);
    assert.deepEqual(
      cards.map((card) => card.id),
      ['xiaohei', 'claude', 'codex'],
    );
    assert.equal(cards[0]!.usage.tokens, 1200);
    assert.equal(cards[2]!.usage.available, false);
    assert.equal(cards[2]!.usage.note, '1 个 CLI 任务没解析到用量');
  });

  it('进行中的任务优先（等确认 > 运行 > 排队，新的优先），没有就取今天最后结束的', () => {
    const tasks: CommanderTaskView[] = [
      task('task-run', { agent: 'claude', status: 'running', title: '在跑的', createdAt: localIso(30, 10) }),
      task('task-gate', {
        agent: 'claude',
        status: 'gate',
        title: '等确认的',
        createdAt: localIso(30, 9),
        approval: { id: 'a1', title: '运行命令', detail: 'ls', createdAt: localIso(30, 9, 5) },
      }),
      task('task-queued', { agent: 'claude', status: 'queued', title: '排队的', createdAt: localIso(30, 11) }),
      task('task-old', { agent: 'codex', status: 'done', title: '昨天的', createdAt: localIso(29, 10), endedAt: localIso(29, 10, 10) }),
      task('task-done', { agent: 'codex', status: 'failed', title: '今天失败的', createdAt: localIso(30, 8), endedAt: localIso(30, 8, 5) }),
    ];
    const cards = chainAgentCards(agents, tasks, todayUsage(), now);
    const claude = cards.find((card) => card.id === 'claude')!;
    assert.equal(claude.state, 'gate');
    assert.equal(claude.statusText, '等你确认');
    assert.equal(claude.tone, 'paused');
    assert.equal(claude.taskLine, '等确认的');
    assert.equal(claude.todayCount, 3);
    const codex = cards.find((card) => card.id === 'codex')!;
    assert.equal(codex.state, 'failed');
    assert.equal(codex.statusText, '失败');
    assert.equal(codex.tone, 'idle');
    assert.equal(codex.taskLine, '今天失败的');
    assert.equal(codex.todayCount, 1);
    const xiaohei = cards.find((card) => card.id === 'xiaohei')!;
    assert.equal(xiaohei.state, 'idle');
    assert.equal(xiaohei.task, undefined);
  });

  it('状态色调：运行 / 排队走绿色，完成是静态绿，等确认琥珀色', () => {
    const tasks = [
      task('task-a', { agent: 'xiaohei', status: 'running', createdAt: localIso(30, 10) }),
      task('task-b', { agent: 'claude', status: 'queued', createdAt: localIso(30, 10) }),
      task('task-c', { agent: 'codex', status: 'done', createdAt: localIso(30, 10), endedAt: localIso(30, 10, 5) }),
    ];
    const cards = chainAgentCards(agents, tasks, todayUsage(), now);
    assert.equal(cards.find((card) => card.id === 'xiaohei')!.tone, 'running');
    assert.equal(cards.find((card) => card.id === 'claude')!.tone, 'running');
    assert.equal(cards.find((card) => card.id === 'codex')!.tone, 'done');
  });
});

describe('指挥链 · 任务选择与今日派单', () => {
  it('defaultTaskForAgent：等确认最优先，其次运行、排队，最后才是今天结束的', () => {
    const tasks = [
      task('task-done', { agent: 'xiaohei', status: 'done', endedAt: localIso(30, 8) }),
      task('task-queued', { agent: 'xiaohei', status: 'queued', createdAt: localIso(30, 10) }),
      task('task-run', { agent: 'xiaohei', status: 'running', createdAt: localIso(30, 9, 30) }),
    ];
    assert.equal(defaultTaskForAgent(tasks, 'xiaohei', now)?.id, 'task-run');
    tasks.push(task('task-gate', { agent: 'xiaohei', status: 'gate', createdAt: localIso(30, 9) }));
    assert.equal(defaultTaskForAgent(tasks, 'xiaohei', now)?.id, 'task-gate');
    assert.equal(defaultTaskForAgent(tasks, 'claude', now), undefined);
  });

  it('只有昨天结束的任务不算今日状态，不挂到卡片上', () => {
    const tasks = [task('task-old', { agent: 'xiaohei', status: 'done', createdAt: localIso(29, 10), endedAt: localIso(29, 10, 5) })];
    assert.equal(defaultTaskForAgent(tasks, 'xiaohei', now), undefined);
    assert.deepEqual(
      tasksForAgent(tasks, 'xiaohei').map((item) => item.id),
      ['task-old'],
    );
  });

  it('今日派单概况按本地日期数今天创建的，各状态分开计数', () => {
    const tasks = [
      task('task-a', { status: 'done', createdAt: localIso(30, 9) }),
      task('task-b', { status: 'failed', createdAt: localIso(30, 9, 10) }),
      task('task-c', { status: 'stopped', createdAt: localIso(30, 9, 20) }),
      task('task-d', { status: 'gate', createdAt: localIso(30, 9, 30) }),
      task('task-e', { status: 'running', createdAt: localIso(30, 9, 40) }),
      task('task-f', { status: 'queued', createdAt: localIso(30, 9, 50) }),
      task('task-old', { status: 'done', createdAt: localIso(29, 9) }),
    ];
    assert.deepEqual(
      tasksCreatedToday(tasks, now).map((item) => item.id),
      ['task-a', 'task-b', 'task-c', 'task-d', 'task-e', 'task-f'],
    );
    assert.deepEqual(todayTaskStats(tasks, now), {
      total: 6,
      done: 1,
      failed: 1,
      stopped: 1,
      gate: 1,
      running: 2,
    });
    assert.deepEqual(todayTaskStats([], now), { total: 0, done: 0, failed: 0, stopped: 0, gate: 0, running: 0 });
  });

  it('taskStateOf 把任务状态映射成卡片状态', () => {
    assert.equal(taskStateOf(task('a', { status: 'gate' })), 'gate');
    assert.equal(taskStateOf(task('a', { status: 'running' })), 'running');
    assert.equal(taskStateOf(task('a', { status: 'queued' })), 'queued');
    assert.equal(taskStateOf(task('a', { status: 'done' })), 'done');
    assert.equal(taskStateOf(task('a', { status: 'failed' })), 'failed');
    assert.equal(taskStateOf(task('a', { status: 'stopped' })), 'stopped');
  });
});

describe('指挥链 · 指挥官卡状态', () => {
  it('指挥官正在回复时显示思考中，有任务等你确认时用琥珀色提示', () => {
    assert.deepEqual(commanderCardState([], true, now), {
      statusText: '思考中…',
      working: true,
      paused: false,
      footLine: '正在理解你的话…',
    });
    const gate = commanderCardState(
      [task('task-a', { status: 'gate' }), task('task-b', { status: 'running', agent: 'claude' })],
      false,
      now,
    );
    assert.equal(gate.statusText, '等你确认');
    assert.equal(gate.paused, true);
    assert.match(gate.footLine, /1 单等你确认/);
    assert.match(gate.footLine, /1 单在跑/);
  });

  it('统筹中看正在跑的 Agent 数；今天都结束了显示已汇总；没任务待命', () => {
    const running = commanderCardState(
      [
        task('task-a', { status: 'running', agent: 'xiaohei' }),
        task('task-b', { status: 'queued', agent: 'claude' }),
        task('task-c', { status: 'running', agent: 'claude' }),
      ],
      false,
      now,
    );
    assert.equal(running.statusText, '统筹中 · 3 单在跑');
    assert.equal(running.working, true);
    assert.equal(running.footLine, '盯着 2 个 agent');

    const settled = commanderCardState(
      [
        task('task-a', { status: 'done', createdAt: localIso(30, 9) }),
        task('task-b', { status: 'failed', agent: 'claude', createdAt: localIso(30, 9, 10) }),
      ],
      false,
      now,
    );
    assert.equal(settled.statusText, '已汇总');
    assert.equal(settled.footLine, '今日 1/2 单已回');

    const idle = commanderCardState([], false, now);
    assert.deepEqual(idle, { statusText: '待命', working: false, paused: false, footLine: '等你的下一句话' });
  });
});

describe('指挥链 · 今日用量展示', () => {
  it('token 折成 K / M，费用保留两位（很小的非零费用四位），拿不到显示 —', () => {
    assert.equal(formatUsageTokens(0), '0');
    assert.equal(formatUsageTokens(12300), '12.3K');
    assert.equal(formatUsageTokens(71_400_000), '71.4M');
    assert.equal(formatUsageCost(0), '$0.00');
    assert.equal(formatUsageCost(1.254), '$1.25');
    assert.equal(formatUsageCost(0.0042), '$0.0042');
    assert.equal(formatUsageCost(undefined), '—');
  });

  it('不可用且没有数据的用量：费用显示「不可用」，并带出说明', () => {
    const metric = usageMetric(usage({ available: false, costUsd: undefined, note: '1 个 CLI 任务没解析到用量' }));
    assert.equal(metric.tokensText, '0');
    assert.equal(metric.costText, '不可用');
    assert.equal(metric.unavailable, true);
    assert.equal(metric.note, '1 个 CLI 任务没解析到用量');
    // 有部分数据但缺费用：显示 —，不冒充 $0.00
    assert.equal(usageMetric(usage({ tokens: 500, responses: 1, costUsd: undefined })).costText, '—');
  });

  it('占比四舍五入，合计为 0 时是 0%；时间用本地时分秒', () => {
    assert.equal(usagePercent(1000, 250), 25);
    assert.equal(usagePercent(0, 0), 0);
    assert.equal(usagePercent(1000, 0), 0);
    assert.equal(formatClock(new Date(2026, 11, 30, 9, 5, 7).toISOString()), '09:05:07');
    assert.equal(formatClock(undefined), '');
    assert.equal(formatClock('not a date'), '');
  });

  it('悬停说明：有 note 用 note，有记录但缺单价时补一句', () => {
    assert.equal(usageHint(usage({ available: false, note: '1 个 CLI 任务没解析到用量' })), '1 个 CLI 任务没解析到用量');
    assert.equal(
      usageHint(usage({ responses: 1, tokens: 10, costUsd: undefined })),
      '部分记录缺模型单价，费用算不出来',
    );
    assert.equal(usageHint(usage()), undefined);
  });

  it('空的今日用量三个 Agent 都有分项，日期是本地今天', () => {
    const empty = emptyTodayUsage(now);
    assert.equal(empty.date, '2026-12-30');
    assert.deepEqual(
      CHAIN_AGENT_IDS.map((id) => empty.agents[id].tokens),
      [0, 0, 0],
    );
    assert.equal(empty.total.tokens, 0);
    assert.equal(empty.total.available, true);
  });

  it('队伍编排：卡内列出每个成员的状态；同一类的任务按 memberId 分到各成员名下', () => {
    const tasks: CommanderTaskView[] = [
      task('task-1', { agent: 'xiaohei', memberId: 'xiaohei-1', status: 'running', title: '小黑 1 的活' }),
      task('task-2', { agent: 'xiaohei', memberId: 'xiaohei-2', status: 'done', title: '小黑 2 的活' }),
      task('task-3', { agent: 'claude', status: 'done', title: '老任务（没有 memberId）' }),
    ];
    const cards = chainAgentCards(agents, tasks, todayUsage(), now, ['xiaohei-1', 'xiaohei-2', 'claude-1']);
    const xiaohei = cards.find((card) => card.id === 'xiaohei')!;
    assert.deepEqual(
      xiaohei.members.map((member) => [member.id, member.name, member.state, member.activeCount]),
      [
        ['xiaohei-1', '小黑 1', 'running', 1],
        ['xiaohei-2', '小黑 2', 'done', 0],
      ],
    );
    // 老任务没有 memberId：算在同类第一个成员（默认三人时就是唯一那位）名下
    const claude = cards.find((card) => card.id === 'claude')!;
    assert.deepEqual(
      claude.members.map((member) => [member.id, member.name, member.state]),
      [['claude-1', 'Claude Code', 'done']],
    );
    // 没入队的角色：members 为空，状态文案写「未入队」
    const codex = cards.find((card) => card.id === 'codex')!;
    assert.deepEqual(codex.members, []);
    assert.equal(codex.statusText, '未入队');
    assert.match(codex.taskLine, /未入队/);
  });
});
