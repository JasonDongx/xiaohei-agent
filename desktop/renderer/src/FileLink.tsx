// 回复正文里的本机路径：行内代码 `src/a.ts:12`、链接 [a.ts](src/a.ts) 指向真实存在的文件或目录时画成链接，
// 点了在预览页打开（仓库外的目录在访达里显示）。是不是真的存在由 Host 查（located-paths.ts），不存在的照常显示。
import { createContext, useContext, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import type { ExtraProps } from 'react-markdown';
import { parseFileHref, parseFileMention } from '../../../src/desktop/file-mentions.ts';
import { classifyImageSrc, imageRawUrl, isImagePath } from '../../../src/desktop/message-images.ts';
import type { LocatedPathView } from '../../../src/desktop/protocol.ts';
import { parseWebUrl } from '../../../src/desktop/web-links.ts';
import { CodeBlockContext } from './CodeBlock.tsx';
import { useLocatedPath } from './located-paths.ts';

export type FileLinkScope = {
  /** 会话所在的仓库：回复里的相对路径按它算。自由对话为 null。 */
  workspaceId: string | null;
  /** 能不能在访达里显示仓库外的目录（浏览器预览里不能，那就不画成链接）。 */
  canReveal: boolean;
  open(target: LocatedPathView, line?: number): void;
};

/** 由 Conversation 提供；没有它的地方（别处复用 Markdown 时）一律不加链接。 */
export const FileLinkContext = createContext<FileLinkScope | null>(null);

type CodeProps = ComponentPropsWithoutRef<'code'> & ExtraProps;
type AnchorProps = ComponentPropsWithoutRef<'a'> & ExtraProps;
type ImageProps = ComponentPropsWithoutRef<'img'> & ExtraProps;

/**
 * react-markdown 的 code：
 * - 行内代码是完整网址（`https://…`）时包一层链接，默认在内置浏览器打开（按住 ⌘ / Ctrl 用系统默认浏览器）；
 * - 行内代码是本机路径时包一层链接，点了在预览里打开；
 * - 代码块里的网址不画链接（整块有复制按钮），代码块内容带着换行，parseFileMention 也不认，原样输出。
 */
export function MessageCode({ node: _node, children, ...rest }: CodeProps) {
  const scope = useContext(FileLinkContext);
  const inBlock = useContext(CodeBlockContext);
  const text = typeof children === 'string' ? children : null;
  const href = !inBlock && text ? parseWebUrl(text) : null;
  // 网址已经认下了就不再看成路径（hooks 不能放在分支里，先算好）。
  const mention = scope && text && !href ? parseFileMention(text) : null;
  const target = useLocatedPath(scope?.workspaceId ?? null, mention?.path ?? null);
  const code = <code {...rest}>{children}</code>;
  if (href) {
    return (
      <a className="link-code" href={href} target="_blank" rel="noreferrer" title="在内置浏览器里打开（按住 ⌘ / Ctrl 用系统浏览器）">
        {code}
      </a>
    );
  }
  if (!scope || !mention || !target || !openable(scope, target)) return code;
  return (
    <FileAnchor target={target} line={mention.line} scope={scope}>
      {code}
    </FileAnchor>
  );
}

/** react-markdown 的 a：网址默认在内置浏览器打开（按住 ⌘ / Ctrl 用系统默认浏览器）；指向本机文件的在预览页开；别的（锚点、找不到的路径）只留文字。 */
export function MessageLink({ node: _node, href, children }: AnchorProps) {
  const scope = useContext(FileLinkContext);
  const web = typeof href === 'string' && /^(https?:|mailto:)/i.test(href);
  const mention = scope && !web && href ? parseFileHref(href) : null;
  const target = useLocatedPath(scope?.workspaceId ?? null, mention?.path ?? null);
  if (web) {
    return (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    );
  }
  if (!scope || !mention || !target || !openable(scope, target)) return <span>{children}</span>;
  return (
    <FileAnchor target={target} line={mention.line} scope={scope}>
      {children}
    </FileAnchor>
  );
}

/**
 * react-markdown 的 img：本机图片走 Host 的 /api/files/raw（点了在预览页看原图），
 * 外链图片不加载（渲染页的 CSP 只放 self/data/blob），画成一行可点的文字；
 * 文件找不到也不留破图。定位还没回来时不画，免得先闪一下占位。
 */
export function MessageImage({ node: _node, src, alt, title }: ImageProps) {
  const scope = useContext(FileLinkContext);
  const source = classifyImageSrc(src);
  const target = useLocatedPath(scope?.workspaceId ?? null, source?.kind === 'path' ? source.path : null);
  const label = alt || title || '图片';
  if (source?.kind === 'inline') return <img className="message-image" src={source.src} alt={label} decoding="async" />;
  if (source?.kind === 'remote') {
    return (
      <a
        className="message-image-fallback"
        href={source.href}
        target="_blank"
        rel="noreferrer"
        title="外链图片不在对话里加载，点开在浏览器里看"
      >
        {label}
      </a>
    );
  }
  if (!scope || source?.kind !== 'path') return <span className="message-image-fallback">{label}</span>;
  if (target === undefined) return null;
  if (!target) return <span className="message-image-fallback">{label}（图片不存在）</span>;
  if (!isImagePath(target.path)) return <span className="message-image-fallback">{label}（不是图片文件）</span>;
  const url = imageRawUrl(scope.workspaceId, target);
  if (!url) return <span className="message-image-fallback">{label}（不是一个文件）</span>;
  return (
    <FileAnchor target={target} line={undefined} scope={scope}>
      <img className="message-image" src={url} alt={label} loading="lazy" decoding="async" />
    </FileAnchor>
  );
}

function openable(scope: FileLinkScope, target: LocatedPathView): boolean {
  return target.kind === 'file' || target.relative !== undefined || scope.canReveal;
}

/**
 * 不带 href：中键、⌘ 点击都不会被当成网址打开。
 * 用 role=link 加 tabIndex 让键盘也能用。
 */
function FileAnchor({
  target,
  line,
  scope,
  children,
}: {
  target: LocatedPathView;
  line: number | undefined;
  scope: FileLinkScope;
  children: ReactNode;
}) {
  const open = () => scope.open(target, line);
  return (
    <a
      className="file-link"
      role="link"
      tabIndex={0}
      title={linkTitle(target, line)}
      onClick={(event) => {
        event.preventDefault();
        open();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        open();
      }}
    >
      {children}
    </a>
  );
}

function linkTitle(target: LocatedPathView, line: number | undefined): string {
  if (target.kind === 'dir') return target.relative !== undefined ? '在预览的文件树里定位这个目录' : '在访达中显示';
  return line ? `在预览里打开，跳到第 ${line} 行` : '在预览里打开';
}
