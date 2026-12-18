// 回复里的路径：哪段行内代码、哪个链接是在说本机上的文件或目录。纯函数，只看字面、不碰磁盘；
// 真的存在与否交给 Host 的 /api/files/locate，存在的才画成链接，所以这里宁可多认一些。

export type FileMention = {
  /** 原样交给 Host 定位的路径：绝对路径、~/…，或者相对仓库根目录。 */
  path: string;
  /** 写了 :行号、:行号:列号、:起-止、#L行号 时的行号，从 1 算。 */
  line?: number;
};

const MAX_CHARS = 1024;
const LINE_SUFFIX = /(?::(\d+)(?:[:-]\d+)?|#L(\d+)(?:-L?\d+)?)$/;
/** 路径里几乎不会有、命令和代码里常见的字符。 */
const NOT_PATH = /[`*?<>|"'{}$;&=,#\\\n\r\t]/;
/** 开头像 http:、mailto:、desktop:pack 这样带冒号的，不是路径。 */
const SCHEME_LIKE = /^[a-z][a-z0-9+.-]*:/i;
/** 能带空格的写法：绝对路径、主目录、./、../。 */
const ANCHORED = /^(?:\/|~\/|\.\.?\/)/;
/** 没有斜杠时要像个文件名：扩展名里至少有一个字母（1.5、127.0.0.1 这类数字不算），点文件也算。 */
const FILE_NAME = /^[^/]*\.[\w-]*[A-Za-z][\w-]*$/;

/**
 * 一段行内代码是不是路径。认这几种：
 * - /…、~/…、./…、../… 开头的，可以带空格（~/Library/Application Support/…）；
 * - 不带空格、含 / 的（src/desktop/files.ts）；
 * - 不带空格、像文件名的（package.json、.env）。
 * 末尾的行号单独取出来。命令、参数、URL、包名（@scope/name）不认。
 * 带换行的不认：行内代码里的换行会变成空格，只有代码块的内容带换行（末尾总有一个），代码块里不加链接。
 */
export function parseFileMention(text: string): FileMention | null {
  if (text.includes('\n')) return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_CHARS || trimmed.startsWith('-') || trimmed.startsWith('@')) return null;
  const { path, line } = splitLine(trimmed);
  if (!path || NOT_PATH.test(path) || SCHEME_LIKE.test(path)) return null;
  if (ANCHORED.test(path)) {
    // 光一个 /、~/、./ 不算。
    if (!/[^/.~]/.test(path)) return null;
  } else if (/\s/.test(path) || (!path.includes('/') && !FILE_NAME.test(path))) {
    return null;
  }
  return line ? { path, line } : { path };
}

/**
 * Markdown 链接的地址是不是本机路径（[files.ts](src/desktop/files.ts#L33)）。
 * 调用方先处理 http、mailto 这类网址；锚点、别的协议返回 null。地址里的百分号编码会还原。
 */
export function parseFileHref(href: string): FileMention | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const hash = trimmed.indexOf('#');
  const fragment = hash >= 0 ? trimmed.slice(hash + 1) : '';
  const bare = (hash >= 0 ? trimmed.slice(0, hash) : trimmed).split('?')[0] ?? '';
  let decoded = bare;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    // 不是合法的百分号编码，按原样用。
  }
  const { path, line } = splitLine(decoded);
  if (!path || SCHEME_LIKE.test(path)) return null;
  const fragmentLine = /^L(\d+)(?:-L?\d+)?$/.exec(fragment)?.[1];
  const target = line ?? (fragmentLine ? positive(fragmentLine) : undefined);
  return target ? { path, line: target } : { path };
}

function splitLine(text: string): { path: string; line?: number } {
  const match = LINE_SUFFIX.exec(text);
  if (!match) return { path: text };
  const line = positive(match[1] ?? match[2] ?? '');
  return line ? { path: text.slice(0, match.index), line } : { path: text.slice(0, match.index) };
}

function positive(digits: string): number | undefined {
  const value = Number(digits);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
