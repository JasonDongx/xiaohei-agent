import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CommanderTaskEvent, CommanderTaskView } from './protocol.ts';
import { needUserNoticeText, taskReportText } from './server.ts';

function task(patch: Partial<CommanderTaskView> = {}): CommanderTaskView {
  return {
    id: 'task-aaaa111111',
    title: '写共享上下文',
    goal: '改 commander.ts',
    agent: 'claude',
    workspaceId: null,
    status: 'done',
    permission: 'auto',
    worktree: false,
    createdAt: '2026-12-30T10:00:00.000Z',
    updatedAt: '2026-12-30T10:00:00.000Z',
    events: [],
    ...patch,
  };
}

describe('任务结果回传通知', () => {
  it('单个任务完成：带交付单的结构化字段，摘要和结果一样时不重复', () => {
    const text = taskReportText([
      task({
        receipt: {
          summary: '代码审查完成',
          changedFiles: ['src/desktop/commander.ts'],
          assumptions: ['任务目录固定在数据目录下'],
          blocked: ['codex 沙箱写不了数据目录'],
          artifacts: ['preview/commander-optimization.html'],
        },
        result: '代码审查完成',
        changes: [{ file: 'src/desktop/commander.ts', added: 42, removed: 7 }],
      }),
    ]);
    assert.match(text, /^\[任务完成\] 你派给 Claude Code 的任务「写共享上下文」（task-aaaa111111）已经完成。/);
    assert.match(text, /摘要：代码审查完成/);
    assert.match(text, /改动文件：src\/desktop\/commander\.ts/);
    assert.match(text, /假设：任务目录固定在数据目录下/);
    assert.match(text, /阻塞：codex 沙箱写不了数据目录/);
    assert.match(text, /产物：preview\/commander-optimization\.html/);
    assert.equal(text.includes('结果：'), false, '摘要和结果一样时不重复');
  });

  it('单个任务完成但没写 RECEIPT：改动文件用 gitChanges 兜底，结果照常给', () => {
    const text = taskReportText([task({ result: '改完啦', changes: [{ file: 'src/a.ts', added: 3, removed: 1 }] })]);
    assert.match(text, /改动文件：src\/a\.ts \+3 -1/);
    assert.match(text, /结果：\n改完啦/);
    assert.equal(text.includes('摘要：'), false);
  });

  it('单个任务完成：有交付单时只回传摘要和字段，不再贴 task.result 正文', () => {
    const result = `详细过程\n${'步骤'.repeat(1000)}`;
    const text = taskReportText([
      task({
        receipt: {
          summary: '登录页修好了',
          changedFiles: ['src/login.ts'],
          assumptions: [],
          blocked: [],
          artifacts: [],
        },
        result,
      }),
    ]);
    assert.match(text, /摘要：登录页修好了/);
    assert.match(text, /改动文件：src\/login\.ts/);
    assert.equal(text.includes('结果：'), false, '有交付单就不再贴结果正文');
    assert.equal(text.includes('详细过程'), false);
  });

  it('单个任务没写 RECEIPT：结果只截一小段，不再整段回传', () => {
    const text = taskReportText([task({ result: '很长的总结'.repeat(400) })]);
    assert.match(text, /结果：\n/);
    assert.match(text, /…结果已截断/);
    assert.ok(text.length < 1000, `回传通知太长：${text.length}`);
  });

  it('单个任务失败也带上交付单里卡住的地方', () => {
    const text = taskReportText([
      task({
        status: 'failed',
        error: '命令退出 1',
        receipt: { summary: '改了一半', changedFiles: [], assumptions: [], blocked: ['单测挂了'], artifacts: [] },
      }),
    ]);
    assert.match(text, /^\[任务失败\] 你派给 Claude Code 的任务「写共享上下文」（task-aaaa111111）失败了。/);
    assert.match(text, /原因：命令退出 1/);
    assert.match(text, /摘要：改了一半/);
    assert.match(text, /阻塞：单测挂了/);
  });

  it('并行任务：每个任务一行结果 + 一行结构化细节，已停止的简化', () => {
    const text = taskReportText([
      task({
        id: 'task-aaaa111111',
        agent: 'codex',
        title: '任务甲',
        receipt: { summary: '甲好了', changedFiles: ['src/a.ts'], assumptions: [], blocked: [], artifacts: ['preview/a.html'] },
        result: '甲好了',
      }),
      task({
        id: 'task-bbbb222222',
        agent: 'claude',
        title: '任务乙',
        status: 'failed',
        error: '编译不过',
        receipt: { summary: '乙改到一半', changedFiles: ['src/b.ts'], assumptions: [], blocked: ['缺依赖'], artifacts: [] },
      }),
      task({ id: 'task-cccc333333', agent: 'xiaohei', title: '任务丙', status: 'stopped' }),
    ]);
    assert.match(text, /^\[并行任务\] 你这一轮派出的 3 个任务都结束了：/);
    assert.match(text, /- Codex「任务甲」（task-aaaa111111）完成：甲好了\n {2}改动文件：src\/a\.ts \| 产物：preview\/a\.html/);
    assert.match(text, /- Claude Code「任务乙」（task-bbbb222222）失败：编译不过\n {2}改动文件：src\/b\.ts \| 阻塞：缺依赖/);
    assert.match(text, /- 小黑「任务丙」（task-cccc333333）已停止/);
    assert.equal((text.match(/\[并行任务\]/g) ?? []).length, 1);
  });

  it('并行任务没写 RECEIPT：用结果和 gitChanges 兜底', () => {
    const text = taskReportText([
      task({ id: 'task-aaaa111111', title: '任务甲', result: '甲好了', changes: [{ file: 'src/a.ts', added: 1, removed: 0 }] }),
      task({ id: 'task-bbbb222222', title: '任务乙', agent: 'codex', result: '' }),
    ]);
    assert.match(text, /- Claude Code「任务甲」（task-aaaa111111）完成：甲好了\n {2}改动文件：src\/a\.ts \+1 -0/);
    assert.match(text, /- Codex「任务乙」（task-bbbb222222）完成：（没有文字结果）/);
  });

  it('worktree 任务待合回且和主仓库未提交改动重叠：回传里标出冲突文件', () => {
    const text = taskReportText([
      task({
        worktree: true,
        worktreeBranch: 'commander/aaaa1111',
        merge: { status: 'pending', conflicts: ['src/a.ts'], summary: '和主仓库未提交改动重叠' },
      }),
    ]);
    assert.match(text, /worktree：分支 commander\/aaaa1111，待合回（冲突文件：src\/a\.ts）/);
  });
});

describe('need_user 里程碑提醒', () => {
  const milestone = (text: string): CommanderTaskEvent => ({
    seq: 3,
    id: 'task-aaaa111111:3',
    taskId: 'task-aaaa111111',
    at: '2026-12-30T10:02:00.000Z',
    level: 'need_user',
    text,
  });

  it('等用户确认：带上任务、确认内容、风险和该去哪里点', () => {
    const text = needUserNoticeText(
      task({
        status: 'gate',
        approval: { id: 'approval-1', title: '运行命令', detail: 'npm run build', risk: '会改产物目录', createdAt: '2026-12-30T10:02:00.000Z' },
      }),
      milestone('等你确认：运行命令'),
    );
    assert.match(text, /^\[任务需要你\] 你派给 Claude Code 的任务「写共享上下文」（task-aaaa111111）卡住了，需要用户拍板：等你确认：运行命令/);
    assert.match(text, /等你确认：运行命令（npm run build）/);
    assert.match(text, /风险：会改产物目录/);
    assert.match(text, /右栏任务卡/);
    assert.match(text, /不是用户的新指令/);
  });

  it('合回冲突：列出冲突文件，说明主仓库保持干净', () => {
    const text = needUserNoticeText(
      task({ merge: { status: 'conflict', conflicts: ['src/a.ts', 'src/b.ts'], summary: '冲了', at: '2026-12-30T10:02:00.000Z' } }),
      milestone('合回冲突：src/a.ts、src/b.ts'),
    );
    assert.match(text, /合回冲突：src\/a\.ts、src\/b\.ts/);
    assert.match(text, /冲突文件：src\/a\.ts、src\/b\.ts（主仓库保持干净，等用户处理）/);
    assert.equal(text.includes('等你确认：'), false);
  });
});
