// 并行派单卡片：同一轮派出的多个 Agent 任务合成一张卡。
// 每个格子是一个 Agent（在跑 / 等你确认 / 完成 / 失败 / 已停止），点开看它的完整结果。
// 结果回来不往对话里一条条插消息：卡片跟着任务状态实时更新，全部回来以后指挥官只说一句。
import { useState } from 'react';
import type { CommanderTaskView } from '../../../src/desktop/protocol.ts';
import { agentLogos, agentNames } from './agent-logos.ts';
import { formatTaskDuration, taskDurationMs } from './task-groups.ts';

type CellState = 'active' | 'gate' | 'done' | 'failed' | 'stopped';

function cellStateOf(task: CommanderTaskView): CellState {
  if (task.status === 'gate') return 'gate';
  if (task.status === 'done') return 'done';
  if (task.status === 'failed') return 'failed';
  if (task.status === 'stopped') return 'stopped';
  return 'active';
}

function statusText(task: CommanderTaskView, state: CellState): string {
  if (state === 'gate') return '等你确认';
  if (state === 'done') return '完成';
  if (state === 'failed') return '失败';
  if (state === 'stopped') return '已停止';
  return task.status === 'queued' ? '排队中' : '在跑…';
}

function firstLine(text: string | undefined): string {
  return (text ?? '').trim().split('\n').find((line) => line.trim())?.trim() ?? '';
}

function previewOf(task: CommanderTaskView, state: CellState): string {
  if (state === 'done') return firstLine(task.result) || '已完成';
  if (state === 'failed') return firstLine(task.error) || '任务失败';
  if (state === 'stopped') return '已停止';
  if (state === 'gate') return firstLine(task.progress) || '有个操作等你确认';
  return firstLine(task.progress) || '已派出，等它回话';
}

function detailText(task: CommanderTaskView, state: CellState): string {
  if (state === 'done') return task.result?.trim() || '（没有文字结果）';
  if (state === 'failed') return task.error?.trim() || '任务失败';
  if (state === 'stopped') return '已停止';
  if (state === 'gate') {
    return task.approval ? `${task.approval.title}\n\n${task.approval.detail}`.trim() : task.progress?.trim() || '等你确认';
  }
  return task.progress?.trim() || '还在跑…';
}

export function TaskGroupCard({ tasks }: { tasks: CommanderTaskView[] }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const sorted = [...tasks].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const states = sorted.map(cellStateOf);
  const total = sorted.length;
  const active = states.filter((state) => state === 'active').length;
  const gates = states.filter((state) => state === 'gate').length;
  const failed = states.filter((state) => state === 'failed').length;
  const stopped = states.filter((state) => state === 'stopped').length;
  const running = active + gates;
  const settled = total - running;
  const settledClean = failed === 0 && stopped === 0;
  const agentCount = new Set(sorted.map((task) => task.agent)).size;

  let pillClass = 'tg-pill is-run';
  let pillText = `${running} 个在跑`;
  if (gates > 0) {
    pillClass = 'tg-pill is-gate';
    pillText = '等你确认';
  } else if (running > 0 && settled > 0) {
    pillClass = 'tg-pill is-run';
    pillText = `${settled}/${total} 已回`;
  } else if (running === 0) {
    if (settledClean) {
      pillClass = 'tg-pill is-done';
      pillText = '✓ 全部完成';
    } else {
      pillClass = failed > 0 ? 'tg-pill is-fail' : 'tg-pill is-done';
      pillText = `已结束 ${settled}/${total}`;
    }
  }

  let foot = '回来一个更新一格，不用你盯着；全部回来我只说一句';
  if (gates > 0) {
    foot = '有个 Agent 等你确认，点开看看它在等什么';
  } else if (running === 0) {
    foot = settledClean
      ? `${total}/${total} 已回 · 结果都留在这张卡里`
      : `${total}/${total} 已结束${failed > 0 ? ` · ${failed} 个失败` : ''}${stopped > 0 ? ` · ${stopped} 个已停止` : ''}`;
  } else if (settled > 0) {
    foot = `${settled} 个已回，${running} 个还在跑`;
  }

  const openTask = openId ? sorted.find((task) => task.id === openId) : undefined;
  const openState = openTask ? cellStateOf(openTask) : undefined;
  const openDuration = openTask ? taskDurationMs(openTask) : undefined;

  return (
    <div className={`task-group${running === 0 ? ' is-settled' : ''}`} role="group" aria-label={`并行派单：${total} 个 Agent`}>
      <div className="tg-head">
        <span className="tg-icon" aria-hidden="true">
          <ParallelIcon />
        </span>
        <div className="tg-title">
          <b>并行派单 · {agentCount} 个 Agent</b>
          <small>同一轮派出 · 进度和结果都收在这张卡里</small>
        </div>
        <span className={pillClass}>{pillText}</span>
      </div>
      <div className="tg-grid">
        {sorted.map((task) => {
          const state = cellStateOf(task);
          const duration = taskDurationMs(task);
          const open = openId === task.id;
          return (
            <button
              key={task.id}
              type="button"
              className={`tg-cell is-${state}${open ? ' is-open' : ''}`}
              onClick={() => setOpenId(open ? null : task.id)}
              aria-expanded={open}
              title={`${agentNames[task.agent]}：${task.title}`}
            >
              <img className="tg-logo" src={agentLogos[task.agent]} alt="" />
              <span className="tg-cell-main">
                <span className="tg-cell-top">
                  <span className="tg-name">{agentNames[task.agent]}</span>
                  <span className={`tg-status is-${state}`}>
                    {state === 'active' ? <i className="tg-spinner" aria-hidden="true" /> : null}
                    {state === 'gate' ? <i className="tg-gate-dot" aria-hidden="true" /> : null}
                    {state === 'done' ? '✓ ' : ''}
                    {statusText(task, state)}
                  </span>
                </span>
                <span className="tg-line">
                  <span className="tg-line-text">{previewOf(task, state)}</span>
                  {duration !== undefined ? <em className="tg-time">{formatTaskDuration(duration)}</em> : null}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {openTask && openState ? (
        <div className="tg-detail">
          <div className="tg-detail-head">
            <img className="tg-logo" src={agentLogos[openTask.agent]} alt="" />
            <b>{agentNames[openTask.agent]}</b>
            <span className="tg-detail-meta">
              {openTask.title}
              {openDuration !== undefined ? ` · ${formatTaskDuration(openDuration)}` : ''}
            </span>
            <button type="button" className="tg-detail-close" onClick={() => setOpenId(null)} aria-label="收起">
              ×
            </button>
          </div>
          <p className="tg-detail-body">{detailText(openTask, openState)}</p>
        </div>
      ) : null}
      <div className="tg-foot">
        <span>{foot}</span>
        <span className="tg-hint">点 Agent 看完整结果</span>
      </div>
    </div>
  );
}

/** 四个小方块：和卡片里的 2×2 格子呼应，表示几个 Agent 同时跑。 */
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
