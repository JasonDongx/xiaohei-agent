// 输入框里打「/」弹出的 skill 菜单：什么时候弹、按什么排、选中后怎么改输入框。
import type { SkillView } from '../../../src/desktop/protocol.ts';
import { hoistSkillMention } from '../../../src/skill-mention.ts';

/** 光标所在的 `/xxx`：它在文本里的区间，和去掉 `skill:` 前缀的名字（可能为空）。 */
export type SlashToken = { start: number; end: number; query: string };

/**
 * 光标在某个 `/xxx` 里时返回它，否则 null，菜单不弹。`/` 要在开头或空白后面，开头和句中都认。
 * 名字后面打了空格（选过了、在写参数）、或者是 `/Users/...`、`a/b` 这种路径，都不弹。
 */
export function slashToken(text: string, caret: number): SlashToken | null {
  if (caret < 1 || caret > text.length) return null;
  let start = caret;
  while (start > 0 && !/\s/.test(text[start - 1])) start -= 1;
  let end = caret;
  while (end < text.length && !/\s/.test(text[end])) end += 1;
  if (text[start] !== '/' || caret <= start) return null;
  const query = text.slice(start + 1, end).replace(/^skill:/, '');
  return /[/:]/.test(query) ? null : { start, end, query };
}

/**
 * 名字开头对上的排最前，名字里含有的其次；同一档按名字排。
 * 名字一个都对不上才按说明搜（比如打中文 `/审批`）：不然 `/lark-ca` 会把说明里提到 lark-calendar 的一串都带出来。
 */
export function matchSkills(skills: readonly SkillView[], query: string): SkillView[] {
  const needle = query.toLowerCase();
  const byName = (a: SkillView, b: SkillView) => a.name.localeCompare(b.name);
  const named = skills
    .filter((skill) => skill.name.toLowerCase().includes(needle))
    .sort((a, b) => Number(!a.name.toLowerCase().startsWith(needle)) - Number(!b.name.toLowerCase().startsWith(needle)) || byName(a, b));
  if (named.length > 0) return named;
  return skills.filter((skill) => skill.description.toLowerCase().includes(needle)).sort(byName);
}

/**
 * 选中后把光标处的 `/xxx` 换成完整的名字，就放在原地：前后的字一个都不挪，接着写的人不会丢位置。
 * 后面没跟空白时补一个，免得下一句粘在名字上；光标落在名字后面。
 * skill 只有写在整条消息开头才会被展开，真的不在开头时，发送前再挪到开头（hoistSkillMention）。
 */
export function applySkill(text: string, name: string, caret: number): { text: string; caret: number } {
  const token = slashToken(text, caret) ?? { start: text.length, end: text.length };
  const rest = text.slice(token.end);
  // 后面是空白或者结尾都不用补；否则补一个空格，接着写不用先敲。
  const head = `/${name}${/^\s/.test(rest) ? '' : ' '}`;
  // 光标落在名字后面、原有文字前面：后面是空格就跳过去，换行时停在行尾。
  const skip = /^[ \t]/.test(rest) ? 1 : 0;
  return { text: text.slice(0, token.start) + head + rest, caret: token.start + head.length + skip };
}

/**
 * 本地占位气泡和 Host 发回来的正式条目是不是同一句。
 * skill 调用在 Host 那边拆成了名字和参数，本地还是原文（`/名字 参数`、`/skill:名字 参数`，
 * 或者句中选择留在原文里的 `帮我提交 /名字`），按同一套规则把 `/名字` 挪回开头再比。
 */
export function sameUserText(local: string, item: { text: string; skill?: string }): boolean {
  if (!item.skill) return local === item.text;
  const match = /^\/(?:skill:)?([^\s/:]+)(?:\s+([\s\S]*))?$/.exec(hoistSkillMention(local, item.skill));
  return match?.[1] === item.skill && (match[2] ?? '').trim() === item.text.trim();
}
