// 输入框里打「@」弹出的 worker 菜单（派单给小黑 / Claude Code / Codex）：
// 什么时候弹、按什么筛、选中后怎么改输入框。纯函数，方便单测。
export type AtToken = { start: number; end: number; query: string };

export type MentionAgent = {
  id: string;
  name: string;
  detail?: string;
  /** 菜单里名字前面的小 logo 图片地址；不给时按内置三类的 id 找。 */
  logo?: string;
};

/**
 * 光标所在的 `@xxx`：它在文本里的区间和去掉 @ 的搜索词，否则 null，菜单不弹。
 * `@` 要在开头或空白后面（邮箱 user@example.com 不弹）；后面打了空格（选过了、在写正文）也不弹。
 */
export function atToken(text: string, caret: number): AtToken | null {
  if (caret < 1 || caret > text.length) return null;
  let start = caret;
  while (start > 0 && !/\s/.test(text[start - 1])) start -= 1;
  let end = caret;
  while (end < text.length && !/\s/.test(text[end])) end += 1;
  if (text[start] !== '@') return null;
  // `@` 前面必须是开头或空白：邮箱、`a@b` 这类不认。
  if (start > 0 && !/\s/.test(text[start - 1])) return null;
  const query = text.slice(start + 1, end);
  if (/[@/:]/.test(query)) return null;
  return { start, end, query };
}

/** 按名字筛：名字里含搜索词就留下（大小写不敏感）；搜索词为空时全列。 */
export function matchMentions<T extends MentionAgent>(agents: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...agents];
  return agents.filter((agent) => agent.name.toLowerCase().includes(needle));
}

/**
 * 选中后把光标处的 `@xxx` 换成 `@名字`，留在原地：前后的字一个都不挪，后面没空白时补一个，
 * 光标落在名字后面（后面本来就有空格就跳过去）。
 */
export function applyMention(text: string, name: string, caret: number): { text: string; caret: number } {
  const token = atToken(text, caret) ?? { start: text.length, end: text.length };
  const rest = text.slice(token.end);
  const head = `@${name}${/^\s/.test(rest) ? '' : ' '}`;
  const skip = /^[ \t]/.test(rest) ? 1 : 0;
  return { text: text.slice(0, token.start) + head + rest, caret: token.start + head.length + skip };
}
