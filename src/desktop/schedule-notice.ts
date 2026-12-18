// 调度器的结果 → 一条系统通知的文字。纯函数，Host 把它交给主进程发，也方便单测。
import { describeWhen, MAX_FAIL_STREAK } from '../schedule.ts';
import type { SchedulerNotice } from './scheduler.ts';

/** 主进程要发的一条通知。sessionId 有的话，点击后打开那个会话。 */
export type DesktopNotice = { title: string; body: string; sessionId?: string };

const BODY_LIMIT = 120;

function clip(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > BODY_LIMIT ? `${line.slice(0, BODY_LIMIT - 1)}…` : line;
}

export function noticeText(notice: SchedulerNotice): DesktopNotice {
  const name = notice.task.name;
  switch (notice.kind) {
    case 'found':
      return { title: `${name}：有发现`, body: clip(notice.summary ?? '打开看看'), ...(notice.sessionId ? { sessionId: notice.sessionId } : {}) };
    case 'done':
      return { title: `${name}：已完成`, body: clip(notice.summary ?? '打开看看'), ...(notice.sessionId ? { sessionId: notice.sessionId } : {}) };
    case 'failed':
      return {
        title: `${name}：运行失败`,
        body: clip(
          `${notice.summary ?? '没能完成'}（连续失败 ${notice.task.failStreak} 次，到 ${MAX_FAIL_STREAK} 次会自动停用）`,
        ),
        ...(notice.sessionId ? { sessionId: notice.sessionId } : {}),
      };
    case 'interrupted':
      return { title: `${name}：被中断`, body: clip(notice.summary ?? '这一次没跑完，可以打开接着做'), ...(notice.sessionId ? { sessionId: notice.sessionId } : {}) };
    case 'stopped': {
      const why =
        notice.task.disabledReason === 'workspace-missing'
          ? '它绑定的仓库已经不在了'
          : `连续失败 ${MAX_FAIL_STREAK} 次，免得悄悄烧额度`;
      return { title: `「${name}」已自动停用`, body: `${why}。排查后可以在「定时」页重新启用。`, ...(notice.sessionId ? { sessionId: notice.sessionId } : {}) };
    }
    case 'catch-up-started':
      return {
        title: `小黑在补跑「${name}」`,
        body: `错过了计划的运行（${describeWhen(notice.task.when)}），回来后补跑最近一次。`,
      };
  }
}
