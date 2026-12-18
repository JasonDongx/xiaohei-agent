import type { SessionView } from './protocol.ts';

/** 手机首页的三组：在等你确认的放最上面，其次是在跑的，最后是最近的。 */
export type HomeSections = {
  waiting: SessionView[];
  running: SessionView[];
  recent: SessionView[];
};

/** 「最近」最多列这么多，更早的到电脑上找。手机屏幕小，几十条以后翻不动也没人翻。 */
export const RECENT_LIMIT = 40;

/**
 * 手机首页看得到哪些会话：
 * - 归档的不显示。建了没用过的空会话不显示（和桌面侧栏一致），除非正在跑。
 * - 定时任务建出来、用户还没接管的会话不显示：那是任务的运行记录，不是人在聊的会话。
 */
export function visibleOnPhone(session: SessionView): boolean {
  if (session.archivedAt) return false;
  if (session.activeRun) return true;
  if (session.schedule && !session.schedule.takenOver) return false;
  return !(session.title === '新会话' && session.updatedAt === session.createdAt);
}

export function homeSections(sessions: readonly SessionView[]): HomeSections {
  const waiting: SessionView[] = [];
  const running: SessionView[] = [];
  const rest: SessionView[] = [];
  for (const session of sessions) {
    if (!visibleOnPhone(session)) continue;
    if (session.activeRun?.waiting) waiting.push(session);
    else if (session.activeRun) running.push(session);
    else rest.push(session);
  }
  // 置顶的先，其余按最近更新。
  rest.sort((a, b) => Number(Boolean(b.pinnedAt)) - Number(Boolean(a.pinnedAt)) || b.updatedAt.localeCompare(a.updatedAt));
  const byRecent = (a: SessionView, b: SessionView) => b.updatedAt.localeCompare(a.updatedAt);
  return { waiting: waiting.sort(byRecent), running: running.sort(byRecent), recent: rest.slice(0, RECENT_LIMIT) };
}

/**
 * 发给手机的会话列表：只留手机首页会显示的那些，再加上 include 指定的那一个。
 * 手机每 4 秒拉一次列表，全量有一百多个会话、几十 KB，其中归档的、定时任务的记录手机根本不显示。
 * include 是手机此刻打开着的会话：它可能排在最近 40 条之外（比如从通知点进来），页面要读它的标题和运行状态。
 * 保持传入的顺序，手机端自己还会再排一遍。
 */
export function phoneSessions(sessions: readonly SessionView[], include?: string): SessionView[] {
  const { waiting, running, recent } = homeSections(sessions);
  const keep = new Set([...waiting, ...running, ...recent].map((session) => session.id));
  if (include) keep.add(include);
  return sessions.filter((session) => keep.has(session.id));
}
