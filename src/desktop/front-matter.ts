// Markdown 开头的 YAML front matter（SKILL.md、博客文章都有）：拆出来单独显示，别让 `---` 变成横线、
// 中间几行被下一条 `---` 顶成一大段粗体标题。纯函数，不引 YAML 库：只认顶层 `key: value`，够显示用。
// 取舍：嵌套的 map / 列表不解析，缩进去掉后原样当文本给；锚点、合并键、多文档这些不管。
// 内容不像 front matter（出现普通正文行）时返回原文，当普通 Markdown 渲染。

export type FrontMatterEntry = {
  key: string;
  value: string;
  /** 嵌套的 map / 列表、`|` 块：换行和缩进有意义，要用等宽字原样显示。 */
  raw: boolean;
};

export type FrontMatterSplit = {
  entries: FrontMatterEntry[];
  /** 去掉 front matter 之后的正文；没有 front matter 时就是原文。 */
  body: string;
};

/** 块超过这么多行就不当 front matter：多半是两条分隔线夹着一大段正文。 */
const MAX_LINES = 200;
const KEY_LINE = /^([A-Za-z_][\w.-]*)[ \t]*:(?:[ \t]+(.*))?$/;
const CLOSE_LINE = /^(?:---|\.\.\.)[ \t]*$/;
const BLOCK_SCALAR = /^([|>])[+-]?\d*$/;

export function splitFrontMatter(text: string): FrontMatterSplit {
  const none: FrontMatterSplit = { entries: [], body: text };
  const open = /^---[ \t]*\r?\n/.exec(text);
  if (!open) return none;

  const lines: string[] = [];
  let position = open[0].length;
  let body: string | null = null;
  while (lines.length <= MAX_LINES) {
    const newline = text.indexOf('\n', position);
    const end = newline < 0 ? text.length : newline + 1;
    const line = text.slice(position, end).replace(/\r?\n$/, '');
    if (CLOSE_LINE.test(line)) {
      body = text.slice(end);
      break;
    }
    if (newline < 0) return none;
    lines.push(line);
    position = end;
  }
  if (body === null) return none;

  // 每一行都得像 YAML：空行、注释、顶层 key、缩进续行、顶层列表项。第一条有内容的行必须是 key。
  const meaningful = lines.filter((line) => line.trim() !== '');
  if (meaningful.length > 0 && !KEY_LINE.test(meaningful[0]!)) return none;
  for (const line of meaningful) {
    if (!(KEY_LINE.test(line) || /^[ \t]/.test(line) || /^#/.test(line) || /^-[ \t]/.test(line))) return none;
  }

  return { entries: buildEntries(lines), body };
}

type Draft = { key: string; first: string; rest: string[] };

function buildEntries(lines: string[]): FrontMatterEntry[] {
  const drafts: Draft[] = [];
  for (const line of lines) {
    const match = KEY_LINE.exec(line);
    if (match) {
      drafts.push({ key: match[1]!, first: (match[2] ?? '').trim(), rest: [] });
    } else if (drafts.length > 0 && !line.startsWith('#')) {
      drafts[drafts.length - 1]!.rest.push(line);
    }
  }
  return drafts.map(finish);
}

function finish({ key, first, rest }: Draft): FrontMatterEntry {
  while (rest.length > 0 && rest[rest.length - 1]!.trim() === '') rest.pop();

  const block = BLOCK_SCALAR.exec(first);
  if (block) {
    const lines = dedent(rest);
    // `|` 保留换行；`>` 把相邻的行折成一段，空行才算换段。
    const value = block[1] === '|' ? lines.join('\n') : fold(lines);
    return { key, value, raw: block[1] === '|' };
  }
  if (first === '' && rest.length > 0) return { key, value: dedent(rest).join('\n'), raw: true };
  // 单行，或引号 / 普通标量折成了好几行：按 YAML 规则用空格连起来。
  const joined = [first, ...rest.map((line) => line.trim())].filter((part) => part !== '').join(' ');
  return { key, value: scalar(joined), raw: false };
}

function dedent(lines: string[]): string[] {
  const indents = lines.filter((line) => line.trim() !== '').map((line) => /^[ \t]*/.exec(line)![0].length);
  const cut = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(Math.min(cut, /^[ \t]*/.exec(line)![0].length)));
}

function fold(lines: string[]): string {
  const paragraphs: string[][] = [[]];
  for (const line of lines) {
    if (line.trim() === '') paragraphs.push([]);
    else paragraphs[paragraphs.length - 1]!.push(line.trim());
  }
  return paragraphs.map((paragraph) => paragraph.join(' ')).join('\n');
}

function scalar(source: string): string {
  const double = /^"([\s\S]*)"$/.exec(source);
  if (double) return double[1]!.replace(/\\(["\\n])/g, (_, char: string) => (char === 'n' ? '\n' : char));
  const single = /^'([\s\S]*)'$/.exec(source);
  if (single) return single[1]!.replaceAll("''", "'");
  // 普通标量里「空格 + #」之后是注释。
  return source.replace(/[ \t]+#.*$/, '');
}
