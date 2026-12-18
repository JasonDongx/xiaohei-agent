// 输入框里手动调用 skill：`/名字 要说的话`。
// pi 自己认 `/skill:名字 参数`，在 session.prompt / steer 里把 SKILL.md 正文展开进这条用户消息。
// 这里补两件事：短写法 `/名字` 转成 pi 的写法（写在句中选的也挪到开头）；展开后的消息还原成
// 「skill 名 + 用户写的话」，给气泡、会话标题和记忆整理用，免得整篇 SKILL.md 当成用户说的话。
import { parseSkillBlock } from '@earendil-works/pi-coding-agent';

// 纯文本的规则在 skill-mention.ts：渲染进程也要按同一套判断输入框里哪段是 skill，不能把 pi 带进前端。
export { findSkillMention, hoistSkillMention, toSkillCommand, type SkillMention } from './skill-mention.ts';

/** pi 展开过的用户消息：skill 名和用户自己写的那部分（可能为空）。不是 skill 调用时为 undefined。 */
export function skillInvocation(text: string): { skill: string; text: string } | undefined {
  const parsed = parseSkillBlock(text);
  return parsed ? { skill: parsed.name, text: parsed.userMessage ?? '' } : undefined;
}

/** 给标题、记忆看的一行：skill 调用写回 `/名字 参数`，正文不带。 */
export function withoutSkillBody(text: string): string {
  const invocation = skillInvocation(text);
  if (!invocation) return text;
  return invocation.text ? `/${invocation.skill} ${invocation.text}` : `/${invocation.skill}`;
}
