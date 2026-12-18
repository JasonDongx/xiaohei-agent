import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { codeTheme, codeThemeVars } from '../../../src/desktop/code-themes.ts';
import { HIGHLIGHT_LIMIT, WRAP_LIMIT } from '../../../src/desktop/file-kinds.ts';
import type { ContextBreakdownView, ContextPartKey, ContextSourceView } from '../../../src/desktop/protocol.ts';
import { loadContextSource } from './api.ts';
import { contextParts } from './ContextPanel.tsx';
import { compactNumber } from './format.ts';
import { Icon } from './Icon.tsx';

// 和代码预览一样：CodeMirror 很大，第一次点开分项时才加载。
const CodeViewer = lazy(() => import('./CodeViewer.tsx'));

type ViewState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; source: ContextSourceView };

/**
 * 右栏「上下文」点开一个分项后的详情：顶上切分项，下面用代码预览器看原文。
 * 原文从 Host 现读会话记录（/api/context/source），和右栏的数字用同一个切法。
 * 取过的分项留在内存里：来回切不重复读；关掉抽屉重新打开就是最新的。
 */
export function ContextViewer({
  sessionId,
  part,
  tokens,
  contextWindow,
  breakdown,
  codeTheme: themeId,
  onSelect,
  onClose,
}: {
  sessionId: string;
  /** 当前看的分项。 */
  part: ContextPartKey;
  /** 最后一次回复的实际上下文用量，和右栏一致。 */
  tokens: number;
  contextWindow: number;
  breakdown: ContextBreakdownView;
  /** 应用设置里的代码配色，和预览页同一套。 */
  codeTheme: string;
  onSelect(part: ContextPartKey): void;
  onClose(): void;
}) {
  const [view, setView] = useState<ViewState>({ status: 'loading' });
  const [retry, setRetry] = useState(0);
  const [wrap, setWrap] = useState(false);
  const cache = useRef(new Map<ContextPartKey, ContextSourceView>());
  const scrolls = useRef(new Map<ContextPartKey, number>());

  useEffect(() => {
    const cached = cache.current.get(part);
    if (cached) {
      setView({ status: 'ok', source: cached });
      return;
    }
    let current = true;
    setView({ status: 'loading' });
    loadContextSource(sessionId, part).then(
      (source) => {
        if (!current) return;
        cache.current.set(part, source);
        setView({ status: 'ok', source });
      },
      (caught: unknown) => {
        if (current) setView({ status: 'error', message: caught instanceof Error ? caught.message : String(caught) });
      },
    );
    return () => {
      current = false;
    };
  }, [sessionId, part, retry]);

  const parts = contextParts(tokens, breakdown);
  const source = view.status === 'ok' ? view.source : null;
  const canWrap = source !== null && source.text.length <= WRAP_LIMIT;
  const themeVars = useMemo(() => codeThemeVars(codeTheme(themeId)), [themeId]);

  // Esc 关掉：和浮层一个手感。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <section className="ctx-viewer" role="dialog" aria-label="上下文详情" style={themeVars}>
      <header className="cv-head">
        <Icon name="fileText" />
        <strong>上下文详情</strong>
        <span className="cv-sum">共 {compactNumber(tokens)} token</span>
        <button type="button" className="cv-icon" title="关闭" aria-label="关闭上下文详情" onClick={onClose}>
          <Icon name="close" />
        </button>
      </header>

      <div className="cv-tabs" role="tablist" aria-label="上下文分项">
        {parts.map((item) => (
          <button
            key={item.part}
            type="button"
            role="tab"
            aria-selected={item.part === part}
            className={`cv-tab${item.part === part ? ' is-on' : ''}`}
            title={item.hint}
            onClick={() => onSelect(item.part)}
          >
            <i className={`is-${item.tone}`} />
            {item.label}
            <b>{compactNumber(item.tokens)}</b>
          </button>
        ))}
      </div>

      <div className="cv-meta">
        <p className="cv-note">{source?.note ?? '正在读取…'}</p>
        {source ? (
          <>
            <code className="cv-file">{source.filename}</code>
            <button
              type="button"
              className={`cv-icon${wrap && canWrap ? ' is-on' : ''}`}
              disabled={!canWrap}
              title={canWrap ? '长行自动折行' : '内容太大，不提供自动换行'}
              aria-label="自动换行"
              aria-pressed={wrap && canWrap}
              onClick={() => setWrap((value) => !value)}
            >
              <Icon name="wrap" />
            </button>
          </>
        ) : null}
      </div>

      <div className="cv-body">
        {view.status === 'loading' ? <p className="cv-state">读取中…</p> : null}
        {view.status === 'error' ? (
          <div className="cv-state is-error" role="alert">
            <p>{view.message}</p>
            <button type="button" onClick={() => setRetry((value) => value + 1)}>
              重试
            </button>
          </div>
        ) : null}
        {view.status === 'ok' && view.source.text.length === 0 ? (
          <p className="cv-state">这一项是空的：这个会话的提示词里没有这一段。</p>
        ) : null}
        {view.status === 'ok' && view.source.text.length > 0 ? (
          <>
            {view.source.truncated ? <p className="cv-truncated">内容太多，只显示开头的 4 MB。</p> : null}
            <Suspense fallback={<p className="cv-state">加载查看器…</p>}>
              <CodeViewer
                key={view.source.part}
                text={view.source.text}
                filename={view.source.filename}
                highlight={view.source.text.length <= HIGHLIGHT_LIMIT}
                wrap={wrap && canWrap}
                initialScroll={scrolls.current.get(part) ?? 0}
                onScroll={(top) => scrolls.current.set(part, top)}
              />
            </Suspense>
          </>
        ) : null}
      </div>
    </section>
  );
}
