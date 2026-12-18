// 一次定时运行从头到尾：开会话、交给 runTurn 跑、判定「无发现」归档、把结果记在会话和任务上。
// runTurn 和服务状态在 server.ts 里，这里只依赖下面这个小接口，不反过来引用 server.ts。
//
// 无人值守的权限：没人点确认，所以「要确认的操作」一律直接拒绝（工具结果是错误，模型换办法），
// 不弹卡片、不挂着等人。权限档只决定「不用确认就能做的」有多少：
//   readonly  → 手动模式：只读工具和只读命令能做，改文件、其它命令都要确认，也就都被拒
//   workspace → 自动模式：仓库里改文件不用确认，命令先过审查模型；审查要问的、高风险命令、敏感路径、.git/ 仍然被拒
// 不提供「全自动」：没人盯着的时候，网页或 MCP 里混进来的注入没人拦。
import type { ApprovalDecision, ApprovalMode, ApprovalRequest } from '../agent-guard.ts';
import {
  resultForReply,
  scheduledPrompt,
  scheduledTitle,
  summarizeReply,
  type ScheduledPermission,
  type ScheduledTask,
} from '../schedule.ts';
import type { CatalogStore } from './catalog.ts';
import type { ScheduledRunMeta, SessionView, WorkspaceView } from './protocol.ts';
import type { ScheduledRunOutcome } from './scheduler.ts';

/** 传给 runTurn 的无人值守策略。 */
export type UnattendedPolicy = {
  /** 这次运行用的确认模式，不看全局设置。 */
  mode: ApprovalMode;
  /** 权限门要问人的时候调它：一律拒绝，并记一笔。 */
  deny(request: ApprovalRequest): Promise<ApprovalDecision>;
};

const MODE_FOR_PERMISSION: Record<ScheduledPermission, ApprovalMode> = { readonly: 'manual', workspace: 'auto' };

/** 被拒的操作记在这里，运行结束后写进会话的 deniedCount 和 deniedSamples，收件箱显示「被拒 N 次」。 */
export type DenialLog = { count: number; samples: string[] };

/** 只留前几条被拒的操作，免得元数据越来越长；多出来的只计数。 */
const MAX_DENIAL_SAMPLES = 5;
const DENIAL_DETAIL_CHARS = 120;
const DENIAL_REASON_CHARS = 160;

/** 为什么被拒：优先用权限门给的理由（敏感路径、高风险命令、审查模型给的理由或没做成的原因）；没写时按权限档兑一句。 */
function denialReason(permission: ScheduledPermission, risk: string | undefined): string {
  const reason = risk?.replace(/\s+/g, ' ').trim();
  if (reason) return reason.length > DENIAL_REASON_CHARS ? `${reason.slice(0, DENIAL_REASON_CHARS)}…` : reason;
  return permission === 'readonly' ? '只读档：需要确认的操作' : '自动模式：需要确认的操作';
}

export function unattendedPolicy(permission: ScheduledPermission, log: DenialLog): UnattendedPolicy {
  return {
    mode: MODE_FOR_PERMISSION[permission],
    deny: async (request) => {
      log.count += 1;
      if (log.samples.length < MAX_DENIAL_SAMPLES) {
        // 记下哪条操作被拒，以及为什么：排查时一眼看出是审查模型有意见、没审查成，还是底线规则拦下。detail 可能很长，截断。
        const detail = request.detail.slice(0, DENIAL_DETAIL_CHARS);
        log.samples.push(`${request.title}：${detail}｜${denialReason(permission, request.risk)}`);
      }
      return 'deny';
    },
  };
}

/** runTurn 收尾的结果，和 server.ts 里的 RunOutcome 一致。 */
export type TurnResult = {
  runId: string;
  status: 'completed' | 'failed' | 'cancelled';
  error?: string;
  resumable?: boolean;
  reply?: string;
};

/** 跑一轮要的东西，server.ts 实现。 */
export type ScheduledRunHost = {
  catalog: CatalogStore;
  /** 在已建好的会话上无人值守地跑一轮。 */
  runUnattended(args: {
    session: SessionView;
    workspace: WorkspaceView | undefined;
    question: string;
    policy: UnattendedPolicy;
    signal: AbortSignal;
  }): Promise<TurnResult>;
};

export type ScheduledRunInput = {
  task: ScheduledTask;
  plannedAt: Date;
  catchUp: boolean;
  signal: AbortSignal;
  now?: () => Date;
};

/** 每个任务在「定时」页里保留的运行数。 */
const KEEP_RUNS = 30;

/**
 * 跑一次定时任务。永远不抛：开不了会话、模型出错都折成 failed 交给调度器记账。
 * 会话一建出来就带着定时元数据，所以哪怕跑到一半进程没了，下次启动收件箱里也看得到它（被标成中断）。
 */
export async function runScheduledTask(host: ScheduledRunHost, input: ScheduledRunInput): Promise<ScheduledRunOutcome> {
  const { task, plannedAt, catchUp, signal } = input;
  const now = input.now ?? (() => new Date());
  const startedAt = now();
  const { catalog } = host;

  let workspace: WorkspaceView | undefined;
  if (task.workspaceId) {
    workspace = await catalog.getWorkspace(task.workspaceId);
    if (!workspace) return { result: 'failed', summary: '任务绑定的仓库已经不在了' };
  }

  const meta: ScheduledRunMeta = {
    taskId: task.id,
    taskName: task.name,
    plannedAt: plannedAt.toISOString(),
    ...(catchUp ? { catchUp: true as const } : {}),
  };
  let session: SessionView;
  try {
    session = await catalog.createScheduledSession(task.workspaceId, scheduledTitle(task.name, plannedAt), meta, task.modelId);
  } catch (error) {
    return { result: 'failed', summary: error instanceof Error ? error.message : String(error) };
  }

  const denials: DenialLog = { count: 0, samples: [] };
  let turn: TurnResult;
  try {
    turn = await host.runUnattended({
      session,
      workspace,
      question: scheduledPrompt(task, plannedAt, startedAt, catchUp),
      policy: unattendedPolicy(task.permission, denials),
      signal,
    });
  } catch (error) {
    turn = { runId: '', status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }

  const durationMs = Math.max(0, now().getTime() - startedAt.getTime());
  const base = {
    deniedCount: denials.count,
    durationMs,
    ...(denials.samples.length ? { deniedSamples: denials.samples } : {}),
  };

  if (turn.status === 'completed') {
    const reply = turn.reply ?? '';
    const result = resultForReply(task.quiet, reply);
    const summary = result === 'none' ? '无发现' : summarizeReply(reply) || '已完成';
    await catalog.recordScheduledResult(session.id, { result, summary, ...base }).catch(() => undefined);
    // 无发现：自动归档，不打扰。归档只是收起来，设置页「已归档会话」里还能找到。
    if (result === 'none') await catalog.setSessionArchived(session.id, true).catch(() => undefined);
    await trimOldRuns(catalog, task.id).catch(() => undefined);
    return { result, sessionId: session.id, summary };
  }

  if (turn.status === 'cancelled') {
    // 超时、应用退出：会话里留着做到一半的内容，收件箱里标成中断，用户可以打开接着做。
    const summary = signal.aborted ? '运行被中止（超时或应用退出）' : '运行被停止';
    await catalog.recordScheduledResult(session.id, { result: 'interrupted', summary, ...base }).catch(() => undefined);
    return { result: 'interrupted', sessionId: session.id, summary };
  }

  // 被防打转或轮数上限截住（resumable）也算失败：会话里有「继续」的提示，但对任务来说这一次没做完，
  // 要计入连续失败，否则一个总是跑满轮数的任务永远不会被停用，每次都烧满额度。
  const summary = turn.error ? `失败：${turn.error.split('\n')[0]}` : '失败';
  await catalog.recordScheduledResult(session.id, { result: 'failed', summary, ...base }).catch(() => undefined);
  await trimOldRuns(catalog, task.id).catch(() => undefined);
  return { result: 'failed', sessionId: session.id, summary };
}

/** 一个任务的运行会话留最近 KEEP_RUNS 个，更早的归档（不删）。用户接管过的不动。 */
export async function trimOldRuns(catalog: CatalogStore, taskId: string, keep = KEEP_RUNS): Promise<void> {
  const runs = (await catalog.listSessions())
    .filter((session) => session.schedule?.taskId === taskId && !session.schedule.takenOver && !session.archivedAt)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const old of runs.slice(keep)) await catalog.setSessionArchived(old.id, true);
}
