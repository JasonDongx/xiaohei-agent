// 划词「追问」「转到小黑」和「引用」带进输入框的引用内容：
// 选中的文字连同来源、所在内容、已经问过的问答写成一段，贴成输入框顶部的引用卡片，
// 发送时变成「> 」引用块，小黑读到的就是这段文字。

export type SelectionQuoteInput = {
  /** 选中的文字。 */
  text: string;
  /** 全局划词时选中文字所在的应用名；应用内划词不传，写成「界面里」。 */
  app?: string;
  /** 选中文字所在窗口的标题（网页标题、文档名），拿到就带上。 */
  windowTitle?: string;
  /** 选中文字所在的那块内容（应用内划词：整条消息、代码块）。 */
  context?: string;
  /** 已经问过的问答，最早的在前。 */
  history?: readonly { question: string; answer: string }[];
};

/** 引用内容：先说在哪选的，再放原文；有所在内容、问过的问答接着附上。 */
export function selectionQuote(input: SelectionQuoteInput): string {
  const where = input.app
    ? input.windowTitle
      ? `在「${input.app}」的窗口「${input.windowTitle}」里`
      : `在「${input.app}」里`
    : '在界面里';
  const lines = [`下面是我${where}选中的一段文字：`, '"""', input.text, '"""'];
  if (input.context) lines.push('', '它所在的内容：', '"""', input.context, '"""');
  if (input.history?.length) {
    lines.push('', '刚刚问过：');
    for (const turn of input.history) lines.push(`问：${turn.question}`, `答：${turn.answer}`);
  }
  lines.push('', '');
  return lines.join('\n');
}
