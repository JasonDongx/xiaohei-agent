// 对话正文里的 Markdown 图片：地址分三类。本机图片不直接拼地址，先由 Host 的 /api/files/locate
// 确认文件真的存在，再走 /api/files/raw 显示；外链图片 CSP 不放行（渲染页的 img-src 只有 self/data/blob），
// 画成可点的文字，点了默认在内置浏览器打开（按住 ⌘ / Ctrl 用系统浏览器）。认不出的协议一律不加载。纯函数。

import { basenameOf } from './preview-paths.ts';
import type { LocatedPathView } from './protocol.ts';
import { classifyFile } from './file-kinds.ts';

export type MessageImageSource =
  /** 能直接画进 <img> 的地址：data: 内联图。 */
  | { kind: 'inline'; src: string }
  /** 外链。不加载图片本身，点了默认在内置浏览器打开（按住 ⌘ / Ctrl 用系统浏览器）。 */
  | { kind: 'remote'; href: string }
  /** 本机路径，交给 locate 查存在与否（相对仓库根目录、绝对路径、~/… 都行）。 */
  | { kind: 'path'; path: string };

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** Markdown 图片地址怎么处理。空地址、认不出的协议（file:、锚点等）返回 null。 */
export function classifyImageSrc(src: string | undefined): MessageImageSource | null {
  const href = src?.trim();
  if (!href) return null;
  // //cdn.example.com/a.png 是协议相对地址，也算外链。
  if (href.startsWith('//') || /^https?:/i.test(href)) return { kind: 'remote', href };
  // 只放图片的 data：data:text/html 之类不进 <img>，免得白占一个加载位。
  if (/^data:image\//i.test(href)) return { kind: 'inline', src: href };
  if (SCHEME.test(href) || href.startsWith('#')) return null;
  const path = barePath(href);
  return path ? { kind: 'path', path } : null;
}

/** 去掉 ?query、#fragment 和百分号编码：Markdown 里 `%E6%88%AA%E5%9B%BE.png` 和 `截图.png` 是同一个文件。 */
function barePath(href: string): string | null {
  const bare = href.split('#')[0]?.split('?')[0] ?? '';
  if (!bare) return null;
  let decoded = bare;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    // 不是合法的百分号编码，按原样用。
  }
  return decoded.trim() || null;
}

/** 这个路径看着是图片吗（按扩展名）。Markdown 里 `![](README.md)` 这种不画成图，省一个破图框。 */
export function isImagePath(file: string): boolean {
  return classifyFile(basenameOf(file)) === 'image';
}

/**
 * 本机图片给 <img> 用的地址：在仓库里的按仓库读，仓库外的按绝对路径读（和预览页开仓库外文件是同一条路）。
 * 还没定位到、或者定位到的东西不是文件时返回 null。
 */
export function imageRawUrl(workspaceId: string | null, target: LocatedPathView | null | undefined): string | null {
  if (!target || target.kind !== 'file') return null;
  if (target.relative !== undefined && workspaceId) return rawUrl(workspaceId, target.relative);
  return rawUrl('', target.path.replace(/^\//, ''));
}

/** 和渲染端 files-api 的 rawUrl 同一套拼法；scope 为空表示仓库外，path 是绝对路径。 */
function rawUrl(scope: string, file: string): string {
  const query = scope
    ? `workspaceId=${encodeURIComponent(scope)}&path=${encodeURIComponent(file)}`
    : `path=${encodeURIComponent(`/${file}`)}`;
  return `/api/files/raw?${query}`;
}
