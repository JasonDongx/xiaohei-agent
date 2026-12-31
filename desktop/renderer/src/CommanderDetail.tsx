// 点指挥链上的卡片浮出的详细卡片：
// - 点 Agent 卡：指挥官的派单（goal）、Agent 的回复（result）、步骤流（events），以及停止 / 确认 gate / 合回 / 打开会话；
// - 点指挥官卡：今日消耗明细（指挥官 + 四个 Agent）和今日派单概况。
// 单纯浮窗：不加背景遮罩，点关闭 / 回到主对话或按 Esc 回到主对话。
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  ApprovalDecision,
  CommanderAgentId,
  CommanderAgentView,
  CommanderTaskView,
  CommanderTodayUsageView,
  CommanderUsageView,
} from '../../../src/desktop/protocol.ts';
import { agentLogos, commanderLogo } from './agent-logos.ts';
import {
  CHAIN_AGENT_IDS,
  CHAIN_AGENT_NAMES,
  CHAIN_AGENT_ROLES,
  chainStateText,
  commanderCardState,
  defaultTaskForAgent,
  emptyUsageView,
  formatClock,
  formatUsageCost,
  formatUsageTokens,
  isActiveTask,
  permissionText,
  taskStateOf,
  taskStatusText,
  tasksCreatedToday,
  tasksForAgent,
  todayTaskStats,
  usageHint,
  usageMetric,
  usagePercent,
  type ChainAgentState,
} from './commander-chain.ts';
import { FALLBACK_COMMANDER_AGENTS } from './commander-rail.ts';
import { DEFAULT_COMMANDER_SQUAD, squadMembers } from '../../../src/desktop/commander-squad.ts';
import { WorktreeStatus } from './CommanderWorktree.tsx';

export type CommanderDetailTarget = { kind: 'commander' } | { kind: 'agent'; agentId: CommanderAgentId };

type CommanderDetailProps = {
  detail: CommanderDetailTarget;
  agents: readonly CommanderAgentView[];
  tasks: readonly CommanderTaskView[];
  usage: CommanderTodayUsageView;
  /** 当前指挥官会话的队伍；Agent 详情的顶部按它出成员 Tab。不传按默认四人算。 */
  squad?: readonly string[];
  commanderRunning: boolean;
  /** 用户在这个 Agent 的任务页签里选的哪个任务；没选就看当前任务。 */
  selectedTaskId?: string;
  onSelectTask: (agentId: CommanderAgentId, taskId: string) => void;
  /** 指挥官明细里点今日派单某一行：跳到那个 Agent 的详情并选中该任务。 */
  onOpenAgentTask: (agentId: CommanderAgentId, taskId: string) => void;
  onClose: () => void;
  onOpenSession?: (sessionId: string) => void;
  onStop?: (taskId: string) => Promise<void>;
  onDecideApproval?: (taskId: string, approvalId: string, decision: ApprovalDecision) => Promise<void>;
  onMerge?: (taskId: string) => Promise<void>;
};

export function CommanderDetail(props: CommanderDetailProps) {
  const { onClose } = props;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const label =
    props.detail.kind === 'commander'
      ? '指挥官今日消耗明细'
      : `${CHAIN_AGENT_NAMES[props.detail.agentId]} 详细对话`;
  return createPortal(
    <div className="cr-detail-layer">
      <div className="cr-detail-panel" role="dialog" aria-modal="false" aria-label={label}>
        {props.detail.kind === 'commander' ? (
          <CommanderConsumeDetail
            tasks={props.tasks}
            usage={props.usage}
            commanderRunning={props.commanderRunning}
            onOpenAgentTask={props.onOpenAgentTask}
            onClose={props.onClose}
          />
        ) : (
          <AgentDetail
            agentId={props.detail.agentId}
            agents={props.agents}
            tasks={props.tasks}
            usage={props.usage}
            squad={props.squad ?? DEFAULT_COMMANDER_SQUAD}
            selectedTaskId={props.selectedTaskId}
            onSelectTask={props.onSelectTask}
            onClose={props.onClose}
            onOpenSession={props.onOpenSession}
            onStop={props.onStop}
            onDecideApproval={props.onDecideApproval}
            onMerge={props.onMerge}
          />
        )}
      </div>
    </div>,
    document.body,
  );
}

// ---- 指挥官：今日消耗明细 ----

function CommanderConsumeDetail({
  tasks,
  usage,
  commanderRunning,
  onOpenAgentTask,
  onClose,
}: {
  tasks: readonly CommanderTaskView[];
  usage: CommanderTodayUsageView;
  commanderRunning: boolean;
  onOpenAgentTask: (agentId: CommanderAgentId, taskId: string) => void;
  onClose: () => void;
}) {
  const now = new Date();
  const state = commanderCardState(tasks, commanderRunning, now);
  const stats = todayTaskStats(tasks, now);
  const commanderMetric = usageMetric(usage.commander);
  const totalMetric = usageMetric(usage.total);
  const rows: { key: string; name: string; usage: CommanderUsageView }[] = [
    { key: 'commander', name: '指挥官 · 自己', usage: usage.commander },
    ...CHAIN_AGENT_IDS.map((id) => ({
      key: id,
      name: CHAIN_AGENT_NAMES[id],
      usage: usage.agents[id] ?? emptyUsageView(),
    })),
  ];
  const notes = rows.filter((row) => row.usage.note).map((row) => `${row.name}：${row.usage.note}`);
  const todayTasks = tasksCreatedToday(tasks, now).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const totalZero = usage.total.tokens === 0 && usage.total.responses === 0;
  const bigCost = totalMetric.unavailable && totalZero ? '不可用' : formatUsageCost(usage.total.costUsd);

  return (
    <>
      <div className="cr-detail-head">
        <img className="cr-avatar cr-detail-avatar" src={commanderLogo} alt="" />
        <div className="cr-detail-id">
          <div className="cr-detail-name">指挥官</div>
          <div className={`cr-detail-sub${state.working ? ' is-working' : state.paused ? ' is-paused' : ''}`}>
            <i className="cr-dot" aria-hidden="true" />
            <span>{state.statusText}</span>
          </div>
        </div>
        <div className="cr-detail-metrics">
          <div className="cr-dm" title={usageHint(usage.commander) ?? '今日 0:00 起累计'}>
            <span>今日 TOKENS</span>
            <b>{formatUsageTokens(usage.commander.tokens)}</b>
          </div>
          <div className="cr-dm" title={usageHint(usage.commander) ?? '按模型目录单价估算（美元）'}>
            <span>今日成本</span>
            <b>{commanderMetric.costText}</b>
          </div>
          <button type="button" className="cr-close-btn" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
      </div>

      <div className="cr-detail-body">
        <div className="cr-sec-label">今日消耗 · 本地 {usage.date} 0:00 起</div>
        <div className="cr-consume-top">
          <span className="cr-big">{formatUsageTokens(usage.total.tokens)}</span>
          <span className="cr-unit">tokens</span>
          <span className="cr-sep">·</span>
          <span className="cr-big">{bigCost}</span>
          <span className="cr-unit">成本</span>
        </div>
        <div className="cr-consume-list">
          {rows.map((row) => {
            const metric = usageMetric(row.usage);
            const percent = usagePercent(usage.total.tokens, row.usage.tokens);
            return (
              <div className="cr-consume-row" key={row.key} title={usageHint(row.usage)}>
                <span className="cr-c-name">{row.name}</span>
                <span className="cr-c-pct">{percent}%</span>
                <span className="cr-c-tok">{metric.tokensText} tok</span>
                <span className={`cr-c-cost${metric.unavailable ? ' is-unavailable' : ''}`}>{metric.costText}</span>
              </div>
            );
          })}
        </div>
        {notes.map((note) => (
          <p className="cr-consume-warn" key={note}>
            {note}
          </p>
        ))}
        <p className="cr-consume-note">
          口径：今日 0:00（本地日期）起累计，跨天自动归零。指挥官和小黑按会话记录里每次模型响应的 usage 统计，外部 CLI
          取输出里自报的用量（拿不到就标「不可用」，不冒充 0）。费用按模型目录单价估算（美元），不是网关实际扣款。
        </p>

        <div className="cr-sec-label">今日派单</div>
        {stats.total === 0 ? (
          <p className="cr-empty">今天还没有派单。在下面跟指挥官说一句，或 @ 一个 Agent 派一单。</p>
        ) : (
          <>
            <div className="cr-stat-chips">
              <span className="cr-stat-chip is-total">
                派单 <b>{stats.total}</b>
              </span>
              {stats.done > 0 ? (
                <span className="cr-stat-chip is-done">
                  完成 <b>{stats.done}</b>
                </span>
              ) : null}
              {stats.running > 0 ? (
                <span className="cr-stat-chip is-run">
                  在跑 <b>{stats.running}</b>
                </span>
              ) : null}
              {stats.gate > 0 ? (
                <span className="cr-stat-chip is-gate">
                  等你确认 <b>{stats.gate}</b>
                </span>
              ) : null}
              {stats.failed > 0 ? (
                <span className="cr-stat-chip is-fail">
                  失败 <b>{stats.failed}</b>
                </span>
              ) : null}
              {stats.stopped > 0 ? (
                <span className="cr-stat-chip">
                  已停止 <b>{stats.stopped}</b>
                </span>
              ) : null}
            </div>
            <div className="cr-today-tasks">
              {todayTasks.slice(0, 8).map((task) => (
                <button
                  key={task.id}
                  type="button"
                  className="cr-today-task"
                  onClick={() => onOpenAgentTask(task.agent, task.id)}
                  title={`${CHAIN_AGENT_NAMES[task.agent]}：${task.title}。点开看详细对话`}
                >
                  <img className="cr-logo" src={agentLogos[task.agent]} alt="" />
                  <span className="cr-tt-agent">{CHAIN_AGENT_NAMES[task.agent]}</span>
                  <span className="cr-tt-title">{task.title}</span>
                  <span className={`cr-tt-status is-${taskStateOf(task)}`}>{taskStatusText(task)}</span>
                </button>
              ))}
              {todayTasks.length > 8 ? (
                <p className="cr-consume-note">还有 {todayTasks.length - 8} 单，在右侧任务列表里看。</p>
              ) : null}
            </div>
          </>
        )}
      </div>

      <div className="cr-detail-foot">
        <span className="cr-detail-hint">Esc 关闭</span>
        <button type="button" className="cr-btn-green" onClick={onClose}>
          回到主对话
        </button>
      </div>
    </>
  );
}

// ---- Agent：详细对话 ----

function AgentDetail({
  agentId,
  agents,
  tasks,
  usage,
  squad,
  selectedTaskId,
  onSelectTask,
  onClose,
  onOpenSession,
  onStop,
  onDecideApproval,
  onMerge,
}: {
  agentId: CommanderAgentId;
  agents: readonly CommanderAgentView[];
  tasks: readonly CommanderTaskView[];
  usage: CommanderTodayUsageView;
  squad: readonly string[];
  selectedTaskId?: string;
  onSelectTask: (agentId: CommanderAgentId, taskId: string) => void;
  onClose: () => void;
  onOpenSession?: (sessionId: string) => void;
  onStop?: (taskId: string) => Promise<void>;
  onDecideApproval?: (taskId: string, approvalId: string, decision: ApprovalDecision) => Promise<void>;
  onMerge?: (taskId: string) => Promise<void>;
}) {
  const now = new Date();
  const agent =
    agents.find((item) => item.id === agentId) ?? FALLBACK_COMMANDER_AGENTS.find((item) => item.id === agentId);
  const role = CHAIN_AGENT_ROLES[agentId];
  const agentUsage = usage.agents[agentId] ?? emptyUsageView();
  const metric = usageMetric(agentUsage);
  // 这类角色在队伍里的成员：多于 1 人时顶部出一排 Tab（全部 / 小黑 1 / 小黑 2），按成员筛任务。
  const members = squadMembers(squad).filter((member) => member.kind === agentId);
  const firstMemberId = members[0]?.id;
  const [memberPick, setMemberPick] = useState<string>('all');
  useEffect(() => {
    setMemberPick('all');
  }, [agentId]);
  const scopedTasks =
    memberPick === 'all'
      ? tasks
      : tasks.filter(
          (item) =>
            item.agent === agentId &&
            (item.memberId === memberPick || (!item.memberId && memberPick === firstMemberId)),
        );
  const mine = tasksForAgent(scopedTasks, agentId);
  const pinned = selectedTaskId ? mine.find((task) => task.id === selectedTaskId) : undefined;
  const task = pinned ?? defaultTaskForAgent(scopedTasks, agentId, now);
  const state: ChainAgentState = task ? taskStateOf(task) : agent?.available === false ? 'unavailable' : 'idle';
  const statusText = task ? taskStatusText(task) : chainStateText(state);
  const [busy, setBusy] = useState<string | undefined>(undefined);
  const [actionError, setActionError] = useState('');
  const [merging, setMerging] = useState(false);
  const [mergeError, setMergeError] = useState('');
  const taskId = task?.id;

  useEffect(() => {
    setBusy(undefined);
    setActionError('');
    setMerging(false);
    setMergeError('');
  }, [taskId]);

  const stopTask = () => {
    if (!task || !onStop || busy) return;
    setBusy('stop');
    setActionError('');
    void onStop(task.id)
      .catch((caught: unknown) => setActionError(errorText(caught)))
      .finally(() => setBusy(undefined));
  };

  const decideApproval = (decision: ApprovalDecision) => {
    if (!task?.approval || !onDecideApproval || busy) return;
    setBusy(decision);
    setActionError('');
    void onDecideApproval(task.id, task.approval.id, decision)
      .catch((caught: unknown) => setActionError(errorText(caught)))
      .finally(() => setBusy(undefined));
  };

  const mergeTask = () => {
    if (!task || !onMerge || merging) return;
    setMerging(true);
    setMergeError('');
    void onMerge(task.id)
      .catch((caught: unknown) => setMergeError(errorText(caught)))
      .finally(() => setMerging(false));
  };

  const events = task?.events ?? [];
  const gate = task?.status === 'gate' ? task.approval : undefined;
  const changes = task?.changes ?? [];
  const added = changes.reduce((sum, change) => sum + change.added, 0);
  const removed = changes.reduce((sum, change) => sum + change.removed, 0);
  const openSession = () => {
    if (task?.sessionId) onOpenSession?.(task.sessionId);
  };

  return (
    <>
      <div className="cr-detail-head">
        <img className="cr-avatar cr-detail-avatar" src={agentLogos[agentId]} alt="" />
        <div className="cr-detail-id">
          <div className="cr-detail-name">
            {CHAIN_AGENT_NAMES[agentId]} <span className="cr-role-tag">{role}</span>
          </div>
          <div className={`cr-detail-sub is-${state}`}>
            <i className="cr-dot" aria-hidden="true" />
            <span>
              {statusText}
              {task ? ` · ${task.title}` : agent?.detail ? ` · ${agent.detail}` : ''}
            </span>
          </div>
        </div>
        <div className="cr-detail-metrics">
          <div className="cr-dm" title={usageHint(agentUsage) ?? '今日 0:00 起累计'}>
            <span>今日 TOKENS</span>
            <b>{formatUsageTokens(agentUsage.tokens)}</b>
          </div>
          <div className="cr-dm" title={usageHint(agentUsage) ?? '按模型目录单价估算（美元）'}>
            <span>今日成本</span>
            <b>{metric.costText}</b>
          </div>
          <button type="button" className="cr-close-btn" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
      </div>

      {members.length > 1 ? (
        <div className="cr-dt-members" role="tablist" aria-label={`${CHAIN_AGENT_NAMES[agentId]} 队伍成员`}>
          <button
            type="button"
            role="tab"
            aria-selected={memberPick === 'all'}
            className={`cr-dt-member${memberPick === 'all' ? ' is-on' : ''}`}
            onClick={() => setMemberPick('all')}
          >
            全部
          </button>
          {members.map((member) => (
            <button
              key={member.id}
              type="button"
              role="tab"
              aria-selected={memberPick === member.id}
              className={`cr-dt-member${memberPick === member.id ? ' is-on' : ''}`}
              onClick={() => setMemberPick(member.id)}
            >
              {member.name}
            </button>
          ))}
        </div>
      ) : null}

      {!task ? (
        <div className="cr-detail-empty">
          <img className="cr-de-avatar" src={agentLogos[agentId]} alt="" />
          <p>{agent?.available === false ? `${CHAIN_AGENT_NAMES[agentId]} 现在不能派单。` : '还没有派单。'}</p>
          <p className="cr-de-sub">
            {agent?.available === false
              ? agent.detail
              : '跟指挥官说一句，它判断适合谁就会把活派过来。'}
          </p>
        </div>
      ) : (
        <div className="cr-detail-body">
          {mine.length > 1 ? (
            <div className="cr-dt-tasks" role="tablist" aria-label={`${CHAIN_AGENT_NAMES[agentId]} 的任务`}>
              {mine.slice(0, 12).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={item.id === task.id}
                  className={`cr-task-chip is-${taskStateOf(item)}${item.id === task.id ? ' is-on' : ''}`}
                  onClick={() => onSelectTask(agentId, item.id)}
                  title={`${taskStatusText(item)} · ${item.title}`}
                >
                  <i className="cr-dot" aria-hidden="true" />
                  <span>{item.title}</span>
                </button>
              ))}
              {mine.length > 12 ? (
                <span className="cr-task-chip-note">另 {mine.length - 12} 单在右侧任务里</span>
              ) : null}
            </div>
          ) : null}

          <div className="cr-dlg-row">
            <img className="cr-dlg-avatar" src={commanderLogo} alt="" />
            <div className="cr-dlg-main">
              <div className="cr-dlg-meta">
                指挥官 · 派单{task.parentTaskId ? ' · 续聊' : ''} · {formatClock(task.createdAt)}
              </div>
              <div className="cr-dlg-text">{task.goal}</div>
              <div className="cr-task-meta-line">
                {task.workspaceName?.trim() || '自由对话'} · 权限 {permissionText(task.permission)}
                {task.model ? ` · 模型 ${task.model}` : ''}
                {task.worktree ? ' · 独立 worktree' : ''} · {task.id}
              </div>
            </div>
          </div>

          {gate ? (
            <div
              className={`cr-gate${gate.risk ? ' is-risky' : ''}`}
              role="group"
              aria-label={`需要确认：${gate.title}`}
            >
              <div className="cr-gate-head">
                <strong>{gate.title}</strong>
              </div>
              {gate.risk ? <p className="cr-gate-risk">{gate.risk}</p> : null}
              {gate.detail ? <pre className="cr-gate-detail">{gate.detail}</pre> : null}
              <div className="cr-gate-actions">
                <button
                  type="button"
                  className="cr-btn-green"
                  disabled={busy !== undefined}
                  onClick={() => decideApproval('allow')}
                >
                  {busy === 'allow' ? '提交中…' : '允许'}
                </button>
                <button
                  type="button"
                  className="cr-btn"
                  disabled={busy !== undefined}
                  onClick={() => decideApproval('deny')}
                >
                  {busy === 'deny' ? '提交中…' : '拒绝'}
                </button>
                {task.sessionId && onOpenSession ? (
                  <button type="button" className="cr-btn is-ghost" onClick={openSession}>
                    去会话里处理
                  </button>
                ) : null}
              </div>
              {actionError ? (
                <p className="cr-error" role="alert">
                  {actionError}
                </p>
              ) : null}
            </div>
          ) : null}

          <AgentReply task={task} agentId={agentId} statusText={statusText} />

          <div className="cr-steps-block">
            <div className="cr-steps-head">
              <span>执行步骤</span>
              <b>{stepProgress(task)}</b>
            </div>
            {events.length === 0 ? (
              <div className="cr-step is-pending">
                <span className="cr-step-main">
                  <span className="cr-step-title">还没有步骤记录</span>
                </span>
              </div>
            ) : (
              events.map((event, index) => {
                const stepState = stepStateOf(task, index, events.length);
                return (
                  <div className={`cr-step is-${stepState}`} key={event.id || `${event.seq}-${index}`}>
                    <span className="cr-step-icon" aria-hidden="true">
                      {stepState === 'done' ? (
                        <CheckIcon />
                      ) : stepState === 'current' ? (
                        <span className="cr-spinner" />
                      ) : (
                        <span className="cr-step-dot" />
                      )}
                    </span>
                    <div className="cr-step-main">
                      <div className="cr-step-title">
                        {event.text}
                        {event.level === 'need_user' ? <span className="cr-step-need">需你拍板</span> : null}
                      </div>
                    </div>
                    <span className="cr-step-time">{formatClock(event.at)}</span>
                  </div>
                );
              })
            )}
          </div>

          {task.usage && !task.usage.unavailable ? (
            <p className="cr-consumed-line">
              本单用量：{formatUsageTokens(task.usage.tokens)} tok · {formatUsageCost(task.usage.costUsd)}
            </p>
          ) : null}
          {task.usage?.unavailable ? (
            <p className="cr-consumed-line">本单输出里没解析到 usage（今日用量按 0 记，已标注不可用）。</p>
          ) : null}
          {changes.length > 0 ? (
            <p className="cr-consumed-line">
              改动：{changes.length} 个文件（+{added} −{removed}）
            </p>
          ) : null}

          <WorktreeStatus
            task={task}
            merging={merging}
            error={mergeError || undefined}
            onMerge={onMerge ? () => mergeTask() : undefined}
          />

          {actionError && !gate ? (
            <p className="cr-error" role="alert">
              {actionError}
            </p>
          ) : null}
        </div>
      )}

      <div className="cr-detail-foot">
        <span className="cr-detail-hint">Esc 关闭</span>
        <div className="cr-detail-actions">
          {task && isActiveTask(task) && onStop ? (
            <button
              type="button"
              className="cr-btn is-danger"
              disabled={busy !== undefined}
              onClick={stopTask}
              title="停止这个任务"
            >
              {busy === 'stop' ? '停止中…' : '停止任务'}
            </button>
          ) : null}
          {task?.sessionId && onOpenSession ? (
            <button type="button" className="cr-btn" onClick={openSession} title="打开这个任务对应的会话，看完整对话">
              打开会话
            </button>
          ) : null}
          <button type="button" className="cr-btn-green" onClick={onClose}>
            回到主对话
          </button>
        </div>
      </div>
    </>
  );
}

/** Agent 的回复：完成 / 失败是气泡，进行中显示当前进度一句话。 */
function AgentReply({
  task,
  agentId,
  statusText,
}: {
  task: CommanderTaskView;
  agentId: CommanderAgentId;
  statusText: string;
}) {
  const name = CHAIN_AGENT_NAMES[agentId];
  const avatar = <img className="cr-dlg-avatar" src={agentLogos[agentId]} alt="" />;
  if (task.status === 'done') {
    return (
      <div className="cr-dlg-row is-right">
        <div className="cr-dlg-main is-right">
          <div className="cr-dlg-meta">
            {name} · 完成 · {formatClock(task.endedAt)}
          </div>
          <div className="cr-dlg-bubble is-final">{task.result?.trim() || '（没有文字结果）'}</div>
        </div>
        {avatar}
      </div>
    );
  }
  if (task.status === 'failed') {
    return (
      <div className="cr-dlg-row is-right">
        <div className="cr-dlg-main is-right">
          <div className="cr-dlg-meta">
            {name} · 失败 · {formatClock(task.endedAt)}
          </div>
          <div className="cr-dlg-bubble is-error">{task.error?.trim() || '任务失败'}</div>
        </div>
        {avatar}
      </div>
    );
  }
  if (task.status === 'stopped') {
    return (
      <div className="cr-dlg-row is-right">
        <div className="cr-dlg-main is-right">
          <div className="cr-dlg-meta">
            {name} · 已停止 · {formatClock(task.endedAt)}
          </div>
          <div className="cr-dlg-bubble is-muted">任务已停止。</div>
        </div>
        {avatar}
      </div>
    );
  }
  const line =
    task.status === 'gate'
      ? `等你确认：${task.approval?.title ?? '有个操作需要你确认'}`
      : task.progress?.trim() || (task.status === 'queued' ? '排队中，等前面的活干完。' : '已派出，等它回话。');
  return (
    <div className="cr-dlg-row is-right">
      <div className="cr-dlg-main is-right">
        <div className="cr-dlg-meta">
          {name} · {statusText}
        </div>
        <div className="cr-dlg-bubble">{line}</div>
      </div>
      {avatar}
    </div>
  );
}

function stepStateOf(
  task: CommanderTaskView,
  index: number,
  total: number,
): 'done' | 'current' | 'paused' | 'pending' {
  const last = index === total - 1;
  if (task.status === 'running' || task.status === 'queued') return last ? 'current' : 'done';
  if (task.status === 'gate') return last ? 'paused' : 'done';
  if (task.status === 'failed' || task.status === 'stopped') return last ? 'paused' : 'done';
  return 'done';
}

function stepProgress(task: CommanderTaskView): string {
  const total = task.events.length;
  if (total === 0) return '0 条';
  const done = task.status === 'done' ? total : Math.max(0, total - 1);
  return `${done} / ${total}`;
}

function CheckIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path
        d="M2.2 6.4 4.8 9 9.8 3.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function errorText(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}
