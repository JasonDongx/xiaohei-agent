// 文件预览：按文件名判断怎么看，以及各种大小上限。主进程、Host、渲染进程都引这里，纯函数。

/** text 是「先当文本试」：真正是不是文本要读到内容才知道（含 NUL 就是二进制）。 */
export type FileKind = 'text' | 'markdown' | 'html' | 'image' | 'pdf' | 'binary';

const MARKDOWN = new Set(['md', 'markdown', 'mdown', 'mkd']);
const HTML = new Set(['html', 'htm']);
const IMAGE = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif', 'svg']);
// 明确不是文本的常见扩展名：不用下载来嗅探，直接给信息卡。
const BINARY = new Set([
  'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'tar', 'jar', 'war', 'apk', 'ipa',
  'class', 'o', 'a', 'so', 'dylib', 'dll', 'exe', 'bin', 'dmg', 'pkg', 'iso', 'wasm', 'node', 'pyc',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'mp3', 'mp4', 'm4a', 'mov', 'avi', 'mkv', 'wav', 'flac', 'ogg', 'webm',
  'psd', 'ai', 'sketch', 'fig',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'key', 'numbers', 'pages',
  'sqlite', 'sqlite3', 'db', 'lockb',
]);

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  svg: 'image/svg+xml',
};

/** 文本最多读这么多字节；更大的只看开头，界面上提示。 */
export const TEXT_READ_LIMIT = 20 * 1024 * 1024;
/** 超过这个大小不做语法高亮：解析会占住主线程。 */
export const HIGHLIGHT_LIMIT = 1024 * 1024;
/** 有一行超过这么长（压缩过的 JS、单行 JSON）就不高亮、不折行：长行是编辑器最慢的情形。 */
export const LONG_LINE_LIMIT = 10_000;
/** 超长行（比 LONG_LINE_LIMIT 大得多）显示时截到这么多字符。 */
export const LINE_CLIP = 200_000;
/** 超过这个大小不提供「自动换行」：编辑器要为折行重新量每一行的高度。 */
export const WRAP_LIMIT = 2 * 1024 * 1024;
/** 对比（diff）时每一边最多这么大；更大的只给摘要，不逐行对比。 */
export const DIFF_LIMIT = 1024 * 1024;
/** 一个目录最多给界面列这么多项。 */
export const DIR_ENTRY_LIMIT = 5000;

/** 小写扩展名，不带点。没有扩展名、或者像 .gitignore 这样只有点开头的名字，返回空串。 */
export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

export function classifyFile(name: string): FileKind {
  const ext = extensionOf(name);
  if (ext === 'pdf') return 'pdf';
  if (IMAGE.has(ext)) return 'image';
  if (MARKDOWN.has(ext)) return 'markdown';
  if (HTML.has(ext)) return 'html';
  if (BINARY.has(ext)) return 'binary';
  return 'text';
}

/**
 * raw 接口返回的 Content-Type。除了图片和 PDF 一律 octet-stream：
 * Host 和应用同源，HTML、XML 之类绝不能让浏览器当页面去渲染。
 */
export function rawMime(name: string): string {
  const kind = classifyFile(name);
  if (kind === 'pdf') return 'application/pdf';
  if (kind === 'image') return IMAGE_MIME[extensionOf(name)] ?? 'application/octet-stream';
  return 'application/octet-stream';
}

/**
 * HTML 预览的静态资源路由（/api/files/asset/...）允许的 Content-Type。
 * 这条路由不带会话 Cookie、凭预览令牌访问，所以只放行图片、样式、字体和音视频；
 * 返回 null 的类型一律拒绝、不吐字节（HTML、JS、JSON、文本等走正常的带 Cookie 接口）。
 */
export function previewAssetMime(name: string): string | null {
  const ext = extensionOf(name);
  if (IMAGE.has(ext)) return IMAGE_MIME[ext] ?? null;
  return (
    {
      css: 'text/css; charset=utf-8',
      woff: 'font/woff',
      woff2: 'font/woff2',
      ttf: 'font/ttf',
      otf: 'font/otf',
      mp4: 'video/mp4',
      webm: 'video/webm',
      mov: 'video/quicktime',
      mp3: 'audio/mpeg',
      m4a: 'audio/mp4',
      wav: 'audio/wav',
      ogg: 'audio/ogg',
    } as Record<string, string>
  )[ext] ?? null;
}

/**
 * 「用电脑浏览器打开」本地站点预览路由（/api/files/site/<token>/...）允许的 Content-Type（HTML 由路由单独处理）。
 * 只放行静态网页需要的类型：JS 给 text/javascript（本来就是脚本文件），CSS/图片/字体/音视频按原类型，
 * PDF 给 application/pdf；其余文本/代码/JSON 一律 text/plain（配 nosniff），绝不让浏览器当可执行脚本解析。
 * 不认识的扩展名（如 .env、.pem、.sqlite）返回 null，路由直接拒绝。
 */
export function siteFileMime(name: string): string | null {
  const ext = extensionOf(name);
  if (ext === 'js' || ext === 'mjs') return 'text/javascript; charset=utf-8';
  if (ext === 'pdf') return 'application/pdf';
  if (SITE_PLAIN_TEXT_EXT.has(ext)) return 'text/plain; charset=utf-8';
  return previewAssetMime(name);
}

const SITE_PLAIN_TEXT_EXT = new Set([
  'md', 'markdown', 'mdown', 'mkd', 'txt', 'text', 'json', 'jsonc', 'log',
  'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf',
  'py', 'pyi', 'sh', 'bash', 'zsh', 'fish', 'rb', 'go', 'rs', 'java', 'kt',
  'c', 'h', 'cpp', 'cc', 'hpp', 'cs', 'swift', 'php', 'lua', 'sql',
  'ts', 'tsx', 'vue', 'svelte', 'xml',
]);

/**
 * HTML 预览的 CSP。不给 allow-same-origin：文档落在不透明源里，脚本能跑、交互能做，
 * 但碰不到应用的接口、cookie、localStorage 和父窗口 DOM；也不给弹窗、跳顶层、表单提交。
 * 图片、外链 CSS、字体和音视频额外放行 origin（Host 自己的 http://127.0.0.1:端口 地址，
 * 因为不透明源里写 'self' 匹配不到），配合 sendPreview 改写后的本机资源地址加载目录里的静态文件。
 * 外链脚本仍不放行，也不允许 fetch/联网、插 <base>。origin 必须由调用方校验过后再传。
 */
export function htmlPreviewCsp(origin: string): string {
  return [
    'sandbox allow-scripts',
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    `style-src 'unsafe-inline' ${origin}`,
    `img-src ${origin} data: blob:`,
    `font-src ${origin} data:`,
    `media-src ${origin} data: blob:`,
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join('; ');
}

/** 1536 → "1.5 KB"。预览工具栏上显示文件大小用。 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
