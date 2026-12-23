/** 窗口标题最多留这么长，和 QUICK_LIMITS.windowTitle 一致。 */
const MAX_WINDOW_TITLE = 300;

/**
 * 清理从系统读到的窗口标题。
 * Chrome 会在标题前塞一串不可见的零宽字符（防探测），直接交给模型就是乱码；
 * 这里把换行和连续空白压成一个空格，再去掉剩下的格式字符和控制字符，最后截断。
 */
export function cleanWindowTitle(raw: string): string {
  const text = raw
    .replace(/\s+/g, ' ')
    .replace(/[\p{Cf}\p{Cc}]/gu, '')
    .trim();
  return [...text].slice(0, MAX_WINDOW_TITLE).join('');
}
