/** 每点一次「再显示」多露这么多条；「收起」也一次收回这么多条。 */
export const GROUP_PAGE_STEP = 5;

export type GroupPage = {
  /** 露出前几条。 */
  shown: number;
  /** 还藏着几条。 */
  hidden: number;
  /** 点「再显示」会多露几条，0 就不给这个按钮。 */
  more: number;
  /** 点「收起」会收回几条，0 就不给这个按钮。 */
  less: number;
};

/**
 * 侧栏一个分组露几条、两个按钮各挪几条。
 * 最少露 limit 条；正在看的那条排得再靠后也要露出来，所以「收起」最多收到它那一行，
 * 收不动就不给按钮，免得点了没反应。wanted 是用户点出来的条数，没点过就是 undefined。
 * 搜索时全部列出，不给按钮。
 */
export function groupPage(options: {
  total: number;
  limit: number;
  /** 正在看的会话在这组里排第几（从 0 起），不在这组是 -1。 */
  selectedIndex: number;
  wanted: number | undefined;
  searching: boolean;
}): GroupPage {
  const { total, limit, selectedIndex, wanted, searching } = options;
  if (searching) return { shown: total, hidden: 0, more: 0, less: 0 };
  const floor = Math.min(total, Math.max(limit, selectedIndex + 1));
  const shown = Math.min(total, Math.max(floor, wanted ?? 0));
  const hidden = total - shown;
  return {
    shown,
    hidden,
    more: Math.min(GROUP_PAGE_STEP, hidden),
    less: Math.min(GROUP_PAGE_STEP, shown - floor),
  };
}
