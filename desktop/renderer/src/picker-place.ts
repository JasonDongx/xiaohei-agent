/**
 * 下拉菜单（Picker）摆在哪：默认在按钮正上方、左对齐；上面放不下、下面又更宽敞时才翻到下面；
 * 两边都放不下就在宽的那边收缩滚动。菜单高度另受 CSS 的上限（--picker-cap）约束，不会长得顶到窗口顶。
 */

/** 菜单和按钮之间的空隙、离窗口边的最小距离。 */
export const PICKER_GAP = 6;
export const PICKER_MARGIN = 8;

export type PickerAnchor = { left: number; right: number; top: number; bottom: number };
export type PickerViewport = { width: number; height: number };

export type PickerPlacement = {
  left: number;
  top: number;
  /** 菜单最多能有多高（超出滚动）。 */
  maxHeight: number;
  /** 是不是从按钮上方冒出来。 */
  up: boolean;
};

/**
 * natural 是菜单内容的自然高度（不受 CSS max-height 截断），width 是菜单宽度，
 * cap 是 CSS 给的高度上限（拿不到时传 Infinity）。
 */
export function placePicker(
  anchor: PickerAnchor,
  natural: number,
  width: number,
  viewport: PickerViewport,
  cap: number,
): PickerPlacement {
  const roomAbove = anchor.top - PICKER_GAP - PICKER_MARGIN;
  const roomBelow = viewport.height - anchor.bottom - PICKER_GAP - PICKER_MARGIN;
  // 默认往上开；上面放不下、下面又更宽敞时才往下开。
  const up = natural <= roomAbove || roomAbove >= roomBelow;
  const maxHeight = Math.max(0, Math.min(cap, up ? roomAbove : roomBelow));
  // 摆位用的高度得是真实显示出来的高度：上限比自然高度矮时菜单滚动，不会再往下长。
  const shown = Math.min(natural, maxHeight);
  // 左边和按钮对齐；右边出窗口就改成右边对齐，最后再夹在窗口里。
  const left = anchor.left + width > viewport.width - PICKER_MARGIN ? anchor.right - width : anchor.left;
  return {
    left: Math.max(PICKER_MARGIN, Math.min(left, viewport.width - width - PICKER_MARGIN)),
    top: up ? anchor.top - PICKER_GAP - shown : anchor.bottom + PICKER_GAP,
    maxHeight,
    up,
  };
}
