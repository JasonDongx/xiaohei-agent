import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TimelineItem } from './protocol.ts';
import { applyHostEvent } from '../../desktop/renderer/src/timeline.ts';

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

function finishedReply(): TimelineItem[] {
  let items: TimelineItem[] = [];
  items = applyHostEvent(items, {
    type: 'message.started',
    item: { id: 'a1', kind: 'assistant', text: '', timestamp: 1, state: 'streaming' },
  });
  items = applyHostEvent(items, { type: 'message.delta', messageId: 'a1', delta: '好' });
  // pi 在 message_end 的监听者跑完之后才落盘，这一刻的 completed 不带 entryId。
  return applyHostEvent(items, { type: 'message.completed', messageId: 'a1', text: '好', stopReason: 'stop', usage });
}

describe('message.entry：回复落盘后补上条目 id', () => {
  it('补到对应的回复上，其余字段不变', () => {
    const before = finishedReply();
    assert.equal(before[0]!.kind === 'assistant' ? before[0].entryId : 'x', undefined);

    const after = applyHostEvent(before, { type: 'message.entry', messageId: 'a1', entryId: 'e9' });
    const reply = after[0]!;
    assert.ok(reply.kind === 'assistant');
    assert.equal(reply.entryId, 'e9');
    assert.equal(reply.text, '好');
    assert.equal(reply.state, 'complete');
  });

  it('只动 messageId 对得上的那条', () => {
    const items: TimelineItem[] = [
      ...finishedReply(),
      { id: 'a2', kind: 'assistant', text: '另一条', timestamp: 2, state: 'complete' },
    ];
    const after = applyHostEvent(items, { type: 'message.entry', messageId: 'a2', entryId: 'e2' });
    assert.equal(after[0]!.kind === 'assistant' ? after[0].entryId : 'x', undefined);
    assert.equal(after[1]!.kind === 'assistant' ? after[1].entryId : 'x', 'e2');
  });

  it('时间线里没有这条回复时不报错也不新增条目', () => {
    const items = finishedReply();
    const after = applyHostEvent(items, { type: 'message.entry', messageId: 'gone', entryId: 'e1' });
    assert.deepEqual(after, items);
  });

  it('同一个事件补发两次（断线重连会补发积压）结果不变', () => {
    const once = applyHostEvent(finishedReply(), { type: 'message.entry', messageId: 'a1', entryId: 'e9' });
    const twice = applyHostEvent(once, { type: 'message.entry', messageId: 'a1', entryId: 'e9' });
    assert.deepEqual(twice, once);
  });
});
