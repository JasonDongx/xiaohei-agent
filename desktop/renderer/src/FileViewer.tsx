import { lazy, Suspense, useEffect, useState } from 'react';
import {
  HIGHLIGHT_LIMIT,
  LINE_CLIP,
  LONG_LINE_LIMIT,
  TEXT_READ_LIMIT,
  WRAP_LIMIT,
  classifyFile,
  formatBytes,
} from '../../../src/desktop/file-kinds.ts';
import { clipLongLines, decodeText, looksBinary, textStats, type TextEncoding } from '../../../src/desktop/file-text.ts';
import { basenameOf, type PathLead } from '../../../src/desktop/preview-paths.ts';
import { SizeLru } from '../../../src/desktop/size-lru.ts';
import { Icon } from './Icon.tsx';
import { createSitePreviewUrl, loadRawBytes, previewUrl, rawUrl } from './files-api.ts';
import type { LineJump } from './CodeViewer.tsx';
import { MarkdownViewer } from './MarkdownViewer.tsx';
import { ThemeMenu } from './ThemeMenu.tsx';
import { Segmented, ViewerBar } from './ViewerBar.tsx';

// CodeMirror 和它的语言包很大：第一次预览文本时才加载，不拖慢应用启动。
const CodeViewer = lazy(() => import('./CodeViewer.tsx'));

type TextDoc = {
  text: string;
  encoding: TextEncoding;
  size: number;
  truncated: boolean;
  lines: number;
  maxLineLength: number;
  clipped: boolean;
  etag: string;
  highlight: boolean;
};

type ViewState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'text'; doc: TextDoc }
  | { status: 'binary'; size: number }
  | { status: 'image'; size: number; version: string }
  | { status: 'pdf'; size: number; version: string };

/** 读过的文本按大小限额缓存：切回标签、重新打开是瞬间的，之后再用 ETag 悄悄核对有没有变。 */
const CACHE_LIMIT = 50 * 1024 * 1024;
const docCache = new SizeLru<string, TextDoc>(CACHE_LIMIT, (doc) => doc.text.length * 2);

const ENCODING_LABEL: Record<TextEncoding, string> = {
  'utf-8': 'UTF-8',
  'utf-16le': 'UTF-16 LE',
  'utf-16be': 'UTF-16 BE',
  gb18030: 'GB18030',
};

type FileViewerProps = {
  /** 仓库 id，或者 LOCAL_SCOPE（仓库外的文件），见 files-api.ts。 */
  scope: string;
  /** 在 scope 里的路径。 */
  path: string;
  /** 仓库外的文件：路径栏从 ~ 或 / 起。 */
  lead?: PathLead;
  /** 从对话里点 `文件:行号` 打开的：跳到这一行。Markdown 会先切到源码。 */
  jump?: LineJump;
  /** 跳过去了：预览页记下来，之后重新打开这个标签时恢复滚动位置，不再跳。 */
  onJumped?: (nonce: number) => void;
  /** 窗口回到前台、Agent 改完文件等时机会加一：用来悄悄核对文件有没有变。 */
  tick: number;
  initialScroll: number;
  onScroll(top: number): void;
  onOpenPath(path: string): void;
  /** 点路径栏上的目录。不传就只显示、不能点。 */
  onRevealDir?: (dir: string) => void;
  codeTheme: string;
  onCodeTheme(id: string): void;
};

export function FileViewer(props: FileViewerProps) {
  const { scope, path, jump, tick, initialScroll, onScroll, onOpenPath, onRevealDir } = props;
  const name = basenameOf(path);

  /** 交给系统默认浏览器打开这个 HTML：用只读站点 URL，脚本/本地 fetch/PDF 都能正常跑。 */
  async function openInComputerBrowser(): Promise<void> {
    if (openSiteBusy) return;
    setOpenSiteBusy(true);
    setOpenSiteError(null);
    try {
      const url = await createSitePreviewUrl(scope, path);
      if (window.xiaoheiDesktop) await window.xiaoheiDesktop.openExternalLink(url);
      else window.open(url, '_blank', 'noopener');
    } catch (error) {
      setOpenSiteError(error instanceof Error ? error.message : String(error));
    } finally {
      setOpenSiteBusy(false);
    }
  }
  const kind = classifyFile(name);
  const cacheKey = `${scope}\0${path}`;
  const [view, setView] = useState<ViewState>(() => {
    const cached = kind === 'text' || kind === 'markdown' || kind === 'html' ? docCache.get(cacheKey) : undefined;
    return cached ? { status: 'text', doc: cached } : { status: 'loading' };
  });
  const [retry, setRetry] = useState(0);
  const [wrap, setWrap] = useState(false);
  const [markdownMode, setMarkdownMode] = useState<'rendered' | 'source'>(jump ? 'source' : 'rendered');
  // HTML 默认先看网页效果；从对话里点行号来的才先看代码（行号只在源码里有）。
  const [htmlMode, setHtmlMode] = useState<'preview' | 'code'>(jump ? 'code' : 'preview');
  const [openSiteBusy, setOpenSiteBusy] = useState(false);
  const [openSiteError, setOpenSiteError] = useState<string | null>(null);

  // 已经开着的 Markdown / HTML 又从对话里点了某一行：行号只在源码里有。
  useEffect(() => {
    if (!jump) return;
    if (kind === 'markdown') setMarkdownMode('source');
    else if (kind === 'html') setHtmlMode('code');
  }, [jump?.nonce]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const fail = (error: unknown) => {
      if (signal.aborted) return;
      setView({ status: 'error', message: error instanceof Error ? error.message : String(error) });
    };

    if (kind === 'text' || kind === 'markdown' || kind === 'html') {
      const cached = docCache.get(cacheKey);
      loadRawBytes(scope, path, { ...(cached ? { etag: cached.etag } : {}), signal })
        .then((result) => {
          if (signal.aborted || result.kind === 'unchanged') return;
          if (looksBinary(result.bytes)) {
            setView({ status: 'binary', size: result.size });
            return;
          }
          const doc = buildDoc(result.bytes, result.size, result.truncated, result.etag);
          docCache.set(cacheKey, doc);
          setView({ status: 'text', doc });
        })
        .catch(fail);
    } else {
      // 图片、PDF、二进制：只取 1 个字节拿大小和 ETag，ETag 变了才换地址，不白白重载 PDF。
      setView((current) =>
        current.status === 'loading' || current.status === 'error' ? { status: 'loading' } : current,
      );
      loadRawBytes(scope, path, { limit: 1, signal })
        .then((result) => {
          if (signal.aborted || result.kind === 'unchanged') return;
          setView((current) => {
            if (kind === 'binary') return { status: 'binary', size: result.size };
            if ((current.status === 'image' || current.status === 'pdf') && current.version === result.etag) return current;
            return { status: kind, size: result.size, version: result.etag };
          });
        })
        .catch(fail);
    }
    return () => controller.abort();
  }, [scope, path, tick, retry]);

  const doc = view.status === 'text' ? view.doc : null;
  const canWrap = doc ? doc.size <= WRAP_LIMIT && doc.maxLineLength <= LONG_LINE_LIMIT : false;

  const showsSource =
    doc !== null &&
    !(kind === 'markdown' && markdownMode === 'rendered') &&
    !(kind === 'html' && htmlMode === 'preview');

  return (
    <section className="pv-viewer">
      <ViewerBar path={path} {...(props.lead ? { lead: props.lead } : {})} {...(onRevealDir ? { onRevealDir } : {})}>
        <span className="pv-meta">{metaText(view)}</span>
        {kind === 'markdown' && doc ? (
          <Segmented<'rendered' | 'source'>
            label="显示方式"
            value={markdownMode}
            onChange={setMarkdownMode}
            options={[
              { value: 'rendered', label: '渲染', title: '按 Markdown 排版显示' },
              { value: 'source', label: '源码', title: '显示 Markdown 原文' },
            ]}
          />
        ) : null}
        {kind === 'html' && doc ? (
          <Segmented<'preview' | 'code'>
            label="显示方式"
            value={htmlMode}
            onChange={setHtmlMode}
            options={[
              { value: 'preview', label: '预览', title: '按网页效果显示' },
              { value: 'code', label: '代码', title: '显示 HTML 源码' },
            ]}
          />
        ) : null}
        {kind === 'html' ? (
          <button
            type="button"
            className="pv-icon"
            disabled={openSiteBusy}
            title={openSiteError ?? '用电脑浏览器打开：在非沙箱环境运行外链脚本、读取本地文件（适合你自己的项目站点）'}
            aria-label="用电脑浏览器打开"
            onClick={() => void openInComputerBrowser()}
          >
            <Icon name="external" />
          </button>
        ) : null}
        {showsSource ? <ThemeMenu value={props.codeTheme} onChange={props.onCodeTheme} /> : null}
        {showsSource ? (
          <button
            type="button"
            className={`pv-icon${wrap && canWrap ? ' is-on' : ''}`}
            disabled={!canWrap}
            title={canWrap ? '长行自动折行' : '文件较大或有超长行，不提供自动换行'}
            aria-label="自动换行"
            aria-pressed={wrap && canWrap}
            onClick={() => setWrap((value) => !value)}
          >
            <Icon name="wrap" />
          </button>
        ) : null}
      </ViewerBar>

      {doc?.truncated ? (
        <p className="pv-note">文件有 {formatBytes(doc.size)}，这里只显示开头的 {formatBytes(TEXT_READ_LIMIT)}。</p>
      ) : null}
      {doc?.clipped ? <p className="pv-note">有超过 {LINE_CLIP.toLocaleString()} 字符的长行，每行只显示开头一段。</p> : null}
      {openSiteError ? <p className="pv-note" role="alert">没能用电脑浏览器打开：{openSiteError}</p> : null}

      <div className="pv-viewer-body">
        {view.status === 'loading' ? <p className="pv-state">读取中…</p> : null}
        {view.status === 'error' ? (
          <div className="pv-state is-error" role="alert">
            <p>{view.message}</p>
            <button type="button" onClick={() => setRetry((value) => value + 1)}>
              重试
            </button>
          </div>
        ) : null}
        {view.status === 'binary' ? (
          <div className="pv-state">
            <p>二进制文件 · {formatBytes(view.size)}</p>
            <p className="pv-state-hint">没法当文本显示。</p>
          </div>
        ) : null}
        {view.status === 'image' ? (
          <div className="pv-image">
            <img src={rawUrl(scope, path, view.version)} alt={name} decoding="async" />
          </div>
        ) : null}
        {view.status === 'pdf' ? (
          // 用 Chromium 自带的 PDF 查看器：搜索、缩放、打印都是原生的。不能加 sandbox 属性，会把查看器禁掉。
          <iframe className="pv-pdf" title={name} src={rawUrl(scope, path, view.version)} />
        ) : null}
        {view.status === 'text' && kind === 'markdown' && markdownMode === 'rendered' ? (
          <MarkdownViewer
            text={view.doc.text}
            scope={scope}
            file={path}
            onOpenPath={onOpenPath}
            initialScroll={initialScroll}
            onScroll={onScroll}
          />
        ) : null}
        {view.status === 'text' && kind === 'html' ? (
          // 切到代码时只藏起来不卸载：切回预览，滑杆、展开这些交互状态还在。
          <iframe
            className={`pv-html${htmlMode === 'preview' ? '' : ' is-hidden'}`}
            title={name}
            sandbox="allow-scripts"
            src={previewUrl(scope, path, view.doc.etag)}
          />
        ) : null}
        {view.status === 'text' && showsSource ? (
          <Suspense fallback={<p className="pv-state">加载查看器…</p>}>
            <CodeViewer
              text={view.doc.text}
              filename={name}
              highlight={view.doc.highlight}
              wrap={wrap && canWrap}
              initialScroll={initialScroll}
              onScroll={onScroll}
              {...(jump ? { jump } : {})}
              {...(props.onJumped ? { onJumped: props.onJumped } : {})}
            />
          </Suspense>
        ) : null}
      </div>
    </section>
  );
}

function buildDoc(bytes: Uint8Array, size: number, truncated: boolean, etag: string): TextDoc {
  const decoded = decodeText(bytes, truncated);
  const stats = textStats(decoded.text);
  // 只有真的有超长行才付一次截断的代价。
  const clip = stats.maxLineLength > LINE_CLIP ? clipLongLines(decoded.text, LINE_CLIP) : { text: decoded.text, clipped: false };
  return {
    text: clip.text,
    encoding: decoded.encoding,
    size,
    truncated,
    lines: stats.lines,
    maxLineLength: clip.clipped ? LINE_CLIP : stats.maxLineLength,
    clipped: clip.clipped,
    etag,
    highlight: size <= HIGHLIGHT_LIMIT && stats.maxLineLength <= LONG_LINE_LIMIT,
  };
}

function metaText(view: ViewState): string {
  switch (view.status) {
    case 'text': {
      const { doc } = view;
      const parts = [`${doc.lines.toLocaleString()} 行`, formatBytes(doc.size), ENCODING_LABEL[doc.encoding]];
      if (!doc.highlight) parts.push('未高亮');
      return parts.join(' · ');
    }
    case 'binary':
    case 'image':
    case 'pdf':
      return formatBytes(view.size);
    default:
      return '';
  }
}
