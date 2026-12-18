// 侧栏会话的时间：按时间分组时的分组，和悬停提示里的完整时间。

/** 今天、昨天之后，再按天分几组；再早的都归「更早」。 */
const DAY_GROUPS = 7;
const DAY_MS = 86_400_000;

export type DayGroup = {
  /** 折叠和「显示更多」按它记：today / yesterday / older，其余是 2026-12-01 这样的日期。 */
  key: string;
  label: string;
};

/**
 * 按更新时间归到哪一组：「今天」「昨天」「12月30日」，一周前的归「更早」。
 * 按日历天算，不按 24 小时：昨晚 23 点的会话今早看也是「昨天」。去年的日期带上年份。
 */
export function dayGroup(value: string, now = new Date()): DayGroup {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { key: 'older', label: '更早' };
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // 夏令时那天只有 23 或 25 小时，四舍五入后还是整天数。
  const days = Math.round((today.getTime() - day.getTime()) / DAY_MS);
  // 时钟往回调过、更新时间在未来的，也算今天。
  if (days <= 0) return { key: 'today', label: '今天' };
  if (days === 1) return { key: 'yesterday', label: '昨天' };
  if (days >= DAY_GROUPS) return { key: 'older', label: '更早' };
  const monthDay = `${day.getMonth() + 1}月${day.getDate()}日`;
  return {
    key: `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`,
    label: day.getFullYear() === today.getFullYear() ? monthDay : `${day.getFullYear()}年${monthDay}`,
  };
}

/** 悬停提示里的完整时间。 */
export function fullTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}
