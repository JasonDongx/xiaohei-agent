// 回复里行内代码包着的网址（`https://…`）：默认在内置浏览器打开（按住 ⌘ / Ctrl 用系统默认浏览器）。
// 只认带 http(s):// 的完整地址；裸域名（example.com/x）不算——它和本机文件路径、
// 包名长得太像，宁可不当链接，也别把 `src/a.ts` 这类东西误开成网页。纯函数，方便单测。

const MAX_CHARS = 2048;
const HTTP = /^https?:\/\/\S+$/i;

/** 一段行内代码是不是网址：是就原样返回（留着文档里的写法），不是返回 null。 */
export function parseWebUrl(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_CHARS || !HTTP.test(trimmed)) return null;
  try {
    // 只用来确认能解析、有主机名；返回原文，别把 `:` 之后转义成 %3A 之类让人认不出。
    const url = new URL(trimmed);
    return url.hostname ? trimmed : null;
  } catch {
    return null;
  }
}
