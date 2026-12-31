import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dropLocalUserItem, localUserItem, applyHostEvent } from '../../desktop/renderer/src/timeline.ts';
import { ownsRunSlot } from '../../desktop/renderer/src/run-events.ts';
import type { TimelineItem } from './protocol.ts';

describe('提问没开起来时的本地占位清理', () => {
  it('409 失败：撤掉先画上去的「继续」，保留历史里文字相同的正式气泡', () => {
    const confirmed: TimelineItem = { id: 'user-100', kind: 'user', text: '继续', timestamp: 100 };
    const items: TimelineItem[] = [confirmed];
    const local = localUserItem('继续');
    // 与界面实际一致：直接在已有历史上追加本地占位。
    const shown = [...items, local];

    const after = dropLocalUserItem(shown, local.id);
    assert.deepEqual(after, items);
    assert.equal(after.some((item) => item.id.startsWith('local-')), false);
  });

  it('Host 已用 message.user 确认后：正式条目不会被当成占位误删', () => {
    const local = localUserItem('继续');
    const confirmed = applyHostEvent([local], {
      type: 'message.user',
      item: { id: 'user-200', kind: 'user', text: '继续', timestamp: 200 },
    });
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0]!.id, 'user-200');

    // 迟到的失败回调拿着旧 localId 来清，也碰不到正式条目。
    assert.equal(dropLocalUserItem(confirmed, local.id), confirmed);
    // 即使有人误传了正式条目的 id，也不动非 local- 前缀的条目。
    assert.equal(dropLocalUserItem(confirmed, 'user-200'), confirmed);
  });

  it('找不到对应占位时原样返回，不白白触发渲染', () => {
    const items: TimelineItem[] = [localUserItem('第一句')];
    assert.equal(dropLocalUserItem(items, 'local-999999-999'), items);
  });
});

describe('运行槽位释放归属', () => {
  it('自己的占位没开跑、也没被别人接走：正常释放', () => {
    assert.equal(ownsRunSlot({ runId: null }, null), true);
  });

  it('409 失败收尾前已经接回了 Host 真正的运行：不把接回的运行抹成「假空闲」', () => {
    // 本次 follow 没收到 run.started（slotRunId 仍是 null），但 runs 表里已经是 Host 的运行了。
    assert.equal(ownsRunSlot({ runId: 'run-on-host' }, null), false);
  });

  it('adoptRun 一开始占位就是 Host 的 runId：接回中途失败也能正常释放，不留死占位', () => {
    assert.equal(ownsRunSlot({ runId: 'run-on-host' }, 'run-on-host'), true);
  });

  it('开跑后收到 run.started：只释放同一个 runId，换成新运行时不动', () => {
    assert.equal(ownsRunSlot({ runId: 'run-1' }, 'run-1'), true);
    assert.equal(ownsRunSlot({ runId: 'run-2' }, 'run-1'), false);
  });

  it('表里已经没有这一项：返回 false', () => {
    assert.equal(ownsRunSlot(undefined, null), false);
  });
});
