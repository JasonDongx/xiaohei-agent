import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PICKER_GAP, PICKER_MARGIN, placePicker, type PickerAnchor } from '../../desktop/renderer/src/picker-place.ts';

/** 输入框底栏的按钮：窗口底边上方一点，宽 100。 */
const barButton: PickerAnchor = { left: 100, right: 200, top: 600, bottom: 626 };
const viewport = { width: 1200, height: 700 };

describe('placePicker', () => {
  it('短菜单从按钮正上方弹出，左对齐', () => {
    const at = placePicker(barButton, 120, 200, viewport, 360);
    assert.deepEqual(at, { left: 100, top: 600 - PICKER_GAP - 120, maxHeight: 360, up: true });
  });

  it('长菜单被高度上限截住后不会再往下长、压住按钮', () => {
    // 14 个仓库 + 添加仓库：自然高度 451，比 CSS 上限 360 高。
    const at = placePicker(barButton, 451, 200, viewport, 360);
    assert.equal(at.up, true);
    assert.equal(at.maxHeight, 360);
    // 菜单底边要在按钮上方留出空隙，而不是伸下去盖住按钮。
    assert.equal(at.top, 600 - PICKER_GAP - 360);
    assert.ok(at.top + at.maxHeight <= barButton.top - PICKER_GAP);
  });

  it('上方太窄、下面更宽敞时翻到按钮下面', () => {
    const nearTop: PickerAnchor = { left: 100, right: 200, top: 200, bottom: 226 };
    const at = placePicker(nearTop, 451, 200, viewport, 360);
    assert.equal(at.up, false);
    assert.equal(at.top, nearTop.bottom + PICKER_GAP);
    assert.equal(at.maxHeight, 360);
  });

  it('上下都不够时留在宽的一边按空位收缩滚动，不越出窗口', () => {
    // 窗口很矮、按钮靠底：上面 286，下面塞不下，菜单缩到 286 贴住窗口顶。
    const short = { width: 1200, height: 330 };
    const low: PickerAnchor = { left: 100, right: 200, top: 300, bottom: 326 };
    const at = placePicker(low, 451, 200, short, 360);
    assert.equal(at.up, true);
    assert.equal(at.maxHeight, low.top - PICKER_GAP - PICKER_MARGIN);
    assert.equal(at.top, PICKER_MARGIN);
  });

  it('右边放不下时改成右边对齐，再宽也夹在窗口里', () => {
    const nearRight: PickerAnchor = { left: 1100, right: 1180, top: 600, bottom: 626 };
    const at = placePicker(nearRight, 120, 200, viewport, 360);
    assert.equal(at.left, 1180 - 200);
    const tooWide = placePicker(barButton, 120, 1400, viewport, 360);
    assert.equal(tooWide.left, PICKER_MARGIN);
  });
});
