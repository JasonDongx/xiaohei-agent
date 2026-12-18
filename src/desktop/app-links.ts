// 应用里 HTTP(S) 链接的判定和点击规则：普通点击在侧栏「浏览器」页打开，按住 ⌘ / Ctrl 改用系统默认浏览器。
// 点击拦截在渲染进程 App.tsx；主进程的兜底（window.open、中键、划词浮窗）也只用这里的判定放行 http(s)。
// 纯函数，方便单测。

/** 是不是一个能打开的 http / https 地址。 */
export function isHttpUrl(input: string): boolean {
  try {
    const url = new URL(input);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 应用内链接（<a href>）的目标地址：只认带协议的 http(s) 绝对地址，返回规范化后的 URL。
 * 相对地址、锚点、mailto / file / javascript 这类协议都返回 null，交给原本的处理。
 */
export function linkHttpUrl(href: string | null | undefined): string | null {
  const text = href?.trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}
