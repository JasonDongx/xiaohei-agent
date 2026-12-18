import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { referenceDefinitions, splitMarkdown } from './markdown-chunks.ts';

const para = (n: number) => `段落 ${n} ${'字'.repeat(200)}\n\n`;

describe('splitMarkdown', () => {
  it('短文档不切', () => {
    assert.deepEqual(splitMarkdown('# 标题\n\n正文\n'), ['# 标题\n\n正文\n']);
  });

  it('长文档在空行处切，拼回去和原文一字不差', () => {
    const text = Array.from({ length: 400 }, (_, i) => para(i)).join('');
    const chunks = splitMarkdown(text, 10_000);
    assert.ok(chunks.length > 3, `应该切成多段，实际 ${chunks.length}`);
    assert.equal(chunks.join(''), text);
    for (const chunk of chunks.slice(0, -1)) {
      assert.ok(chunk.endsWith('\n\n'), '每段都在空行后结束');
      assert.ok(chunk.length >= 10_000);
    }
  });

  it('不在代码围栏里面切', () => {
    const code = '```ts\n' + Array.from({ length: 300 }, (_, i) => `line ${i}\n\nline ${i}b\n`).join('') + '```\n\n';
    const text = para(0) + code + para(1);
    const chunks = splitMarkdown(text, 2_000);
    assert.equal(chunks.join(''), text);
    const fenced = chunks.filter((chunk) => chunk.includes('```'));
    // 围栏的开和关必须在同一段里。
    for (const chunk of fenced) assert.equal((chunk.match(/^```/gm) ?? []).length % 2, 0, chunk.slice(0, 40));
  });

  it('下一行是缩进续行时不切（列表项里的第二段）', () => {
    const items = Array.from({ length: 200 }, (_, i) => `- 项 ${i} ${'字'.repeat(100)}\n\n  续段 ${i}\n\n`).join('');
    const chunks = splitMarkdown(items, 3_000);
    assert.equal(chunks.join(''), items);
    for (const chunk of chunks.slice(1)) assert.ok(!/^[ \t]/.test(chunk), '新的一段不以缩进行开头');
  });

  it('没有空行的超长文档整段返回，不死循环', () => {
    const text = 'x'.repeat(200_000);
    assert.deepEqual(splitMarkdown(text, 10_000), [text]);
  });
});

describe('referenceDefinitions', () => {
  it('收集引用式链接定义，带 title 的也收', () => {
    const text = '正文 [a][1]\n\n[1]: https://a.com\n  [Two]: <https://b.com> "标题"\n';
    assert.equal(referenceDefinitions(text), '[1]: https://a.com\n  [Two]: <https://b.com> "标题"');
  });

  it('脚注定义、普通链接、缩进 4 格以上的（代码块）都不算', () => {
    const text = '[^1]: 脚注\n\n[文字](https://a.com)\n\n    [code]: not a definition\n\n[ok]: https://ok.com\n';
    assert.equal(referenceDefinitions(text), '[ok]: https://ok.com');
  });

  it('没有定义返回空串', () => {
    assert.equal(referenceDefinitions('# 标题\n\n没有定义\n'), '');
  });
});
