import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApprovalView, TimelineItem } from './protocol.ts';
import { groupTimeline, quietBlocks } from '../../desktop/renderer/src/timeline.ts';

const pending: ApprovalView = { id: 'ap-1', title: '运行命令', detail: 'npm run build', state: 'pending' };

const user: TimelineItem = { id: 'u', kind: 'user', text: '问一句', timestamp: 1 };
const answer: TimelineItem = {
  id: 'a',
  kind: 'assistant',
  text: '答一句',
  thinking: '先想一下',
  timestamp: 2,
  state: 'complete',
  durationMs: 1000,
  usage: { input: 120, output: 30, cacheRead: 40, cacheWrite: 0 },
};
const toolDone: TimelineItem = { id: 'tool-1', kind: 'tool', toolCallId: 't1', name: 'bash', timestamp: 3, state: 'complete' };
const toolGate: TimelineItem = {
  id: 'tool-g',
  kind: 'tool',
  toolCallId: 'tg',
  name: 'bash',
  timestamp: 4,
  state: 'running',
  approval: pending,
};

describe('指挥官对话只留人话（quietBlocks）', () => {
  it('思考、工具步骤和每轮用量都拿掉，只留回复正文', () => {
    const blocks = quietBlocks(groupTimeline([user, answer, toolDone]));
    assert.deepEqual(
      blocks.map((block) => block.kind),
      ['entry', 'entry'],
    );
    const reply = blocks[1]!;
    assert.equal(reply.kind, 'entry');
    assert.equal(reply.item.kind, 'assistant');
    assert.equal(reply.item.kind === 'assistant' ? reply.item.text : '', '答一句');
    assert.equal(reply.kind === 'entry' ? reply.summary : 'no-summary', undefined, '轮次 / token / 费用统计不进对话');
    // 思考、工具步骤都不成轨：没有 rail 块
    assert.equal(blocks.some((block) => block.kind === 'rail'), false);
  });

  it('只有思考、还没出字时只留提问，不画思考的步骤（由「正在回复」的等待提示接上）', () => {
    const thinking: TimelineItem = { id: 'a2', kind: 'assistant', text: '', thinking: '嗯……', timestamp: 5, state: 'streaming' };
    const blocks = quietBlocks(groupTimeline([user, thinking]));
    assert.deepEqual(
      blocks.map((block) => (block.kind === 'entry' ? block.item.id : block.kind)),
      ['u'],
    );
  });

  it('等用户确认的闸门不能丢：只留待确认那一步', () => {
    const blocks = quietBlocks(groupTimeline([user, answer, toolDone, toolGate]));
    const rail = blocks.find((block) => block.kind === 'rail');
    assert.ok(rail && rail.kind === 'rail', '待确认的闸门还在');
    assert.equal(rail.items.length, 1);
    const step = rail.items[0]!;
    assert.equal(step.kind, 'tool');
    assert.equal(step.kind === 'tool' ? step.approval?.id : '', 'ap-1');
    assert.equal(rail.folded, false, '闸门始终展开');
  });
});
