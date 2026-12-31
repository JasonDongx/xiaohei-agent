import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CommanderAgentView, CommanderTaskView } from './protocol.ts';
import {
  buildRailTasks,
  buildSquad,
  FALLBACK_COMMANDER_AGENTS,
  railGroupSummary,
  railGroupTitle,
  railTaskRight,
  railTaskSummary,
  railWorktreeState,
} from '../../desktop/renderer/src/commander-rail.ts';

function task(id: string, patch: Partial<CommanderTaskView> = {}): CommanderTaskView {
  return {
    id,
    title: `任务 ${id}`,
    goal: '发一句 hello',
    agent: 'xiaohei',
    workspaceId: null,
    status: 'running',
    permission: 'auto',
    worktree: false,
    createdAt: '2026-12-29T10:00:00.000Z',
    updatedAt: '2026-12-29T10:00:00.000Z',
    events: [],
    ...patch,
  };
}

const agents: CommanderAgentView[] = [
  { id: 'xiaohei', name: '小黑', available: true, detail: '应用内新开会话，有记忆、浏览器，会话能在侧栏打开；不确定仓库时先判断' },
  { id: 'claude', name: 'Claude Code', available: true, detail: '大改动、多文件重构、架构' },
  { id: 'codex', name: 'Codex', available: true, detail: '独立实现、第二意见、只读 review' },
];

describe('指挥官右栏 · 小队', () => {
  it('SSE 还没连上时用三个固定的 Agent，都是空闲', () => {
    const rows = buildSquad([], []);
    assert.deepEqual(
      rows.map((row) => [row.id, row.name, row.state, row.statusText]),
      [
        ['xiaohei', '小黑', 'idle', '空闲'],
        ['claude', 'Claude Code', 'idle', '空闲'],
        ['codex', 'Codex', 'idle', '空闲'],
      ],
    );
    assert.equal(rows[1]!.line, '大改动、多文件重构、架构');
  });

  it('有在跑的任务时挂上空间、任务标题和「在跑」状态', () => {
    const rows = buildSquad(agents, [
      task('task-aaaa', { agent: 'claude', title: '修一下登录页', workspaceName: 'my-agent', progress: '正在跑测试' }),
    ]);
    const claude = rows.find((row) => row.id === 'claude')!;
    assert.equal(claude.state, 'running');
    assert.equal(claude.statusText, '在跑');
    assert.equal(claude.taskTitle, '修一下登录页');
    assert.equal(claude.line, 'my-agent · 修一下登录页');
    assert.equal(rows.find((row) => row.id === 'xiaohei')!.state, 'idle');
  });

  it('没写仓库的任务显示「自由对话」；同一 Agent 多个任务时等确认的最先显示', () => {
    const rows = buildSquad(agents, [
      task('task-aaaa', { agent: 'xiaohei', title: '扫文件', status: 'running' }),
      task('task-bbbb', { agent: 'xiaohei', title: '跑命令', status: 'gate', approval: { id: 'a1', title: '运行命令', detail: 'ls', createdAt: '2026-12-29T10:00:00.000Z' } }),
      task('task-cccc', { agent: 'codex', title: '查接口', status: 'queued' }),
    ]);
    const xiaohei = rows.find((row) => row.id === 'xiaohei')!;
    assert.equal(xiaohei.state, 'gate');
    assert.equal(xiaohei.statusText, '等你确认');
    assert.equal(xiaohei.taskTitle, '跑命令');
    assert.equal(xiaohei.activeCount, 2);
    assert.equal(xiaohei.line, '自由对话 · 跑命令');
    const codex = rows.find((row) => row.id === 'codex')!;
    assert.equal(codex.state, 'queued');
    assert.equal(codex.statusText, '排队中');
  });

  it('同一个 Agent 同时跑多个任务时状态写成「在跑 N 个」', () => {
    const rows = buildSquad(agents, [
      task('task-aaaa', { agent: 'claude', title: 'A', createdAt: '2026-12-29T10:00:00.000Z' }),
      task('task-bbbb', { agent: 'claude', title: 'B', createdAt: '2026-12-29T10:01:00.000Z' }),
    ]);
    const claude = rows.find((row) => row.id === 'claude')!;
    assert.equal(claude.statusText, '在跑 2 个');
    assert.equal(claude.taskTitle, 'B', '新的那个优先显示');
  });

  it('本机没找到命令的 Agent 显示不可用和原因', () => {
    const list: CommanderAgentView[] = [
      ...agents.slice(0, 2),
      { id: 'codex', name: 'Codex', available: false, detail: '本机没找到 codex 命令' },
    ];
    const rows = buildSquad(list, []);
    const codex = rows.find((row) => row.id === 'codex')!;
    assert.equal(codex.state, 'unavailable');
    assert.equal(codex.statusText, '不可用');
    assert.equal(codex.line, '本机没找到 codex 命令');
  });

  it('FALLBACK_COMMANDER_AGENTS 和 Host 一样是三个固定的 Agent', () => {
    assert.deepEqual(
      FALLBACK_COMMANDER_AGENTS.map((agent) => agent.id),
      ['xiaohei', 'claude', 'codex'],
    );
  });
});

describe('指挥官右栏 · 任务栏', () => {
  it('同一批（同一个 batchId）的多个任务合成一张并行组，按最后更新时间排序', () => {
    const tasks = [
      task('task-aaaa', { batchId: 'b1', agent: 'xiaohei', title: '发 hello', status: 'done', updatedAt: '2026-12-29T10:00:03.000Z', createdAt: '2026-12-29T10:00:01.000Z' }),
      task('task-bbbb', { batchId: 'b1', agent: 'claude', title: '发 hello', status: 'running', updatedAt: '2026-12-29T10:00:05.000Z', createdAt: '2026-12-29T10:00:02.000Z' }),
      task('task-cccc', { batchId: 'b2', agent: 'codex', title: '查接口', status: 'done', updatedAt: '2026-12-29T10:00:04.000Z' }),
      task('task-dddd', { batchId: 'b3', agent: 'codex', title: '单任务批次', status: 'running', updatedAt: '2026-12-29T10:00:06.000Z' }),
    ];
    const { active, ended } = buildRailTasks(tasks);
    assert.equal(active.length, 2, '并行组 + 只有一个任务的批次（当单任务）');
    const group = active.find((entry) => entry.kind === 'group')!;
    assert.equal(group.key, 'group-b1');
    assert.deepEqual(group.tasks.map((item) => item.id), ['task-aaaa', 'task-bbbb']);
    assert.deepEqual(
      { total: group.total, running: group.running, settled: group.settled, done: group.done },
      { total: 2, running: 1, settled: 1, done: 1 },
    );
    assert.equal(railGroupTitle(group), '发 hello');
    assert.equal(railGroupSummary(group), '1 个已回，1 个在跑');
    assert.equal(active[0]!.key, 'task-task-dddd', '最后更新最新的排前面');
    assert.equal(ended.length, 1);
    assert.equal(ended[0]!.key, 'task-task-cccc', '只有一个任务的批次当单任务');
    assert.equal(ended[0]!.kind, 'single');
  });

  it('一批里全结束时整组落到已结束；标题不同时带「等 N 个任务」', () => {
    const tasks = [
      task('task-aaaa', { batchId: 'b1', agent: 'xiaohei', title: '修登录页', status: 'done', result: '定位到 src/auth/redirect.ts:42' }),
      task('task-bbbb', { batchId: 'b1', agent: 'claude', title: '跑测试', status: 'failed', error: '单测挂了' }),
    ];
    const { active, ended } = buildRailTasks(tasks);
    assert.equal(active.length, 0);
    assert.equal(ended.length, 1);
    const group = ended[0]!;
    assert.equal(railGroupTitle(group), '修登录页 等 2 个任务');
    assert.equal(railGroupSummary(group), '2/2 已结束 · 1 个失败');
  });

  it('并行组里有人等确认时第二行先报等确认', () => {
    const tasks = [
      task('task-aaaa', { batchId: 'b1', agent: 'xiaohei', title: 'A', status: 'gate' }),
      task('task-bbbb', { batchId: 'b1', agent: 'claude', title: 'B', status: 'running' }),
      task('task-cccc', { batchId: 'b1', agent: 'codex', title: 'C', status: 'done' }),
    ];
    const group = buildRailTasks(tasks).active[0]!;
    assert.equal(railGroupSummary(group), '1 个等你确认，1 个在跑');
  });

  it('单任务第二行：完成 / 失败带一句结果，在跑带进度，等确认带确认标题', () => {
    assert.equal(
      railTaskSummary(task('t', { status: 'done', result: '定位到 src/auth/redirect.ts:42\n第二行' })),
      '✓ 完成 · 定位到 src/auth/redirect.ts:42',
    );
    assert.equal(railTaskSummary(task('t', { status: 'failed', error: '超时了' })), '✗ 失败 · 超时了');
    assert.equal(railTaskSummary(task('t', { status: 'running', progress: '正在跑测试' })), '正在跑测试');
    assert.equal(railTaskSummary(task('t', { status: 'running' })), '已派出，等它回话');
    assert.equal(railTaskSummary(task('t', { status: 'queued' })), '排队中');
    assert.equal(railTaskSummary(task('t', { status: 'stopped' })), '已停止');
    assert.equal(
      railTaskSummary(
        task('t', {
          status: 'gate',
          approval: { id: 'a1', title: '运行命令', detail: 'ls', createdAt: '2026-12-29T10:00:00.000Z' },
        }),
      ),
      '等你确认 · 运行命令',
    );
  });

  it('单任务右上角：进行中显示空间，已结束显示用时', () => {
    assert.equal(railTaskRight(task('t', { status: 'running', workspaceName: 'my-agent' })), 'my-agent');
    assert.equal(railTaskRight(task('t', { status: 'running' })), '自由对话');
    assert.equal(
      railTaskRight(
        task('t', {
          status: 'done',
          startedAt: '2026-12-29T10:00:00.000Z',
          endedAt: '2026-12-29T10:00:03.600Z',
        }),
      ),
      '3.6 秒',
    );
    assert.equal(railTaskRight(task('t', { status: 'done' })), '已结束');
  });
});

describe('指挥官右栏 · worktree 与合回状态', () => {
  it('没有 worktree 的任务不显示隔离状态', () => {
    assert.equal(railWorktreeState(task('t', { status: 'done' })), undefined);
  });

  it('运行中的 worktree 任务是隔离中，不能合回', () => {
    const state = railWorktreeState(task('t', { status: 'running', worktree: true, worktreeBranch: 'commander/aaaa1111' }));
    assert.deepEqual(
      { kind: state?.kind, label: state?.label, branch: state?.branch, canMerge: state?.canMerge },
      { kind: 'isolated', label: 'worktree 隔离', branch: 'commander/aaaa1111', canMerge: false },
    );
  });

  it('结束的 worktree 任务是待合回，可以点合回', () => {
    const state = railWorktreeState(
      task('t', { status: 'done', worktree: true, worktreeBranch: 'commander/aaaa1111', merge: { status: 'pending' } }),
    );
    assert.equal(state?.kind, 'pending');
    assert.equal(state?.label, '待合回');
    assert.equal(state?.canMerge, true);
    assert.deepEqual(state?.conflicts, []);
  });

  it('待合回但和主仓库未提交改动重叠时，带着冲突文件一起显示', () => {
    const state = railWorktreeState(
      task('t', {
        status: 'done',
        worktree: true,
        worktreeBranch: 'commander/aaaa1111',
        merge: { status: 'pending', conflicts: ['src/a.ts'], summary: '和主仓库未提交改动重叠' },
      }),
    );
    assert.equal(state?.kind, 'pending');
    assert.equal(state?.label, '待合回');
    assert.deepEqual(state?.conflicts, ['src/a.ts']);
    assert.equal(state?.detail, '和主仓库未提交改动重叠');
    assert.equal(state?.canMerge, true);
  });

  it('已合回的任务显示已合回和结果说明，不再能合回', () => {
    const state = railWorktreeState(
      task('t', {
        status: 'done',
        worktree: true,
        worktreeBranch: 'commander/aaaa1111',
        merge: { status: 'merged', summary: '已合回 main（abc12345）', commit: 'abc12345' },
      }),
    );
    assert.equal(state?.kind, 'merged');
    assert.equal(state?.label, '已合回');
    assert.equal(state?.detail, '已合回 main（abc12345）');
    assert.equal(state?.canMerge, false);
  });

  it('冲突的任务列出冲突文件，标红并交回指挥官处理', () => {
    const state = railWorktreeState(
      task('t', {
        status: 'done',
        worktree: true,
        worktreeBranch: 'commander/aaaa1111',
        merge: { status: 'conflict', conflicts: ['src/a.ts', 'desktop/renderer/src/App.tsx'], summary: '合回 main 有冲突' },
      }),
    );
    assert.equal(state?.kind, 'conflict');
    assert.equal(state?.label, '冲突 · 2 个文件');
    assert.deepEqual(state?.conflicts, ['src/a.ts', 'desktop/renderer/src/App.tsx']);
    assert.equal(state?.canMerge, false);
  });
});
