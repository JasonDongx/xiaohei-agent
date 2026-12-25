import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkAutolinkBoundary } from '../../../../src/desktop/markdown-autolinks.ts';
import type {
  QuickEvent,
  QuickRequest,
  QuickTurn,
  SelectionBridge,
  SelectionPayload,
} from '../../../../src/desktop/protocol.ts';
import { SelIcon } from './icons.tsx';
import logoUrl from './logo-128.png';
import { streamQuick } from '../quick-api.ts';
import { selectionQuote } from '../selection-quote.ts';

declare global {
  interface Window {
    xiaoheiSelection?: SelectionBridge;
  }
}

type DoneMeta = Extract<QuickEvent, { type: 'done' }>;
type Tab = 'translate' | 'explain';

/** 这次选词等窗口标题的承诺：主进程拿到就 resolve，超时或拿不到给 undefined。 */
type TitleWait = { id: number; promise: Promise<string | undefined>; resolve: (title?: string) => void };

type Answer = {
  text: string;
  state: 'streaming' | 'done' | 'error';
  error?: string;
  /** 模型正在思考（还没出正文），用来区分「没反应」和「在想」。 */
  thinking?: boolean;
  meta?: DoneMeta;
};

const TABS: { id: Tab; label: string }[] = [
  { id: 'translate', label: '翻译' },
  { id: 'explain', label: '解释' },
];

/** 只有图标工具栏时，停留多久没人理就收起。 */
const TOOLBAR_IDLE_MS = 5000;
/** 鼠标停在「翻译」图标上多久就自动开始翻译。太短会误触，太长又感觉不到快。 */
const HOVER_TRANSLATE_MS = 260;
/** 工具栏上点了复制，给一眼「已复制」再收起。 */
const COPY_HIDE_MS = 700;
/** 解释时最多等这么久窗口标题，等不到就不带，不拖慢回答。 */
const TITLE_WAIT_MS = 500;

// 浏览器里直接打开 selection.html 调样式时没有 preload，用空实现兜底。
const bridge: SelectionBridge = window.xiaoheiSelection ?? {
  onShow: () => () => undefined,
  onContext: () => () => undefined,
  onHidden: () => () => undefined,
  resize: () => undefined,
  setInteractive: () => undefined,
  hide: () => undefined,
  copy: (text) => void navigator.clipboard?.writeText(text),
  openInMain: () => undefined,
  log: () => undefined,
};

const emptyAnswer = (): Answer => ({ text: '', state: 'streaming' });

export function SelectionApp() {
  const [selection, setSelection] = useState<SelectionPayload | null>(previewSelection);
  const [stage, setStage] = useState<'trigger' | 'card'>('trigger');
  const [tab, setTab] = useState<Tab>('translate');
  const [answers, setAnswers] = useState<Partial<Record<Tab, Answer>>>({});
  const [copied, setCopied] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const controllers = useRef(new Map<string, AbortController>());
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const titleWait = useRef<TitleWait | null>(null);

  const current = answers[tab];
  const busy = current?.state === 'streaming';

  useEffect(() => {
    const offShow = bridge.onShow((payload) => {
      abortAll(`new selection id=${payload.id} len=${payload.text.length}`);
      clearTimeout(hoverTimer.current);
      setSelection(payload);
      setStage('trigger');
      setAnswers({});
      setCopied(false);
      let resolve!: (title?: string) => void;
      const promise = new Promise<string | undefined>((done) => {
        resolve = done;
      });
      window.setTimeout(() => resolve(undefined), TITLE_WAIT_MS);
      titleWait.current = { id: payload.id, promise, resolve };
    });
    const offContext = bridge.onContext((context) => {
      setSelection((prev) => (prev && prev.id === context.id ? { ...prev, windowTitle: context.windowTitle } : prev));
      if (titleWait.current?.id === context.id) titleWait.current.resolve(context.windowTitle);
    });
    const offHidden = bridge.onHidden(() => {
      abortAll('panel hidden');
      clearTimeout(idleTimer.current);
    });
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') bridge.hide();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      offShow();
      offContext();
      offHidden();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  // 窗口跟着内容走：内容用 max-content 撑开，量出来告诉主进程。
  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const observer = new ResizeObserver(() => reportSize(shell));
    observer.observe(shell);
    return () => observer.disconnect();
  }, []);

  // 每次新选词都回报一次：主进程等这次回报才显示窗口。尺寸没变时 ResizeObserver 不会触发。
  useLayoutEffect(() => {
    if (shellRef.current) reportSize(shellRef.current);
  }, [selection]);

  // 只有工具栏时没人理就自己收起，不挡着原来的应用。
  useEffect(() => {
    if (stage === 'trigger' && selection) armIdle();
    return () => clearTimeout(idleTimer.current);
  }, [stage, selection]);

  // 新内容出现时滚到底。
  useEffect(() => {
    const body = bodyRef.current;
    if (body) body.scrollTop = body.scrollHeight;
  }, [answers, tab]);

  function armIdle() {
    clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => bridge.hide(), TOOLBAR_IDLE_MS);
  }

  function abortAll(reason: string) {
    if (controllers.current.size > 0) {
      bridge.log(`abort ${controllers.current.size} request(s): ${reason}`);
    }
    for (const controller of controllers.current.values()) controller.abort();
    controllers.current.clear();
  }

  function stream(key: string, request: QuickRequest, update: (fn: (answer: Answer) => Answer) => void) {
    const startedAt = Date.now();
    const label = `${request.action} len=${request.text.length}`;
    bridge.log(`stream start ${label}`);
    controllers.current.get(key)?.abort();
    const controller = new AbortController();
    controllers.current.set(key, controller);
    let firstEventLogged = false;
    let settled = false;
    const apply = (fn: (answer: Answer) => Answer) => {
      if (!controller.signal.aborted) update(fn);
    };

    void streamQuick(
      request,
      (event) => {
        if (!firstEventLogged) {
          firstEventLogged = true;
          bridge.log(`stream first event ${label} type=${event.type} ms=${Date.now() - startedAt}`);
        }
        if (event.type === 'thinking') apply((answer) => ({ ...answer, thinking: true }));
        else if (event.type === 'delta') apply((answer) => ({ ...answer, text: answer.text + event.text }));
        else if (event.type === 'done') {
          settled = true;
          bridge.log(
            `stream done ${label} total=${Date.now() - startedAt}ms firstToken=${event.firstTokenMs ?? '-'}ms thinking=${event.thinking} stop=${event.stopReason}`,
          );
          apply((answer) => ({ ...answer, state: 'done', meta: event }));
        } else if (event.type === 'error') {
          settled = true;
          bridge.log(`stream error ${label} ms=${Date.now() - startedAt}: ${event.error}`);
          apply((answer) => ({ ...answer, state: 'error', error: event.error }));
        }
      },
      controller.signal,
    )
      .catch((caught: unknown) => {
        settled = true;
        bridge.log(`stream catch ${label} ms=${Date.now() - startedAt} aborted=${controller.signal.aborted}: ${errorText(caught)}`);
        apply((answer) => ({ ...answer, state: 'error', error: errorText(caught) }));
      })
      .finally(() => {
        // 流结束却没收到 done/error（比如连接中断），不要一直转圈。
        apply((answer) => {
          if (answer.state !== 'streaming') return answer;
          if (!settled) bridge.log(`stream ended without done/error ${label} ms=${Date.now() - startedAt}`);
          return { ...answer, state: 'error', error: '连接中断，请重试' };
        });
        if (controllers.current.get(key) === controller) controllers.current.delete(key);
      });
  }

  function runOneShot(kind: Tab, force = false) {
    if (!selection) {
      bridge.log(`runOneShot ignored: no selection kind=${kind}`);
      return;
    }
    const picked = selection;
    setTab(kind);
    const existing = answers[kind];
    if (existing && existing.state !== 'error' && !force) {
      bridge.log(`runOneShot reuse existing tab=${kind} state=${existing.state} len=${existing.text.length}`);
      return;
    }
    setAnswers((prev) => ({ ...prev, [kind]: emptyAnswer() }));
    void send(kind);

    async function send(action: Tab) {
      const wait = titleWait.current;
      const windowTitle =
        action === 'explain'
          ? picked.windowTitle ?? (wait?.id === picked.id ? await wait.promise : undefined)
          : undefined;
      // 等标题的时候换了新选词，旧请求就别发了。
      if (titleWait.current && titleWait.current.id !== picked.id) {
        bridge.log(`send cancelled: titleWait id mismatch action=${action} picked=${picked.id} now=${titleWait.current.id}`);
        return;
      }
      stream(
        action,
        { action, text: picked.text, source: picked.source, ...(windowTitle ? { windowTitle } : {}) },
        (fn) => setAnswers((prev) => ({ ...prev, [action]: fn(prev[action] ?? emptyAnswer()) })),
      );
    }
  }

  /** 工具栏上点了翻译或解释：展开成卡片并直接开始。 */
  function open(next: Tab) {
    if (!selection) return;
    bridge.log(`click open ${next} selId=${selection.id} len=${selection.text.length} stage=${stage}`);
    clearTimeout(idleTimer.current);
    setStage('card');
    runOneShot(next);
  }

  /** 鼠标停在「翻译」上一会儿就自动开始，不用点；移开就取消。可在划词设置里关掉。 */
  function hoverTranslate() {
    clearTimeout(idleTimer.current);
    if (stage !== 'trigger' || !selection?.hoverTranslate) return;
    hoverTimer.current = setTimeout(() => open('translate'), HOVER_TRANSLATE_MS);
  }

  function leaveTranslate() {
    clearTimeout(hoverTimer.current);
    if (stage === 'trigger') armIdle();
  }

  function copySelection() {
    if (!selection) return;
    clearTimeout(idleTimer.current);
    bridge.copy(selection.text);
    setCopied(true);
    idleTimer.current = setTimeout(() => bridge.hide(), COPY_HIDE_MS);
  }

  /** 追问、转到小黑：进小黑开一个新的自由对话，选中文字连同上下文作为引用放进输入框。 */
  function handoffToMain() {
    if (!selection) return;
    clearTimeout(idleTimer.current);
    bridge.openInMain(handoffQuote(selection, answers));
  }

  function stop() {
    controllers.current.get(tab)?.abort();
    controllers.current.delete(tab);
    setAnswers((prev) => {
      const answer = prev[tab];
      return answer?.state === 'streaming' ? { ...prev, [tab]: { ...answer, state: 'done' } } : prev;
    });
  }

  function copy() {
    if (!current?.text) return;
    bridge.copy(current.text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }

  if (!selection) return <div ref={shellRef} className="sel-shell" />;

  if (stage === 'trigger') {
    return (
      <div ref={shellRef} className="sel-shell">
        <div
          key={selection.id}
          className="sel-toolbar"
          role="toolbar"
          aria-label="小黑划词"
          onPointerDown={(event) => {
            const btn = (event.target as HTMLElement).closest('button');
            bridge.log(`toolbar pointerdown target=${btn ? btn.title || btn.textContent?.trim() : 'non-button'}`);
          }}
          onMouseEnter={() => clearTimeout(idleTimer.current)}
          onMouseLeave={() => {
            if (!copied) armIdle();
          }}
        >
          <span className="sel-brand" aria-hidden="true">
            <img src={logoUrl} alt="" draggable={false} />
          </span>
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="sel-tool"
              title={item.label}
              aria-label={item.label}
              onClick={() => open(item.id)}
              onMouseEnter={item.id === 'translate' ? hoverTranslate : undefined}
              onMouseLeave={item.id === 'translate' ? leaveTranslate : undefined}
            >
              <SelIcon name={item.id} />
            </button>
          ))}
          <button type="button" className="sel-tool" title="追问（转到小黑）" aria-label="追问" onClick={handoffToMain}>
            <SelIcon name="ask" />
          </button>
          <button
            type="button"
            className={`sel-tool${copied ? ' is-done' : ''}`}
            title={copied ? '已复制' : '复制'}
            aria-label={copied ? '已复制' : '复制'}
            onClick={copySelection}
          >
            <SelIcon name={copied ? 'check' : 'copy'} />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div ref={shellRef} className="sel-shell">
      <section key={selection.id} className="sel-card" aria-label="小黑划词">
        <header className="sel-head">
          <span className={`sel-avatar${busy ? ' is-busy' : ''}`} aria-hidden="true">
            <img src={logoUrl} alt="" draggable={false} />
          </span>
          <nav className="sel-tabs" role="tablist" aria-label="选择操作">
            {TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                className={tab === item.id ? 'is-active' : undefined}
                onClick={() => {
                  bridge.log(`click card tab ${item.id} selId=${selection.id}`);
                  runOneShot(item.id);
                }}
              >
                <SelIcon name={item.id} />
                {item.label}
              </button>
            ))}
          </nav>
          <button type="button" className="sel-icon" aria-label="关闭" title="关闭（Esc）" onClick={() => bridge.hide()}>
            <SelIcon name="close" />
          </button>
        </header>

        <p className="sel-quote" title={selection.text}>{selection.text}</p>

        <div ref={bodyRef} className="sel-body" role="tabpanel">
          {current ? <AnswerView answer={current} onRetry={() => runOneShot(tab, true)} /> : null}
        </div>

        <footer className="sel-foot">
          <span className="sel-meta">{current?.meta ? metaText(current.meta) : ''}</span>
          {busy ? (
            <button type="button" className="sel-text-button" onClick={stop}>停止</button>
          ) : (
            <button type="button" className="sel-text-button" disabled={!current?.text} onClick={copy}>
              {copied ? '已复制' : '复制'}
            </button>
          )}
          <button type="button" className="sel-handoff" onClick={handoffToMain}>
            转到小黑
          </button>
        </footer>
      </section>
    </div>
  );
}

function AnswerView({ answer, onRetry }: { answer: Answer; onRetry?: () => void }) {
  if (answer.state === 'error') {
    return (
      <p className="sel-error">
        {answer.error}
        {onRetry ? (
          <button type="button" className="sel-text-button" onClick={onRetry}>重试</button>
        ) : null}
      </p>
    );
  }
  if (!answer.text) {
    return (
      <div className="sel-loading" role="status" aria-label="小黑正在想">
        <span className="sel-status">{answer.thinking ? '模型思考中…' : '正在请求…'}</span>
        <div className="sel-skeleton" aria-hidden="true">
          <i />
          <i />
        </div>
      </div>
    );
  }
  return (
    <div className={`sel-answer${answer.state === 'streaming' ? ' is-streaming' : ''}`}>
      <AnswerMarkdown text={answer.text} />
    </div>
  );
}

// 这个窗口拦掉了所有跳转，链接点不开，所以只画成链接的样子，地址放在悬停提示里。
const markdownComponents: Components = {
  a: ({ href, children }) => (
    <span className="sel-link" title={href}>
      {children}
    </span>
  ),
};

/** 回答正文按 Markdown 渲染。流式时每个 delta 都会重渲染，memo 让已经答完的几轮不用重新解析。 */
const AnswerMarkdown = memo(function AnswerMarkdown({ text }: { text: string }) {
  return (
    <Markdown remarkPlugins={[remarkGfm, remarkAutolinkBoundary]} components={markdownComponents} disallowedElements={['img']}>
      {text}
    </Markdown>
  );
});

function reportSize(shell: HTMLElement) {
  const rect = shell.getBoundingClientRect();
  bridge.resize(Math.ceil(rect.width), Math.ceil(rect.height));
}

/** 追问时带上已经得到的译文和解释，小黑才知道前文。 */
function historyFor(answers: Partial<Record<Tab, Answer>>): QuickTurn[] {
  const history: QuickTurn[] = [];
  if (answers.translate?.state === 'done') history.push({ question: '翻译这段文字', answer: answers.translate.text });
  if (answers.explain?.state === 'done') history.push({ question: '解释这段文字', answer: answers.explain.text });
  return history;
}

/** 进小黑时带成引用：选中文字 + 来源应用、窗口标题 + 已经问过的问答。 */
function handoffQuote(selection: SelectionPayload, answers: Partial<Record<Tab, Answer>>): string {
  return selectionQuote({
    text: selection.text,
    app: selection.source || '其他应用',
    windowTitle: selection.windowTitle,
    history: historyFor(answers),
  });
}

function metaText(meta: DoneMeta): string {
  const parts = [];
  if (meta.firstTokenMs !== null) parts.push(`首字 ${(meta.firstTokenMs / 1000).toFixed(1)}s`);
  if (meta.thinking) parts.push('含思考');
  if (meta.stopReason === 'length') parts.push('已截断');
  // 网关回的名字有时带厂商前缀（deepseek/deepseek-flash）或日期后缀（-261017），只留型号。
  const model = meta.model.split('/').pop() ?? meta.model;
  parts.push(model.replace(/^claude-(kr-claude-)?/, '').replace(/-\d{6}$/, ''));
  return parts.join(' · ');
}

/** 浏览器里调样式：selection.html?text=...&source=... */
function previewSelection(): SelectionPayload | null {
  if (window.xiaoheiSelection) return null;
  const params = new URLSearchParams(window.location.search);
  const text = params.get('text');
  return text
    ? {
        id: 0,
        text,
        source: params.get('source') ?? '浏览器预览',
        hoverTranslate: params.get('hover') !== '0',
        windowTitle: params.get('title') ?? undefined,
      }
    : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
