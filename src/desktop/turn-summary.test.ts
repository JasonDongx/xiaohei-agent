import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TimelineItem, UsageView } from './protocol.ts';
import { applyHostEvent, groupTimeline } from '../../desktop/renderer/src/timeline.ts';

const user = (id: string, timestamp: number): TimelineItem => ({ id, kind: 'user', text: '问', timestamp });
const assistant = (id: string, timestamp: number, usage: UsageView | undefined, text = ''): TimelineItem => ({
  id,
  kind: 'assistant',
  text,
  timestamp,
  durationMs: 1000,
  state: 'complete',
  stopReason: text ? 'stop' : 'toolUse',
  ...(usage ? { usage } : {}),
});
const tool = (id: string, timestamp: number): TimelineItem => ({ id, kind: 'tool', toolCallId: id, name: 'bash', timestamp, state: 'complete' });

function summaryOf(items: TimelineItem[]) {
  const block = groupTimeline(items).find((item) => item.kind === 'entry' && item.summary);
  return block && block.kind === 'entry' ? block.summary : undefined;
}

describe('一轮的用量汇总', () => {
  it('新输入 = 没缓存的 input + 新写进缓存的；缓存、输出各自相加', () => {
    // 缓存过期的一轮：第一次请求把 34 万上下文重新写进缓存，第二次读回来。
    const summary = summaryOf([
      user('u', 1),
      assistant('a1', 2, { input: 1, output: 568, cacheRead: 0, cacheWrite: 340_076 }),
      tool('t', 3),
      assistant('a2', 4, { input: 1, output: 1389, cacheRead: 341_261, cacheWrite: 1_377 }, '答案'),
    ]);
    assert.ok(summary);
    assert.equal(summary.turns, 2);
    assert.equal(summary.tools, 1);
    assert.equal(summary.input, 1 + 340_076 + 1 + 1_377);
    assert.equal(summary.cacheRead, 341_261);
    assert.equal(summary.output, 568 + 1_389);
  });

  it('缓存一直命中时新输入就是新增的那一点', () => {
    const summary = summaryOf([user('u', 1), assistant('a', 2, { input: 1, output: 50, cacheRead: 300_000, cacheWrite: 420 }, '好')]);
    assert.equal(summary?.input, 421);
  });

  it('不支持缓存的模型：新输入就是全部输入', () => {
    const summary = summaryOf([user('u', 1), assistant('a', 2, { input: 6_750, output: 20, cacheRead: 0, cacheWrite: 0 }, '好')]);
    assert.equal(summary?.input, 6_750);
    assert.equal(summary?.cacheRead, 0);
  });

  it('旧记录没有 cacheWrite 字段：按 0 算，不出 NaN', () => {
    const summary = summaryOf([user('u', 1), assistant('a', 2, { input: 10, output: 5, cacheRead: 0 }, '好')]);
    assert.equal(summary?.input, 10);
  });
});

describe('一轮的用时', () => {
  const noDuration = (id: string, timestamp: number, stopReason: 'aborted' | 'error'): TimelineItem => ({
    id,
    kind: 'assistant',
    text: '',
    timestamp,
    state: 'error',
    stopReason,
    error: stopReason === 'aborted' ? '已停止' : '模型请求失败',
  });

  it('被停止的那条回复没有耗时：用它的时间戳（停下的时刻）算到提问为止', () => {
    const summary = summaryOf([user('u', 1_000), assistant('a1', 2_000, undefined), tool('t', 3_000), noDuration('a2', 41_000, 'aborted')]);
    assert.equal(summary?.durationMs, 40_000);
  });

  it('出错的旧记录没有耗时：算不准就不显示，不拿开始时刻冒充', () => {
    const summary = summaryOf([user('u', 1_000), noDuration('a', 41_000, 'error')]);
    assert.equal(summary?.durationMs, undefined);
  });

  it('流式中被停止：回复没等到 message.completed 也有用时', () => {
    const started = Date.now() - 12_000;
    let items: TimelineItem[] = [{ id: 'u', kind: 'user', text: '问', timestamp: started - 500 }];
    items = applyHostEvent(items, {
      type: 'message.started',
      item: { id: 'a', kind: 'assistant', text: '', timestamp: started, state: 'streaming' },
    });
    items = applyHostEvent(items, { type: 'message.delta', messageId: 'a', delta: '写到一半' });
    items = applyHostEvent(items, { type: 'run.cancelled', runId: 'r' });
    const seconds = Math.round((summaryOf(items)?.durationMs ?? 0) / 1000);
    assert.ok(seconds >= 12 && seconds <= 14, `用时约 12 秒，实际 ${seconds} 秒`);
  });
});
