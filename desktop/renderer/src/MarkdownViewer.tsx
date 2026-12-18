import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { splitFrontMatter, type FrontMatterEntry } from '../../../src/desktop/front-matter.ts';
import { remarkAutolinkBoundary } from '../../../src/desktop/markdown-autolinks.ts';
import { referenceDefinitions, splitMarkdown } from '../../../src/desktop/markdown-chunks.ts';
import { resolveRelative } from '../../../src/desktop/preview-paths.ts';
import { rawUrl } from './files-api.ts';

type MarkdownViewerProps = {
  text: string;
  /** 仓库 id，或者 LOCAL_SCOPE（仓库外的文件），见 files-api.ts。 */
  scope: string;
  /** 这份文档在 scope 里的路径：相对链接和图片按它所在的目录解析。 */
  file: string;
  /** 点了指向同一个 scope 里别的文件的链接。 */
  onOpenPath(path: string): void;
  initialScroll: number;
  onScroll(top: number): void;
};

/**
 * Markdown 渲染。大文档按顶层空行切成几十 KB 一段，隔一帧渲染一段（每段是 memo 的，
 * 文件刷新时没变的段不会重算），再配合 content-visibility 让屏幕外的段不参与布局。
 * 不渲染原始 HTML；网络图片不加载（只显示替代文字），相对路径的图片从 Host 读。
 * 开头的 YAML front matter 不交给 Markdown：拆出来在正文上方显示成一张元信息卡片。
 */
export function MarkdownViewer({ text, scope, file, onOpenPath, initialScroll, onScroll }: MarkdownViewerProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { entries: meta, body } = useMemo(() => splitFrontMatter(text), [text]);
  const chunks = useMemo(() => {
    const parts = splitMarkdown(body);
    if (parts.length < 2) return parts;
    // 引用式链接的定义常在文末：附进每一段，别的段里的 [文字][x] 才认得到。定义本身不会渲染出东西。
    const definitions = referenceDefinitions(body);
    return definitions ? parts.map((part) => `${part}\n\n${definitions}\n`) : parts;
  }, [body]);
  // 要恢复滚动位置时一次渲染完，不然目标位置还没长出来。
  const [count, setCount] = useState(initialScroll > 0 ? Number.POSITIVE_INFINITY : 1);

  // 只在挂载时恢复一次：之后用户自己滚到哪就是哪。
  useLayoutEffect(() => {
    if (initialScroll > 0 && scrollRef.current) scrollRef.current.scrollTop = initialScroll;
  }, []);

  useEffect(() => {
    if (count >= chunks.length) return;
    const frame = requestAnimationFrame(() => setCount((current) => current + 1));
    return () => cancelAnimationFrame(frame);
  }, [count, chunks.length]);

  const components = useMemo<Components>(
    () => ({
      a: ({ href, children }) => {
        if (!href || href.startsWith('#')) return <span className="pv-doc-anchor">{children}</span>;
        if (/^(https?:|mailto:)/i.test(href)) {
          return (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          );
        }
        const target = resolveRelative(file, href);
        if (!target) return <span className="pv-doc-anchor">{children}</span>;
        return (
          <a
            href={href}
            title={target}
            onClick={(event) => {
              event.preventDefault();
              onOpenPath(target);
            }}
          >
            {children}
          </a>
        );
      },
      img: ({ src, alt }) => {
        const target = typeof src === 'string' && !/^[a-z][a-z0-9+.-]*:/i.test(src) ? resolveRelative(file, src) : null;
        if (!target) return <span className="pv-doc-blocked">[图片未加载{alt ? `：${alt}` : ''}]</span>;
        return <img src={rawUrl(scope, target)} alt={alt ?? ''} loading="lazy" decoding="async" />;
      },
    }),
    [scope, file, onOpenPath],
  );

  return (
    <div className="pv-doc-scroll" ref={scrollRef} onScroll={(event) => onScroll(event.currentTarget.scrollTop)}>
      <article className="pv-doc">
        {meta.length > 0 ? <FrontMatterCard entries={meta} /> : null}
        {chunks.slice(0, count).map((chunk, index) => (
          <Chunk key={index} text={chunk} components={components} />
        ))}
      </article>
    </div>
  );
}

const FrontMatterCard = memo(function FrontMatterCard({ entries }: { entries: FrontMatterEntry[] }): ReactNode {
  return (
    <section className="pv-doc-meta" aria-label="文档属性">
      <dl>
        {entries.map((entry, index) => (
          <div key={`${index}:${entry.key}`} className={entry.raw ? 'is-raw' : undefined}>
            <dt>{entry.key}</dt>
            <dd>{entry.raw ? <pre>{entry.value}</pre> : entry.value || '—'}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
});

const Chunk = memo(function Chunk({ text, components }: { text: string; components: Components }): ReactNode {
  return (
    <div className="pv-doc-chunk">
      <Markdown remarkPlugins={[remarkGfm, remarkAutolinkBoundary]} components={components}>
        {text}
      </Markdown>
    </div>
  );
});
