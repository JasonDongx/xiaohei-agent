import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { splitFrontMatter } from './front-matter.ts';

describe('splitFrontMatter', () => {
  it('拆出顶层 key，去掉引号，正文从第二条分隔线之后开始', () => {
    const text = '---\nname: demo-skill\nversion: 1.0.0\ndescription: "拿到链接后：走完整个流程。"\n---\n# 标题\n\n正文\n';
    assert.deepEqual(splitFrontMatter(text), {
      entries: [
        { key: 'name', value: 'demo-skill', raw: false },
        { key: 'version', value: '1.0.0', raw: false },
        { key: 'description', value: '拿到链接后：走完整个流程。', raw: false },
      ],
      body: '# 标题\n\n正文\n',
    });
  });

  it('嵌套的 map 原样保留缩进结构，标成 raw', () => {
    const text = '---\nname: a\nmetadata:\n  requires:\n    bins: ["git", "npx"]\n---\n正文';
    const { entries, body } = splitFrontMatter(text);
    assert.deepEqual(entries[1], { key: 'metadata', value: 'requires:\n  bins: ["git", "npx"]', raw: true });
    assert.equal(body, '正文');
  });

  it('块标量：> 折行，| 保留换行', () => {
    const text = '---\nfolded: >\n  第一行\n  第二行\n\n  新段\nliteral: |\n  a\n   b\n---\n';
    const { entries } = splitFrontMatter(text);
    assert.deepEqual(entries, [
      { key: 'folded', value: '第一行 第二行\n新段', raw: false },
      { key: 'literal', value: 'a\n b', raw: true },
    ]);
  });

  it('引号标量折成多行时用空格连起来；普通标量去掉行尾注释', () => {
    const text = '---\ndescription: "第一行\n  第二行"\nmode: fast # 注释\nurl: https://a.com/#x\n---\n';
    const { entries } = splitFrontMatter(text);
    assert.deepEqual(
      entries.map((entry) => entry.value),
      ['第一行 第二行', 'fast', 'https://a.com/#x'],
    );
  });

  it('顶层列表和 CRLF 换行都认', () => {
    const text = '---\r\ntags:\r\n- a\r\n- b\r\n---\r\n正文\r\n';
    const { entries, body } = splitFrontMatter(text);
    assert.deepEqual(entries, [{ key: 'tags', value: '- a\n- b', raw: true }]);
    assert.equal(body, '正文\r\n');
  });

  it('空的 front matter 也从正文里去掉', () => {
    assert.deepEqual(splitFrontMatter('---\n---\n正文'), { entries: [], body: '正文' });
  });

  it('没有 front matter、或开头只是一条横线时原文返回', () => {
    for (const text of ['# 标题\n\n正文\n', '---\n\n正文\n\n---\n\n后文\n', '---\n没有结尾\nname: a\n', '  ---\nname: a\n---\n']) {
      assert.deepEqual(splitFrontMatter(text), { entries: [], body: text }, text);
    }
  });

  it('两条横线夹着的是普通段落时不当 front matter', () => {
    const text = '---\nNote: 这是一句话\n这是第二句话\n---\n正文';
    assert.deepEqual(splitFrontMatter(text), { entries: [], body: text });
  });

  it('第一条有内容的行不是 key 时不当 front matter', () => {
    const text = '---\n# 标题\nname: a\n---\n正文';
    assert.deepEqual(splitFrontMatter(text), { entries: [], body: text });
  });

  it('超长的块不当 front matter，且不会越界', () => {
    const text = `---\n${'name: a\n'.repeat(500)}---\n正文`;
    assert.deepEqual(splitFrontMatter(text), { entries: [], body: text });
  });
});
