// worktree 任务的「待合回 / 已合回 / 冲突」状态块：右栏任务卡和 Agent 详情里共用。
import type { CommanderTaskView } from '../../../src/desktop/protocol.ts';
import { railWorktreeState } from './commander-rail.ts';

type WorktreeStatusProps = {
  task: CommanderTaskView;
  /** 正在合回中（按钮禁用 + 文案变「合回中…」）。 */
  merging?: boolean;
  /** 合回失败的原因。 */
  error?: string;
  onMerge?: (taskId: string) => void;
};

/** 一张卡 / 一个详情里的 worktree 状态：标签、分支、冲突文件和「合回」按钮。没有 worktree 的任务不渲染。 */
export function WorktreeStatus({ task, merging, error, onMerge }: WorktreeStatusProps) {
  const state = railWorktreeState(task);
  if (!state) return null;
  return (
    <div className={`cr-wt is-${state.kind}`} title={state.detail}>
      <div className="cr-wt-line">
        <span className="cr-wt-badge">{state.label}</span>
        {state.branch ? (
          <code className="cr-wt-branch" title={state.branch}>
            {state.branch}
          </code>
        ) : null}
        {state.canMerge && onMerge ? (
          <button
            type="button"
            className="cr-wt-merge"
            disabled={Boolean(merging)}
            onClick={(event) => {
              event.stopPropagation();
              onMerge(task.id);
            }}
            title="把 worktree 分支合回 base 分支"
          >
            {merging ? '合回中…' : '合回'}
          </button>
        ) : null}
      </div>
      {state.conflicts.length > 0 ? (
        <div className="cr-wt-conflicts" title={state.conflicts.join('\n')}>
          冲突文件：{state.conflicts.slice(0, 3).join('、')}
          {state.conflicts.length > 3 ? ` 等 ${state.conflicts.length} 个` : ''}
        </div>
      ) : null}
      {state.kind === 'conflict' ? <div className="cr-wt-hint">交回指挥官处理</div> : null}
      {state.kind === 'pending' && state.conflicts.length > 0 ? (
        <div className="cr-wt-hint">和主仓库未提交改动重叠，处理后再点合回</div>
      ) : null}
      {error ? <div className="cr-wt-error">{error}</div> : null}
    </div>
  );
}
