// 「浏览器」页地址栏的输入解析和发给模型的页面信息。纯函数，主进程、渲染进程都能引，也方便单独测。

/** 地址栏里不像网址的输入拿去搜索。 */
export const SEARCH_URL = 'https://www.bing.com/search?q=';

/** 自由浏览最多同时开几个标签：每个标签是一个独立的渲染进程。 */
export const MAX_WEB_TABS = 12;

export type AddressResult = { ok: true; url: string; kind: 'url' | 'search' } | { ok: false; reason: string };

// 主机名：localhost、IPv4、带点的域名（含中文域名），或者带端口的单段内网主机名（myhost:8080）。
const HOST = String.raw`(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}|[\p{L}\p{N}-]+(?=:\d))`;
const HOST_LIKE = new RegExp(`^${HOST}(?::\\d{1,5})?(?:[/?#]\\S*)?$`, 'iu');
// 这些写法后面没有 //，但同样不是网页。
const NON_WEB_SCHEME = /^(?:javascript|data|file|blob|about|chrome|view-source|vbscript|filesystem):/i;

/**
 * 把地址栏里敲的内容变成要打开的地址。
 * 带 http(s):// 的原样打开；像域名的补协议（本机、IP、单段内网名补 http，其余补 https）；
 * 其余当搜索词。其他协议一律不放行，免得地址栏变成打开本地文件的口子。
 */
export function resolveAddress(input: string): AddressResult {
  const text = input.trim();
  if (!text) return { ok: false, reason: '先输入网址或要搜索的内容' };

  if (/^https?:\/\//i.test(text)) return webUrl(text);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || NON_WEB_SCHEME.test(text)) {
    return { ok: false, reason: '只支持 http 和 https 网址' };
  }
  if (!/\s/.test(text) && HOST_LIKE.test(text)) {
    return webUrl(`${isLocalHost(text) ? 'http' : 'https'}://${text}`);
  }
  return { ok: true, url: SEARCH_URL + encodeURIComponent(text), kind: 'search' };
}

function webUrl(text: string): AddressResult {
  try {
    const url = new URL(text);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) {
      return { ok: true, url: url.href, kind: 'url' };
    }
  } catch {
    // 落到下面的统一提示。
  }
  return { ok: false, reason: '网址格式不对' };
}

/** 本机、IP 和没有点的内网主机名，通常没有 https。 */
function isLocalHost(text: string): boolean {
  const host = (text.match(/^[^/:?#]+/)?.[0] ?? '').toLowerCase();
  return host === 'localhost' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || !host.includes('.');
}

/** 地址栏里显示用：空白页不显示地址。 */
export function displayAddress(url: string): string {
  return !url || url === 'about:blank' ? '' : url;
}

/**
 * 发给模型的页面地址：只留域名和路径。
 * 查询串和 # 后面常带 token、会话 id，对回答没用，不外发。
 */
export function pageAddressForModel(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '';
  }
}
