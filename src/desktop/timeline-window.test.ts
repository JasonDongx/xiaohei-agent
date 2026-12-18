import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TimelineItem } from './protocol.ts';
import { recentTurns, withImageRefs } from './timeline-window.ts';

const user = (id: string, extra: Partial<Extract<TimelineItem, { kind: 'user' }>> = {}): TimelineItem => ({ id, kind: 'user', text: id, timestamp: 0, ...extra });
const reply = (id: string): TimelineItem => ({
  id,
  kind: 'assistant',
  text: id,
  timestamp: 0,
  state: 'complete',
});
const notice = (id: string): TimelineItem => ({ id, kind: 'notice', text: id, timestamp: 0 });
const ids = (items: readonly TimelineItem[]) => items.map((item) => item.id);

/** u1 a1 | u2 a2 a2b | u3 a3 | u4 a4 | u5 a5 | u6 a6 */
const conversation: TimelineItem[] = [
  user('u1'), reply('a1'),
  user('u2'), reply('a2'), reply('a2b'),
  user('u3'), reply('a3'),
  user('u4'), reply('a4'),
  user('u5'), reply('a5'),
  user('u6'), reply('a6'),
];

describe('recentTurns', () => {
  it('取最近几轮：一轮从用户提问开始，到下一次提问之前', () => {
    const window = recentTurns(conversation, 2)!;
    assert.deepEqual(ids(window.items), ['u5', 'a5', 'u6', 'a6']);
    assert.equal(window.hasMore, true);
    assert.equal(window.olderTurns, 4);
  });

  it('一轮里有很多条也不会从中间切断', () => {
    const window = recentTurns(conversation, 5)!;
    assert.deepEqual(ids(window.items), ids(conversation.slice(2)), '最近 5 轮：从 u2 开始，整轮都在');
    assert.equal(window.olderTurns, 1);
  });

  it('不够轮数就全给，没有更早的；开头的零碎（比如压缩提示）跟着第一轮', () => {
    const items = [notice('n0'), ...conversation];
    const window = recentTurns(items, 6)!;
    assert.deepEqual(ids(window.items), ids(items));
    assert.equal(window.hasMore, false);
    assert.equal(window.olderTurns, 0);
    const exact = recentTurns(conversation, 99)!;
    assert.equal(exact.items.length, conversation.length);
  });

  it('before：取这条之前的几轮，一页一页往前翻，翻完没有重复也没有遗漏', () => {
    let before: string | undefined;
    const pages: string[][] = [];
    for (let guard = 0; guard < 10; guard++) {
      const window = recentTurns(conversation, 2, before)!;
      pages.unshift(ids(window.items));
      if (!window.hasMore) break;
      before = window.items[0]!.id;
    }
    assert.deepEqual(pages, [['u1', 'a1', 'u2', 'a2', 'a2b'], ['u3', 'a3', 'u4', 'a4'], ['u5', 'a5', 'u6', 'a6']]);
    assert.deepEqual(pages.flat(), ids(conversation));
  });

  it('before 指向的条目不存在：返回 undefined，让接口回 404', () => {
    assert.equal(recentTurns(conversation, 2, 'nope'), undefined);
  });

  it('没有任何提问（只有零碎）、空对话：整段给，不报错', () => {
    assert.deepEqual(ids(recentTurns([notice('n1'), notice('n2')], 3)!.items), ['n1', 'n2']);
    assert.deepEqual(recentTurns([], 3), { items: [], hasMore: false, olderTurns: 0 });
  });

  it('末尾的提示（比如上一轮没跑完）属于最后一轮', () => {
    const items = [...conversation, notice('interrupted')];
    assert.deepEqual(ids(recentTurns(items, 1)!.items), ['u6', 'a6', 'interrupted']);
  });
});

describe('withImageRefs', () => {
  const image = (bytes: number, name?: string) => ({
    data: Buffer.alloc(bytes, 1).toString('base64'),
    mimeType: 'image/png',
    ...(name ? { name } : {}),
  });

  it('提问里的图换成引用：留下类型、文件名、原图字节数，不留图片内容', () => {
    const [item] = withImageRefs([user('u1', { images: [image(3000, '截图.png'), image(10)] })]);
    assert.ok(item && item.kind === 'user');
    assert.equal('images' in item, false);
    assert.deepEqual(item.imageRefs, [
      { mimeType: 'image/png', name: '截图.png', bytes: 3000 },
      { mimeType: 'image/png', bytes: 10 },
    ]);
    assert.ok(JSON.stringify(item).length < 300, '整条几百字节，不再带 base64');
  });

  it('没图的、不是提问的条目原样返回', () => {
    const items = [user('u1'), reply('a1'), user('u2', { images: [] })];
    const out = withImageRefs(items);
    assert.strictEqual(out[0], items[0]);
    assert.strictEqual(out[1], items[1]);
    assert.strictEqual(out[2], items[2]);
  });

  it('不改传进来的数据', () => {
    const original = user('u1', { images: [image(100)] });
    withImageRefs([original]);
    assert.equal(original.kind === 'user' && original.images?.length, 1);
  });
});
