import assert from 'node:assert/strict';
import test from 'node:test';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { remarkAutolinkBoundary, splitAutolink } from './markdown-autolinks.ts';

type Md = { type: string; url?: string; value?: string; children?: Md[] };

function parse(markdown: string): Md {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkAutolinkBoundary);
  return processor.runSync(processor.parse(markdown)) as Md;
}

function links(node: Md, found: Md[] = []): Md[] {
  if (node.type === 'link') found.push(node);
  for (const child of node.children ?? []) links(child, found);
  return found;
}

function paragraph(tree: Md): Md[] {
  return tree.children!.find((child) => child.type === 'paragraph')!.children!;
}

test('自动链接在中文前截断，全角括号和后面的话还回正文', () => {
  const text =
    '查清楚了：`查询接口文档`（https://tracker.example.com/issueDetail/ABC-123）今天早上第一次读「2026」子文档时就已经在 12 月列表里。';
  const tree = parse(text);
  const [link] = links(tree);
  assert.equal(link!.url, 'https://tracker.example.com/issueDetail/ABC-123');
  assert.equal(link!.children![0]!.value, 'https://tracker.example.com/issueDetail/ABC-123');
  const nodes = paragraph(tree);
  const at = nodes.indexOf(link!);
  assert.equal(nodes.slice(0, at).map((node) => node.value ?? '').join(''), '查清楚了：查询接口文档（');
  assert.equal(
    nodes.slice(at + 1).map((node) => node.value ?? '').join(''),
    '）今天早上第一次读「2026」子文档时就已经在 12 月列表里。',
  );
});

test('中文标点和 emoji 也能把自动链接截断', () => {
  for (const [markdown, url, rest] of [
    ['见 https://example.com/a/b，后面是中文。', 'https://example.com/a/b', '，后面是中文。'],
    ['https://a.com/x🎉后面', 'https://a.com/x', '🎉后面'],
    ['链接（https://a.com/x）。结束', 'https://a.com/x', '）。结束'],
  ] as const) {
    const tree = parse(markdown);
    const [link] = links(tree);
    assert.equal(link?.url, url);
    assert.equal(link?.children?.[0]?.value, url);
    const nodes = paragraph(tree);
    assert.equal(nodes[nodes.indexOf(link!) + 1]?.value, rest);
  }
});

test('www 开头的自动链接截断后保留 http:// 前缀', () => {
  const tree = parse('见 www.example.com/a）今天');
  const [link] = links(tree);
  assert.equal(link!.url, 'http://www.example.com/a');
  assert.equal(link!.children![0]!.value, 'www.example.com/a');
  const nodes = paragraph(tree);
  assert.equal(nodes[nodes.indexOf(link!) + 1]!.value, '）今天');
});

test('手写链接和纯英文自动链接原样不动', () => {
  const tree = parse('[维基](https://zh.wikipedia.org/wiki/中文) 和 https://example.com/a. 的说明');
  const [pretty, auto] = links(tree);
  assert.equal(pretty!.url, 'https://zh.wikipedia.org/wiki/中文');
  assert.equal(pretty!.children![0]!.value, '维基');
  assert.equal(auto!.url, 'https://example.com/a');
  assert.equal(auto!.children![0]!.value, 'https://example.com/a');
});

test('代码块和行内代码里的网址不归自动链接管', () => {
  const tree = parse('`https://a.com/x）今天`\n\n```\nhttps://b.com/y）今天\n```');
  assert.deepEqual(links(tree), []);
});

test('splitAutolink 只认切完还像网址的前半段', () => {
  assert.deepEqual(splitAutolink('https://a.com/x）今天'), { url: 'https://a.com/x', rest: '）今天' });
  assert.deepEqual(splitAutolink('www.example.com）x'), { url: 'www.example.com', rest: '）x' });
  assert.equal(splitAutolink('https://a.com/x'), null);
  assert.equal(splitAutolink('https://中文.com/x'), null);
  assert.equal(splitAutolink('前面中文https://a.com'), null);
});
