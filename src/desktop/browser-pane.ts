// 对话里那张浏览器卡片和主进程之间的约定。主进程、渲染进程都引这里，别在两边各写一份。

/** 内嵌网页用的分区：浏览器页和对话里的卡片共用，登录一次两边都在。 */
export const BROWSER_PARTITION = 'persist:browser';

/** 卡片是本机的 <webview>，初始 src 里带这个标记，主进程靠它认出卡片属于哪个会话。 */
export const BROWSER_SESSION_TAG = 'xiaohei-browser';

/** 卡片是渲染进程收到 tool.started 才建的，比工具真正开跑晚一点；工具最多等这么久。 */
export const BROWSER_ATTACH_TIMEOUT_MS = 8000;

/** 卡片没给地址时的默认页。 */
export const BROWSER_HOME_URL = 'https://chat.deepseek.com/';

/** 「浏览器」页里问小黑时，附带的页面正文最多取多少字：主进程截断，Host 也按这个上限校验。 */
export const PAGE_TEXT_LIMIT = 20_000;

/** 卡片的初始地址：真正要去的页面由主进程 loadURL，这里只用来标记归属。 */
export function browserSessionSrc(sessionId: string): string {
  return `about:blank#${BROWSER_SESSION_TAG}=${encodeURIComponent(sessionId)}`;
}

/** 从 webview 的初始 src 里取会话 id；不是卡片就返回 null。 */
export function sessionFromBrowserSrc(src: string): string | null {
  const marker = `#${BROWSER_SESSION_TAG}=`;
  const index = src.indexOf(marker);
  if (index < 0) return null;
  const raw = src.slice(index + marker.length).split(/[&#]/)[0];
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}
