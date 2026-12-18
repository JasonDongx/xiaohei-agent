// 消息里的 `/名字`：哪一段算 skill 调用、发送前怎么摆到开头。
// 纯文本逻辑，界面（输入框高亮、气泡比对）和 Host（发送）共用，不碰 pi，渲染进程也能直接引。

/** 一处 `/名字`：它在文本里的区间和名字（去掉 `/skill:` 前缀）。 */
export type SkillMention = { start: number; end: number; name: string };

/**
 * 文本里第一处能当 skill 调用的 `/名字`：名字在 names 里，前面是行首或空白，后面是空白或结尾。
 * `/Users/me`、`a/b`、`/aa:x` 这些路径和带冒号的写法都对不上；名字后面紧贴文字（`/aa帮我`）也不算。
 */
export function findSkillMention(text: string, names: readonly string[]): SkillMention | null {
  for (const match of text.matchAll(/(^|\s)\/(?:skill:)?([^\s/:]+)(?=\s|$)/g)) {
    const name = match[2];
    if (!names.includes(name)) continue;
    const index = match.index ?? 0;
    const start = index + match[1].length;
    return { start, end: index + match[0].length, name };
  }
  return null;
}

/**
 * 把 `/名字` 从原来的位置摘下来放到消息开头：skill 只在整条消息开头才展开，句中选的也得挪过去。
 * 摘走后两边的空格合一个，`/名字` 独占一行时不留空行；换行结构保留，段落不会塌。
 * 本来就在开头、或者文本里找不到这个名字时原样返回。
 */
export function hoistSkillMention(text: string, name: string): string {
  const mention = findSkillMention(text, [name]);
  if (!mention || mention.start === 0) return text;
  // 只吃行内的空格和 tab：换行是段落结构，得留着。
  const before = text.slice(0, mention.start).replace(/[ \t]+$/, '');
  let after = text.slice(mention.end).replace(/^[ \t]+/, '');
  if (before.endsWith('\n') && after.startsWith('\n')) after = after.slice(1);
  const body = !before
    ? after
    : !after
      ? before
      : before.endsWith('\n') || after.startsWith('\n')
        ? before + after
        : `${before} ${after}`;
  // 末尾没有内容了，别再留空行。
  const args = body.replace(/\n+$/, '');
  return args ? `/${name} ${args}` : `/${name}`;
}

/** `/名字 参数` 或 `/skill:名字 参数`：名字里没有空白、斜杠和冒号，后面空白隔开的是参数。 */
const COMMAND = /^\/(?:skill:)?([^\s/:]+)(?:\s+([\s\S]*))?$/;

/**
 * 发出去给 pi 的形式：`/名字 参数` → `/skill:名字 参数`，由 pi 把 SKILL.md 正文展开进这条消息。
 * 只认开头：句中选 skill 由输入框在发送前挪到开头（hoistSkillMention），这里不猜，
 * 不然粘贴的一段话里碰巧写着 `/名字` 也会把整条消息变成 skill 调用。
 * 名字不在已加载的名单里、`/Users/...` 这种路径都原样返回，当普通消息发。
 * 名字后面是换行时改成空格：pi 按第一个空格切名字，`/aa\n参数` 会被当成名叫「aa\n参数」的 skill。
 */
export function toSkillCommand(text: string, names: readonly string[]): string {
  const match = COMMAND.exec(text);
  if (!match || !names.includes(match[1])) return text;
  const args = match[2]?.trim();
  return args ? `/skill:${match[1]} ${args}` : `/skill:${match[1]}`;
}
