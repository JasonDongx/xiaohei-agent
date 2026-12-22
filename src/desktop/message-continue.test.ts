import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TimelineItem } from './protocol.ts';
import { applyHostEvent } from '../../desktop/renderer/src/timeline.ts';

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

describe('自动续写并回同一条回复（前端事件）', () => {
  it('续写的增量接着已经收尾的截断回复长出来，最终以合并后的全文收尾', () => {
    let items: TimelineItem[] = [];
    items = applyHostEvent(items, {
      type: 'message.started',
      item: { id: 'a1', kind: 'assistant', text: '', timestamp: 1, state: 'streaming' },
    });
    items = applyHostEvent(items, { type: 'message.delta', messageId: 'a1', delta: '前半段' });
    items = applyHostEvent(items, {
      type: 'message.completed',
      messageId: 'a1',
      text: '前半段',
      stopReason: 'length',
      usage,
    });

    // 续写开始：server 不另起条目，增量直接挂到 a1 上。
    items = applyHostEvent(items, { type: 'message.delta', messageId: 'a1', delta: '后半段' });
    let reply = items[0]!;
    assert.ok(reply.kind === 'assistant');
    assert.equal(reply.text, '前半段后半段');
    assert.equal(reply.state, 'streaming');

    items = applyHostEvent(items, {
      type: 'message.completed',
      messageId: 'a1',
      text: '前半段后半段',
      stopReason: 'stop',
      usage,
    });
    reply = items[0]!;
    assert.ok(reply.kind === 'assistant');
    assert.equal(items.length, 1);
    assert.equal(reply.text, '前半段后半段');
    assert.equal(reply.state, 'complete');
  });

  it('没有报错的 completed 清掉上一次留下的报错', () => {
    let items: TimelineItem[] = [
      {
        id: 'a1',
        kind: 'assistant',
        text: '前半',
        timestamp: 1,
        state: 'error',
        error: '回复达到长度上限，被截断了',
        stopReason: 'length',
      },
    ];
    items = applyHostEvent(items, {
      type: 'message.completed',
      messageId: 'a1',
      text: '前半后半',
      stopReason: 'stop',
      usage,
    });
    const reply = items[0]!;
    assert.ok(reply.kind === 'assistant');
    assert.equal(reply.state, 'complete');
    assert.equal('error' in reply, false);
  });
});
