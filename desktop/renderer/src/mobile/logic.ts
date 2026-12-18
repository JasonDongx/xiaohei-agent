import type { SessionView, TimelineItem } from '../../../../src/desktop/protocol.ts';

// 手机首页看得到哪些会话的规则，电脑上的服务端也要用（只发手机会显示的那部分），所以放在共用的模块里。
export { homeSections, RECENT_LIMIT, visibleOnPhone, type HomeSections } from '../../../../src/desktop/phone-sessions.ts';

/** 手机读对话一次取几轮（一轮是一次提问加它后面所有的回复和工具调用）。 */
export const TURNS_PER_PAGE = 5;

/** 读到的最早一条之前，还有没有更早的、还有几轮。 */
export type OlderState = { hasMore: boolean; turns: number };

/** 电脑返回的一段对话。 */
export type TimelinePage = { items: TimelineItem[]; hasMore: boolean; olderTurns: number };

/**
 * 重新读最近几轮时，已经往上翻出来的更早的内容要留着：不然人翻了半天，从后台回来一刷新又被收回去。
 * 新读到的这段从哪条开始，就在已有内容里找到那条，它前面的原样保留。找不到（中间隔了很多新内容）
 * 就整个换成新的，免得拼出一段中间断档的对话。
 */
export function mergeLatest(
  current: readonly TimelineItem[],
  older: OlderState,
  fresh: TimelinePage,
): { items: TimelineItem[]; older: OlderState } {
  const first = fresh.items[0];
  const at = first ? current.findIndex((item) => item.id === first.id) : -1;
  if (at > 0) return { items: [...current.slice(0, at), ...fresh.items], older };
  return { items: fresh.items, older: { hasMore: fresh.hasMore, turns: fresh.olderTurns } };
}

/** 图片大小：「800 KB」「1.8 MB」。看不懂的值返回空串，界面就不写大小。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 「3 分钟前」这样的相对时间。一天以上按日期，不假装精确。 */
export function relativeTime(value: string, now = new Date()): string {
  const then = new Date(value);
  if (Number.isNaN(then.getTime())) return '';
  const seconds = Math.round((now.getTime() - then.getTime()) / 1000);
  if (seconds < 60) return '刚刚';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} 小时前`;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = new Date(then.getFullYear(), then.getMonth(), then.getDate()).getTime();
  const days = Math.round((today - day) / 86_400_000);
  if (days <= 1) return '昨天';
  if (days < 7) return `${days} 天前`;
  const monthDay = `${then.getMonth() + 1}月${then.getDate()}日`;
  return then.getFullYear() === now.getFullYear() ? monthDay : `${then.getFullYear()}年${monthDay}`;
}

/** 配对码的写法：电脑上显示成 `ABCD-EFGH`，手机上大小写、空格、连字符都不用在意。 */
export function cleanPairingCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

/** 从地址的 `#pair=XXXX` 里取配对码。没有、或者不像配对码（不是 8 位）返回空串。 */
export function pairingCodeFromHash(hash: string): string {
  const match = /^#pair=([^&]*)/.exec(hash);
  if (!match) return '';
  const code = cleanPairingCode(decodeURIComponent(match[1]!));
  return code.length === 8 ? code : '';
}

/**
 * 设备名：给电脑上的设备列表认人用。Chrome 的 UA 里已经看不到具体机型（只剩「K」之类），
 * 所以只分系统；多台手机时在电脑上看「最近在线」区分。
 */
export function guessDeviceName(userAgent: string): string {
  if (/iPhone/i.test(userAgent)) return 'iPhone';
  if (/iPad/i.test(userAgent)) return 'iPad';
  if (/Android/i.test(userAgent)) return /Mobile/i.test(userAgent) ? 'Android 手机' : 'Android 平板';
  return '手机';
}

/** 会话页顶部的小标题：所在仓库名，没有就是自由对话。 */
export function scopeName(session: Pick<SessionView, 'workspaceId'>, workspaces: readonly { id: string; name: string }[]): string {
  if (!session.workspaceId) return '自由对话';
  return workspaces.find((item) => item.id === session.workspaceId)?.name ?? '仓库';
}

/** 输入框里的内容能不能发：有文字，或者有图。 */
export function canSend(text: string, imageCount: number): boolean {
  return text.trim().length > 0 || imageCount > 0;
}

/** 是不是「连不上」这一类错误（断网、Host 没响应），区别于服务端明确回的错误。 */
export function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError;
}

/** 白名单规则的白话解释：星号规则放行一类命令，其余只放行这一条。和电脑设置页里的说法一致。 */
export function ruleMeaning(pattern: string): string {
  return pattern.endsWith(' *') ? `放行以 ${pattern.slice(0, -2)} 开头的命令` : '只放行这一条命令';
}

/** 确认模式的中文名（电脑上设置，手机上只读）。 */
export function approvalModeLabel(mode: string): string {
  switch (mode) {
    case 'manual':
      return '手动：改文件、跑命令都先问';
    case 'auto':
      return '自动：仓库里改文件不问，命令先过审查';
    case 'full':
      return '全自动：除了含密钥的路径都不问';
    default:
      return mode;
  }
}
