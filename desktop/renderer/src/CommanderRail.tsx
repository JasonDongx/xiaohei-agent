// 指挥官右栏：顶部是指挥链（指挥官卡 + 四个 Agent 卡 + SVG 数据链 + 今日用量合计），
// 下面是任务列表（进行中 / 已结束，同一批并行的任务合成一张「并行 · N 个 Agent」卡）。
// 点指挥官卡看今日消耗明细，点 Agent 卡浮出详细对话（派单 / 回复 / 步骤流 + 停止 / 确认 gate / 合回 / 打开会话）。
// 指挥链下面还有一张指挥官会话的上下文用量卡：占比、分段条和压缩按钮（和对话右栏同一张卡，窄版）。
// 数据来自 App 的 commanderView（SSE 实时更新），这里只负责按设计稿的样子摆出来。
import { useCallback, useState } from 'react';
import type {
  ApprovalDecision,
  CommanderAgentId,
  CommanderTaskView,
  CommanderView,
  ContextBreakdownView,
} from '../../../src/desktop/protocol.ts';
import { DEFAULT_COMMANDER_SQUAD } from '../../../src/desktop/commander-squad.ts';
import { agentLogos, agentNames } from './agent-logos.ts';
import {
  chainAgentCards,
  commanderCardState,
  emptyTodayUsage,
  formatUsageCost,
  formatUsageTokens,
  usageMetric,
} from './commander-chain.ts';
import {
  buildRailTasks,
  railGroupSummary,
  railGroupTitle,
  railTaskRight,
  railTaskSummary,
  railWorktreeState,
  type RailTaskEntry,
} from './commander-rail.ts';
import { CommanderChain } from './CommanderChain.tsx';
import { CommanderDetail, type CommanderDetailTarget } from './CommanderDetail.tsx';
import { SquadBar } from './SquadEditor.tsx';
import { WorktreeStatus } from './CommanderWorktree.tsx';
import { UsageCard, type ContextUsage } from './ContextPanel.tsx';

type CommanderRailProps = {
  view: CommanderView | null;
  /** 当前指挥官会话的任务（App 按发起会话过滤好）；不传就用 view.tasks 全量。 */
  tasks?: CommanderTaskView[];
  /** 当前指挥官会话的队伍（成员 id 列表）；不传按默认四人算。 */
  squad?: readonly string[];
  /** 改队伍（加 / 减人）：不传就不出右栏顶部的队伍条（草稿时由 App 传草稿队伍的 setter）。 */
  onSquadChange?: (next: string[]) => void;
  /** 各角色的派单模型（只含改过的角色）；不传按默认 auto。 */
  squadModels?: Partial<Record<CommanderAgentId, string>>;
  /** 各角色可选的模型（Host 给的目录）。 */
  squadModelOptions?: Partial<Record<CommanderAgentId, string[]>>;
  onSquadModelsChange?: (next: Partial<Record<CommanderAgentId, string>>) => void;
  /** 指挥官草稿（还没建会话）：队伍条多一个「默认四人」，默认展开队伍卡。 */
  squadDraft?: boolean;
  /** 指挥官会话正在跑（正在回复 / 思考）。 */
  commanderRunning?: boolean;
  /** 点任务 / 详情里的「打开会话」时跳到它对应的会话，看完整对话。 */
  onOpenSession?: (sessionId: string) => void;
  /** 合回一个 worktree 任务（POST /api/commander/tasks/:id/merge）。 */
  onMerge?: (taskId: string) => Promise<void>;
  /** 停止一个在跑的任务（POST /api/commander/tasks/:id/stop）。 */
  onStop?: (taskId: string) => Promise<void>;
  /** 回答任务里的确认卡片（POST /api/commander/tasks/:id/approvals/:approvalId）。 */
  onDecideApproval?: (taskId: string, approvalId: string, decision: ApprovalDecision) => Promise<void>;
  /** 指挥官会话最后一次回复占了多少上下文（App 的 lastContextUsage）。 */
  usage?: ContextUsage;
  /** 指挥官会话的上下文窗口；分母（指挥官会话是 300K）。 */
  contextWindow?: number | null;
  /** 固定部分的分项估算，用来把用量条分成几段；没就画一整段。 */
  breakdown?: ContextBreakdownView | null;
  /** 手动压缩指挥官会话（App 的 compactContext）。 */
  onCompact?: () => void;
  /** 这一轮正在跑、或者同时跑的会话到了上限时压缩按钮灰掉的原因。 */
  compactBlocked?: string;
};

type MergeControls = {
  merging: Record<string, boolean>;
  errors: Record<string, string>;
  onMerge: (taskId: string) => void;
};

export function CommanderRail({
  view,
  tasks: tasksOverride,
  squad = DEFAULT_COMMANDER_SQUAD,
  onSquadChange,
  squadModels,
  squadModelOptions,
  onSquadModelsChange,
  squadDraft,
  commanderRunning,
  onOpenSession,
  onMerge,
  onStop,
  onDecideApproval,
  usage: contextUsage,
  contextWindow,
  breakdown,
  onCompact,
  compactBlocked,
}: CommanderRailProps) {
  const [detail, setDetail] = useState<CommanderDetailTarget | null>(null);
  const [taskPick, setTaskPick] = useState<Partial<Record<CommanderAgentId, string>>>({});
  const [merging, setMerging] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  const tasks = tasksOverride ?? view?.tasks ?? [];
  const agents = view?.agents ?? [];
  const usage = view?.usage ?? emptyTodayUsage();
  const now = new Date();
  const cards = chainAgentCards(agents, tasks, view?.usage, now, squad);
  const commanderState = commanderCardState(tasks, Boolean(commanderRunning), now);
  const totalMetric = usageMetric(usage.total);
  const totalZero = usage.total.tokens === 0 && usage.total.responses === 0;
  const totalCostText = totalMetric.unavailable && totalZero ? '不可用' : formatUsageCost(usage.total.costUsd);
  const { active, ended } = buildRailTasks(tasks);
  const total = active.length + ended.length;

  const closeDetail = useCallback(() => {
    setDetail(null);
    setTaskPick({});
  }, []);

  const runMerge = (taskId: string) => {
    if (!onMerge || merging[taskId]) return;
    setMerging((prev) => ({ ...prev, [taskId]: true }));
    setErrors((prev) => {
      if (!(taskId in prev)) return prev;
      const next = { ...prev };
      delete next[taskId];
      return next;
    });
    void onMerge(taskId)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        setErrors((prev) => ({ ...prev, [taskId]: message }));
      })
      .finally(() => {
        setMerging((prev) => {
          const next = { ...prev };
          delete next[taskId];
          return next;
        });
      });
  };
  const controls: MergeControls = { merging, errors, onMerge: runMerge };

  return (
    <aside className="commander-rail" aria-label="指挥链与任务">
      <header className="cr-top">
        <div className="cr-top-row">
          <h2>指挥链</h2>
          <div className="cr-top-total" title={usage.total.note ?? '按模型目录单价估算（美元）'}>
            <span className="cr-top-label">今日合计</span>
            <span className="cr-top-val">
              <b>{formatUsageTokens(usage.total.tokens)}</b> tok <i>·</i>{' '}
              <b className={totalMetric.unavailable ? 'is-warn' : undefined}>{totalCostText}</b>
            </span>
          </div>
        </div>
        <div className="cr-top-subrow">
          <p>今日 0:00 起 · 指挥官 + 四个 Agent</p>
          <span className="cr-top-sub">{usage.date} · 跨天归零</span>
        </div>
        {onSquadChange ? (
          <SquadBar
            squad={squad}
            onChange={onSquadChange}
            models={squadModels}
            modelOptions={squadModelOptions}
            onModelsChange={onSquadModelsChange}
            draft={squadDraft}
          />
        ) : null}
      </header>

      <div className="commander-rail-scroll">
        <section className="cr-chain" aria-label="指挥链">
          <CommanderChain
            cards={cards}
            commanderState={commanderState}
            commanderUsage={usage.commander}
            onOpenCommander={() => setDetail({ kind: 'commander' })}
            onOpenAgent={(agentId) => setDetail({ kind: 'agent', agentId })}
          />
        </section>

        <UsageCard
          compact
          usage={contextUsage ?? null}
          contextWindow={contextWindow ?? null}
          breakdown={breakdown ?? null}
          onCompact={onCompact}
          compactBlocked={compactBlocked}
        />

        <section className="cr-section" aria-label="任务">
          <div className="cr-head">
            <span className="cr-title">任务</span>
            <span className="cr-count">{total}</span>
          </div>
          {total === 0 ? (
            <p className="cr-empty">还没有任务。在下面说一句，或 @ 一个 Agent 派一单。</p>
          ) : null}
          {active.length > 0 ? (
            <>
              <div className="cr-gh">
                <i className="cr-gdot is-run" aria-hidden="true" />
                进行中
                <span className="cr-gn">{active.length} 组</span>
              </div>
              {active.map((entry) => (
                <RailTaskCard key={entry.key} entry={entry} onOpenSession={onOpenSession} controls={controls} />
              ))}
            </>
          ) : null}
          {ended.length > 0 ? (
            <>
              <div className="cr-gh">
                <i className="cr-gdot is-done" aria-hidden="true" />
                已结束
                <span className="cr-gn">{ended.length}</span>
              </div>
              {ended.map((entry) => (
                <RailTaskCard key={entry.key} entry={entry} onOpenSession={onOpenSession} controls={controls} />
              ))}
            </>
          ) : null}
        </section>

        <p className="cr-foot">并行派单只占一张卡：进度和结果都在卡里；全部回来后，指挥官在对话里只说一句。</p>
      </div>

      {detail ? (
        <CommanderDetail
          detail={detail}
          agents={agents}
          tasks={tasks}
          usage={usage}
          squad={squad}
          commanderRunning={Boolean(commanderRunning)}
          {...(detail.kind === 'agent' && taskPick[detail.agentId]
            ? { selectedTaskId: taskPick[detail.agentId] }
            : {})}
          onSelectTask={(agentId, taskId) => setTaskPick((prev) => ({ ...prev, [agentId]: taskId }))}
          onOpenAgentTask={(agentId, taskId) => {
            setTaskPick((prev) => ({ ...prev, [agentId]: taskId }));
            setDetail({ kind: 'agent', agentId });
          }}
          onClose={closeDetail}
          onOpenSession={onOpenSession}
          onStop={onStop}
          onDecideApproval={onDecideApproval}
          onMerge={onMerge}
        />
      ) : null}
    </aside>
  );
}

function RailTaskCard({
  entry,
  onOpenSession,
  controls,
}: {
  entry: RailTaskEntry;
  onOpenSession?: (sessionId: string) => void;
  controls: MergeControls;
}) {
  if (entry.kind === 'group') {
    const agents = new Set(entry.tasks.map((task) => task.agent)).size;
    const worktreeTasks = entry.tasks.filter((task) => railWorktreeState(task));
    return (
      <div className={`cr-task is-group${entry.active ? '' : ' is-done'}`}>
        <span className="cr-par-icon" aria-hidden="true">
          <ParallelIcon />
        </span>
        <div className="cr-task-main">
          <div className="cr-task-top">
            并行 · {agents} 个 Agent
            <span className="cr-tt">
              {entry.settled}/{entry.total}
            </span>
          </div>
          <div className="cr-task-title">{railGroupTitle(entry)}</div>
          <div className="cr-task-sub">{railGroupSummary(entry)}</div>
          {worktreeTasks.length > 0 ? (
            <div className="cr-wt-list">
              {worktreeTasks.map((task) => (
                <div className="cr-wt-row" key={task.id}>
                  <div className="cr-wt-who">
                    <span>{agentNames[task.agent]}</span>
                    <span className="cr-wt-title" title={task.title}>
                      {task.title}
                    </span>
                  </div>
                  <WorktreeStatus
                    task={task}
                    merging={Boolean(controls.merging[task.id])}
                    error={controls.errors[task.id]}
                    onMerge={controls.onMerge}
                  />
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  const task = entry.tasks[0]!;
  const sessionId = task.sessionId;
  const clickable = Boolean(sessionId && onOpenSession);
  const worktree = railWorktreeState(task);
  const body = (
    <>
      <img className="cr-logo" src={agentLogos[task.agent]} alt="" />
      <div className="cr-task-main">
        <div className="cr-task-top">
          {agentNames[task.agent]}
          <span className="cr-tt">{railTaskRight(task)}</span>
        </div>
        <div className="cr-task-title">{task.title}</div>
        <div className="cr-task-sub">{railTaskSummary(task)}</div>
      </div>
    </>
  );
  const className = `cr-task is-single is-${task.status}${clickable ? ' is-clickable' : ''}`;
  return (
    <div className={className}>
      {clickable && sessionId ? (
        <button
          type="button"
          className="cr-task-hit"
          onClick={() => onOpenSession?.(sessionId)}
          title="打开这个任务的完整对话"
        >
          {body}
        </button>
      ) : (
        <div className="cr-task-hit">{body}</div>
      )}
      {worktree ? (
        <div className="cr-wt-single">
          <WorktreeStatus
            task={task}
            merging={Boolean(controls.merging[task.id])}
            error={controls.errors[task.id]}
            onMerge={controls.onMerge}
          />
        </div>
      ) : null}
    </div>
  );
}

/** 四个小方块：和对话里并行卡的图标一样，表示几个 Agent 同时跑。 */
function ParallelIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.8" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.8" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.8" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.8" />
    </svg>
  );
}
