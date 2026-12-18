// 划词「引用」：选中的文字先作为卡片贴在输入框顶部，发出去时写成消息里的引用块，气泡里再还原成引用样式。
// 引用在消息里就是普通文字，每行前面一个「> 」，模型看到的也是这个样子，不用另开一条消息通道。

/** 引用块的一段：quote 是去掉「> 」之后的原文，text 是引用之外的话。 */
export type QuoteSegment = { kind: 'quote' | 'text'; text: string };

/** 选中的文字整理成一段引用：统一换行，去掉首尾空白，连续空行压成一行。全是空白时返回空串。 */
export function normalizeQuote(selected: string): string {
  return selected.replace(/\r\n?/g, '\n').trim().replace(/\n[ \t]*(?:\n[ \t]*)+/g, '\n\n');
}

/** 一段引用写成消息里的引用块：每行前加「> 」，空行只留「>」。全是空白时返回空串。 */
export function toQuoteBlock(selected: string): string {
  const body = normalizeQuote(selected);
  if (!body) return '';
  return body
    .split('\n')
    .map((line) => (line.trim() ? `> ${line.trimEnd()}` : '>'))
    .join('\n');
}

/** 加一段引用。整理后是空的、或者已经引过一模一样的，原样返回。 */
export function addQuote(quotes: readonly string[], selected: string): string[] {
  const body = normalizeQuote(selected);
  return !body || quotes.includes(body) ? [...quotes] : [...quotes, body];
}

/** 开头是 `/名字` 的 skill 调用：skill 只在整条消息开头才展开，引用不能挤到它前面。和 src/skill-command.ts 的判法一致。 */
const SKILL_START = /^\/(?:skill:)?[^\s/:]+(?:\s|$)/;

/**
 * 发送时把引用卡片和输入框里的话拼成一条消息：引用在前，问题在后，块与块之间空一行。
 * 问题是 skill 调用时引用放到后面，当作参数的一部分，免得 `/名字` 不在开头而不被展开。
 */
export function withQuotes(text: string, quotes: readonly string[]): string {
  const blocks = quotes.map(toQuoteBlock).filter(Boolean).join('\n\n');
  if (!blocks) return text;
  if (!text) return blocks;
  return SKILL_START.test(text) ? `${text}\n\n${blocks}` : `${blocks}\n\n${text}`;
}

/** withQuotes 的反向：把排队的消息放回输入框时，引用拆回卡片，剩下的话回输入框。 */
export function quotesFromText(message: string): { quotes: string[]; text: string } {
  const segments = splitQuotes(message);
  if (segments.length === 0) return { quotes: [], text: message };
  return {
    quotes: segments.filter((segment) => segment.kind === 'quote').reduce<string[]>((all, segment) => addQuote(all, segment.text), []),
    text: segments
      .filter((segment) => segment.kind === 'text')
      .map((segment) => segment.text)
      .join('\n'),
  };
}

const QUOTE_LINE = /^>[ \t]?(.*)$/;

/**
 * 把一条消息拆成引用块和普通文字，给气泡渲染用。没有引用时返回空数组，调用方照原样显示。
 * 连续以「>」开头的行算一个引用块；引用和文字之间用来分隔的空行不算内容。
 */
export function splitQuotes(text: string): QuoteSegment[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const segments: QuoteSegment[] = [];
  let kind: QuoteSegment['kind'] | null = null;
  let buffer: string[] = [];

  const flush = () => {
    if (kind === null) return;
    // 引用里的空行（「>」单独一行）要保留；文字段首尾的分隔空行去掉。
    const body = kind === 'quote' ? buffer.join('\n').trim() : buffer.join('\n').replace(/^\n+|\n+$/g, '');
    if (body.trim()) segments.push({ kind, text: body });
    buffer = [];
  };

  for (const line of lines) {
    const match = QUOTE_LINE.exec(line);
    const next: QuoteSegment['kind'] = match ? 'quote' : 'text';
    if (next !== kind) {
      flush();
      kind = next;
    }
    buffer.push(match ? match[1] : line);
  }
  flush();

  return segments.some((segment) => segment.kind === 'quote') ? segments : [];
}
