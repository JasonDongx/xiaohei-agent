import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { itemPlace, itemTag, itemTitle, reportScope, sentenceDiff } from './dream-view.ts';
import type { DreamItemView, DreamReportView } from './protocol.ts';

const memory = (extra: Partial<Extract<DreamItemView, { kind: 'memory' }>>): DreamItemView => ({
  id: 'i1',
  state: 'pending',
  kind: 'memory',
  op: 'save',
  bucket: 'global',
  projectKey: null,
  projectName: null,
  name: 'a',
  description: '装依赖时：用 pnpm',
  content: 'c',
  before: null,
  reason: '',
  evidence: [],
  ...extra,
});

describe('itemTag / itemTitle', () => {
  it('新记、改写、合并、删除分得开；删除用原来的摘要当标题', () => {
    assert.equal(itemTag(memory({})).label, '新记');
    assert.equal(itemTag(memory({ before: { description: '旧', content: '旧' } })).label, '改写');
    assert.equal(itemTag(memory({ op: 'merge' })).label, '合并');
    const removal = memory({ op: 'delete', description: undefined, before: { description: '旧的摘要', content: 'x' } });
    assert.equal(itemTag(removal).label, '删除');
    assert.equal(itemTitle(removal), '旧的摘要');
    assert.equal(itemTitle({ id: 'i2', state: 'pending', kind: 'mood', day: '2026-12-15', text: '开心', reason: '', evidence: [] }), '写给 12-15 的心情');
  });
});

describe('itemPlace', () => {
  it('范围单独出来：全局记忆，或仓库记忆带仓库名', () => {
    assert.deepEqual(itemPlace(memory({})), { scope: '全局记忆', name: 'a' });
    assert.deepEqual(itemPlace(memory({ bucket: 'project', projectKey: 'my-agent-1a2b', projectName: 'my-agent' })), {
      scope: '仓库记忆',
      project: 'my-agent',
      name: 'a',
    });
    assert.equal(itemPlace({ id: 'i2', state: 'pending', kind: 'mood', day: '2026-12-15', text: '开心', reason: '', evidence: [] }), undefined);
  });
});

describe('reportScope', () => {
  it('写出时间范围、会话和问数，没记上笔记的另说', () => {
    const report = {
      from: new Date(2026, 11, 14, 4, 0).toISOString(),
      to: new Date(2026, 11, 15, 4, 0).toISOString(),
      stats: { sessions: 3, turns: 42, unnoted: 2 },
    } as DreamReportView;
    assert.equal(reportScope(report), '12-14 04:00 – 12-15 04:00 · 3 个会话 42 问 · 其中 2 问没记上笔记，夜里重读了原话');
    assert.equal(reportScope({ ...report, stats: { sessions: 0, turns: 0, unnoted: 0 } }), '12-14 04:00 – 12-15 04:00 · 没有对话');
  });
});

describe('sentenceDiff', () => {
  it('按句子对比，没变的句子原样留着', () => {
    assert.deepEqual(sentenceDiff('我是小黑。说话轻快。', '我是小黑。说话轻快，偶尔得意。被训了会认真改。'), [
      { kind: 'same', text: '我是小黑。' },
      { kind: 'del', text: '说话轻快。' },
      { kind: 'add', text: '说话轻快，偶尔得意。被训了会认真改。' },
    ]);
  });

  it('一个字都不丢：拼回去就是原文', () => {
    const before = '！开头就是标点\n第二行。';
    const after = '！开头就是标点\n第二行改了！';
    const parts = sentenceDiff(before, after);
    assert.equal(parts.filter((part) => part.kind !== 'add').map((part) => part.text).join(''), before);
    assert.equal(parts.filter((part) => part.kind !== 'del').map((part) => part.text).join(''), after);
  });
});
