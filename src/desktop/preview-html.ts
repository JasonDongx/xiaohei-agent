// HTML 预览的资源地址改写（纯函数）：把相对路径的图片、CSS、字体、音视频地址改到本机的
// 预览资源路由（/api/files/asset/...，地址里带预览令牌），让目录式 HTML 里的静态文件能在沙箱 iframe 里加载。
//
// 刻意不用 <base href>：它会把 <a href="#章节"> 页内锚点带去资源路由，也会弄坏内联 SVG 的 fill="url(#渐变)"。
// 所有改写都是原位替换属性值 / url() 参数，不重排标签结构；认不出或不该改的地址一律原样保留。
import { resolveRelative } from './preview-paths.ts';

/** 各标签允许改写的资源属性；<script src>、<a href> 刻意不在里面（外链 JS 仍禁，页内链接不动）。 */
const RESOURCE_ATTRS: Record<string, readonly string[]> = {
  img: ['src', 'srcset'],
  source: ['src', 'srcset'],
  video: ['src', 'poster'],
  audio: ['src'],
  link: ['href'],
};

// 带 scheme（http:、data:、blob:、file: 等）或协议相对 // 的地址是完整 URL，不当本地相对文件改写。
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * fromFile 是当前 HTML 相对范围根的路径（仓库内相对仓库根；仓库外是相对 / 的路径，绝对路径去掉开头 /）。
 * makeAssetUrl 把解析好的相对根路径换成预览资源 URL（返回 null 表示不改写）。
 */
export function rewritePreviewHtml(
  html: string,
  fromFile: string,
  makeAssetUrl: (target: string) => string | null,
): string {
  const rewriteUrl = (rawUrl: string): string => {
    const value = rawUrl.trim();
    if (!value || value.startsWith('#') || value.startsWith('//') || SCHEME_RE.test(value)) return rawUrl;
    const target = resolveRelative(fromFile, value);
    if (!target) return rawUrl;
    const assetUrl = makeAssetUrl(target);
    if (!assetUrl) return rawUrl;
    // SVG 的 icon.svg#id 这类片段标识保留在末尾；本地文件读取本身不看 query。
    const hashAt = value.indexOf('#');
    return hashAt >= 0 ? `${assetUrl}${value.slice(hashAt)}` : assetUrl;
  };

  // 优先整体吃掉 <script>...</script> 和 <style>...</style>：script 内容原样跳过（不碰里面的字符串，外链 src 也不改），
  // style 内容只改 url()。剩下的开标签里，属性值可能含 >，所以匹配时跳过引号包围的部分，不动闭合标签和注释。
  const tokens = /<(script|style)\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/\1\s*>|<([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  return html.replace(tokens, (full, rawPaired, attrs, body, rawTag, tagAttrs) => {
    if (rawPaired !== undefined) {
      if (String(rawPaired).toLowerCase() === 'script') return full;
      return `<${rawPaired}${attrs}>${rewriteCssUrls(String(body ?? ''), rewriteUrl)}</${rawPaired}>`;
    }
    let nextAttrs = String(tagAttrs ?? '');
    const tag = String(rawTag ?? '').toLowerCase();
    for (const attr of RESOURCE_ATTRS[tag] ?? []) {
      nextAttrs = replaceAttribute(nextAttrs, attr, (value) =>
        attr === 'srcset' ? rewriteSrcset(value, rewriteUrl) : rewriteUrl(value),
      );
    }
    nextAttrs = replaceAttribute(nextAttrs, 'style', (value) => rewriteCssUrls(value, rewriteUrl));
    return `<${rawTag}${nextAttrs}>`;
  });
}

/** 只替换属性值子串，保留属性名大小写、等号两边空格和原来的引号；新值里的引号按外层引号转义成 HTML 实体。 */
function replaceAttribute(tagAttrs: string, attr: string, fn: (value: string) => string): string {
  const re = new RegExp(`(\\s${attr}\\s*=\\s*)("[^"]*"|'[^']*'|[^\\s"'=<>` + '\\u0060' + `]+)`, 'gi');
  return tagAttrs.replace(re, (_full, lead: string, rawValue: string) => {
    const quoted = rawValue.startsWith('"') || rawValue.startsWith("'");
    const value = quoted ? rawValue.slice(1, -1) : rawValue;
    const next = fn(value);
    if (next === value) return `${lead}${rawValue}`;
    if (quoted) {
      const safe = rawValue[0] === '"' ? next.replace(/"/g, '&quot;') : next.replace(/'/g, '&#39;');
      return `${lead}${rawValue[0]}${safe}${rawValue[0]}`;
    }
    return `${lead}"${next}"`;
  });
}

/** srcset="a.png 1x, b.png 2x"：逐项只改第一个 token（地址），保留后面的密度/宽度描述。 */
function rewriteSrcset(value: string, rewriteUrl: (url: string) => string): string {
  return value
    .split(',')
    .map((part) => {
      const trimmed = part.trim();
      if (!trimmed) return part;
      const leading = part.slice(0, part.length - part.trimStart().length);
      const spaceAt = trimmed.search(/\s/);
      const url = spaceAt < 0 ? trimmed : trimmed.slice(0, spaceAt);
      const descriptor = spaceAt < 0 ? '' : trimmed.slice(spaceAt);
      const next = rewriteUrl(url);
      return next === url ? part : `${leading}${next}${descriptor}`;
    })
    .join(',');
}

/** CSS 里的 url(...)：跳过 data:、http(s): 和 #id（SVG 渐变/滤镜引用），其余按相对路径改写。 */
function rewriteCssUrls(css: string, rewriteUrl: (url: string) => string): string {
  return css.replace(/url\(\s*("[^"]*"|'[^']*'|[^)'"]*)\s*\)/gi, (full, rawInner: string) => {
    const inner = rawInner.trim();
    const quoted =
      (inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"));
    const url = quoted ? inner.slice(1, -1) : inner;
    const next = rewriteUrl(url);
    if (next === url) return full;
    // 编码后的 asset URL 不含引号和括号；hash 部分兜底把双引号转义掉。
    return `url("${next.replace(/"/g, '%22')}")`;
  });
}
