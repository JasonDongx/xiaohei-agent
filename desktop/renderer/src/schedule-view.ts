// 「定时」页的数据整理：从会话列表里挑出收件箱和每个任务的运行历史，决定侧栏里哪些会话列出来、归哪一组。
// 纯函数，页面组件只管画。
import type { ScheduledRunMeta, SessionView } from '../../../src/desktop/protocol.ts';

/**
 * 定时任务开出来的会话（含用户接管过的）：侧栏把它们收进单独的「定时任务」组，不混进仓库或时间分组。
 * 用户在里面发了话（takenOver）也留在这个组里，只是不再进收件箱。
 */
export function isScheduledRun(session: SessionView): boolean {
  return Boolean(session.schedule);
}

/**
 * 会话要不要列在侧栏里。只有一种不列：定时任务还在跑、还没有结果的运行。
 * 那时没有结果可看，跑完才出现，和「定时」页的收件箱一致。
 */
export function showsInSidebar(session: SessionView): boolean {
  const meta = session.schedule;
  if (!meta || meta.takenOver) return true;
  return !session.activeRun || Boolean(meta.result);
}

/** 收件箱里的一行：还没归档、没被接管、有结果的定时会话。「无发现」自动归档了，不会在这里。 */
export type InboxEntry = { session: SessionView; meta: ScheduledRunMeta; unread: boolean };

export function inboxEntries(sessions: readonly SessionView[]): InboxEntry[] {
  const entries: InboxEntry[] = [];
  for (const session of sessions) {
    const meta = session.schedule;
    if (!meta || meta.takenOver || session.archivedAt) continue;
    // 还在跑的会话没有结果：先不进收件箱，跑完才出现。
    if (session.activeRun && !meta.result) continue;
    entries.push({ session, meta, unread: Boolean(session.finishedAt) });
  }
  // 最新的在前：按计划时间，同一时刻的按创建时间。
  return entries.sort((a, b) => b.meta.plannedAt.localeCompare(a.meta.plannedAt) || b.session.createdAt.localeCompare(a.session.createdAt));
}

/**
 * 一个任务最近的运行，含已归档的（无发现的就在这里能看到），最新的在前。
 * 被用户接管的会话也算它的历史：它确实是这个任务跑出来的。
 */
export function runsOfTask(sessions: readonly SessionView[], taskId: string, limit = 30): SessionView[] {
  return sessions
    .filter((session) => session.schedule?.taskId === taskId)
    .sort((a, b) => b.schedule!.plannedAt.localeCompare(a.schedule!.plannedAt) || b.createdAt.localeCompare(a.createdAt))
    .slice(0, limit);
}

const RESULT_LABEL: Record<NonNullable<ScheduledRunMeta['result']>, string> = {
  found: '有发现',
  none: '无发现',
  done: '已完成',
  failed: '失败',
  interrupted: '中断',
};

/** 一次运行的一句话：有摘要用摘要，没有就用结果名；还没出结果的说在跑。 */
export function runLine(meta: ScheduledRunMeta): string {
  if (!meta.result) return '正在运行';
  return meta.summary || RESULT_LABEL[meta.result];
}

export function resultLabel(result: ScheduledRunMeta['result']): string {
  return result ? RESULT_LABEL[result] : '正在运行';
}

/** 「被拒 N 次」的悬浮提示：记下了被拒原因就逐条列出，没有只说被拒了。 */
export function deniedTitle(meta: ScheduledRunMeta): string {
  return meta.deniedSamples?.length ? `无人值守时，这些操作被直接拒绝：\n${meta.deniedSamples.join('\n')}` : '无人值守时，需要确认的操作被直接拒绝';
}

/** 「2 分 14 秒」，不到一秒写「不到 1 秒」。 */
export function durationLabel(ms: number | undefined): string {
  if (ms === undefined) return '';
  const seconds = Math.round(ms / 1000);
  if (seconds < 1) return '不到 1 秒';
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} 分 ${seconds % 60} 秒`;
}

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'] as const;

/**
 * 收件箱和运行历史里的时间：今天 / 昨天 / 一周内的周几 / 更早的 12-01，后面跟 09:00（本地时间）。
 * 按日历天算，和侧栏的「今天、昨天」分组一致；在未来的时间写完整月日；时间不合法返回空串。
 */
export function whenLabel(value: string, now: Date = new Date()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const days = Math.round((today - day) / 86_400_000);
  // 运行都是已经发生的事，时间不该在未来；真遇到了（系统时钟被往回调过）就写出完整的月日，不说「今天」去误导。
  if (days === 0) return `今天 ${time}`;
  if (days === 1) return `昨天 ${time}`;
  if (days > 1 && days < 7) return `周${WEEKDAY[date.getDay()]} ${time}`;
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}
