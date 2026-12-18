import { memo, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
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

declare global {
  interface Window {
    xiaoheiSelection?: SelectionBridge;
  }
}

type DoneMeta = Extract<QuickEvent, { type: 'done' }>;
type Tab = 'translate' | 'explain' | 'ask';
type OneShot = Exclude<Tab, 'ask'>;

type Answer = {
  text: string;
  state: 'streaming' | 'done' | 'error';
  error?: string;
  meta?: DoneMeta;
};

type Turn = { id: number; question: string; answer: Answer };

const TABS: { id: Tab; label: string }[] = [
  { id: 'translate', label: '翻译' },
  { id: 'explain', label: '解释' },
  { id: 'ask', label: '追问' },
];

/** 只有图标工具栏时，停留多久没人理就收起。 */
const TOOLBAR_IDLE_MS = 5000;
/** 鼠标停在「翻译」图标上多久就自动开始翻译。太短会误触，太长又感觉不到快。 */
const HOVER_TRANSLATE_MS = 260;
/** 工具栏上点了复制，给一眼「已复制」再收起。 */
const COPY_HIDE_MS = 700;

// 浏览器里直接打开 selection.html 调样式时没有 preload，用空实现兜底。
const bridge: SelectionBridge = window.xiaoheiSelection ?? {
  onShow: () => () => undefined,
  onHidden: () => () => undefined,
  resize: () => undefined,
  setInteractive: () => undefined,
  hide: () => undefined,
  copy: (text) => void navigator.clipboard?.writeText(text),
  openInMain: () => undefined,
};

const emptyAnswer = (): Answer => ({ text: '', state: 'streaming' });

export function SelectionApp() {
  const [selection, setSelection] = useState<SelectionPayload | null>(previewSelection);
  const [stage, setStage] = useState<'trigger' | 'card'>('trigger');
  const [tab, setTab] = useState<Tab>('translate');
  const [answers, setAnswers] = useState<Partial<Record<OneShot, Answer>>>({});
  const [thread, setThread] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const [copied, setCopied] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const controllers = useRef(new Map<string, AbortController>());
  const turnSeq = useRef(0);
  const wantsInput = useRef(false);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const current = tab === 'ask' ? thread.at(-1)?.answer : answers[tab];
  const busy = tab === 'ask' ? thread.some((turn) => turn.answer.state === 'streaming') : current?.state === 'streaming';

  useEffect(() => {
    const offShow = bridge.onShow((payload) => {
      abortAll();
      clearTimeout(hoverTimer.current);
      wantsInput.current = false;
      setSelection(payload);
      setStage('trigger');
      setAnswers({});
      setThread([]);
      setInput('');
      setCopied(false);
    });
    const offHidden = bridge.onHidden(() => {
      abortAll();
      wantsInput.current = false;
      clearTimeout(idleTimer.current);
    });
    const onFocus = () => {
      if (wantsInput.current) inputRef.current?.focus();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') bridge.hide();
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      offShow();
      offHidden();
      window.removeEventListener('focus', onFocus);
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
  }, [answers, thread, tab]);

  function armIdle() {
    clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => bridge.hide(), TOOLBAR_IDLE_MS);
  }

  function abortAll() {
    for (const controller of controllers.current.values()) controller.abort();
    controllers.current.clear();
  }

  function stream(key: string, request: QuickRequest, update: (fn: (answer: Answer) => Answer) => void) {
    controllers.current.get(key)?.abort();
    const controller = new AbortController();
    controllers.current.set(key, controller);
    const apply = (fn: (answer: Answer) => Answer) => {
      if (!controller.signal.aborted) update(fn);
    };

    void streamQuick(
      request,
      (event) => {
        if (event.type === 'delta') apply((answer) => ({ ...answer, text: answer.text + event.text }));
        else if (event.type === 'done') apply((answer) => ({ ...answer, state: 'done', meta: event }));
        else apply((answer) => ({ ...answer, state: 'error', error: event.error }));
      },
      controller.signal,
    )
      .catch((caught: unknown) => apply((answer) => ({ ...answer, state: 'error', error: errorText(caught) })))
      .finally(() => {
        // 流结束却没收到 done/error（比如连接中断），不要一直转圈。
        apply((answer) => (answer.state === 'streaming' ? { ...answer, state: 'error', error: '连接中断，请重试' } : answer));
        if (controllers.current.get(key) === controller) controllers.current.delete(key);
      });
  }

  function runOneShot(kind: OneShot, force = false) {
    if (!selection) return;
    setTab(kind);
    const existing = answers[kind];
    if (existing && existing.state !== 'error' && !force) return;
    setAnswers((prev) => ({ ...prev, [kind]: emptyAnswer() }));
    stream(kind, { action: kind, text: selection.text, source: selection.source }, (fn) =>
      setAnswers((prev) => ({ ...prev, [kind]: fn(prev[kind] ?? emptyAnswer()) })),
    );
  }

  function ask(question: string) {
    if (!selection) return;
    const id = ++turnSeq.current;
    const history = historyFor(answers, thread);
    setTab('ask');
    setThread((prev) => [...prev, { id, question, answer: emptyAnswer() }]);
    stream(`ask-${id}`, { action: 'ask', text: selection.text, source: selection.source, question, history }, (fn) =>
      setThread((prev) => prev.map((turn) => (turn.id === id ? { ...turn, answer: fn(turn.answer) } : turn))),
    );
  }

  /** 工具栏上点了某个功能：展开成卡片并直接开始。 */
  function open(next: Tab) {
    if (!selection) return;
    clearTimeout(idleTimer.current);
    setStage('card');
    selectTab(next);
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

  function selectTab(next: Tab) {
    if (next === 'ask') {
      setTab('ask');
      requestInput();
    } else {
      runOneShot(next);
    }
  }

  function requestInput() {
    wantsInput.current = true;
    bridge.setInteractive(true);
    // 窗口已经有焦点时 focus 事件不会再来，直接聚焦。
    requestAnimationFrame(() => {
      if (document.hasFocus()) inputRef.current?.focus();
    });
  }

  function submit(event?: FormEvent) {
    event?.preventDefault();
    const question = input.trim();
    if (!question || busy) return;
    setInput('');
    ask(question);
  }

  function onInputKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  }

  function stop() {
    const keys = tab === 'ask' ? [...controllers.current.keys()].filter((key) => key.startsWith('ask-')) : [tab];
    for (const key of keys) {
      controllers.current.get(key)?.abort();
      controllers.current.delete(key);
    }
    const finish = (answer: Answer): Answer => (answer.state === 'streaming' ? { ...answer, state: 'done' } : answer);
    if (tab === 'ask') setThread((prev) => prev.map((turn) => ({ ...turn, answer: finish(turn.answer) })));
    else setAnswers((prev) => (prev[tab] ? { ...prev, [tab]: finish(prev[tab]!) } : prev));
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
                onClick={() => selectTab(item.id)}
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
          {tab === 'ask' ? (
            thread.length === 0 ? (
              <p className="sel-hint">围绕选中的文字随便问，比如「这句话想表达什么」「换个更口语的说法」。</p>
            ) : (
              thread.map((turn) => (
                <article key={turn.id} className="sel-turn">
                  <p className="sel-question">{turn.question}</p>
                  <AnswerView answer={turn.answer} />
                </article>
              ))
            )
          ) : current ? (
            <AnswerView answer={current} onRetry={() => runOneShot(tab, true)} />
          ) : null}
        </div>

        <form className="sel-ask" onSubmit={submit}>
          <textarea
            ref={inputRef}
            rows={1}
            value={input}
            placeholder={tab === 'ask' ? '问点什么…' : '继续问…'}
            aria-label="基于选中文字提问"
            onMouseDown={requestInput}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={onInputKeyDown}
          />
        </form>

        <footer className="sel-foot">
          <span className="sel-meta">{current?.meta ? metaText(current.meta) : ''}</span>
          {busy ? (
            <button type="button" className="sel-text-button" onClick={stop}>停止</button>
          ) : (
            <button type="button" className="sel-text-button" disabled={!current?.text} onClick={copy}>
              {copied ? '已复制' : '复制'}
            </button>
          )}
          <button
            type="button"
            className="sel-handoff"
            onClick={() => bridge.openInMain(handoffDraft(selection, answers, thread))}
          >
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
      <div className="sel-skeleton" aria-label="小黑正在想">
        <i />
        <i />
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

/** 追问时带上已经得到的译文和解释，模型才知道前文。 */
function historyFor(answers: Partial<Record<OneShot, Answer>>, thread: Turn[]): QuickTurn[] {
  const history: QuickTurn[] = [];
  if (answers.translate?.state === 'done') history.push({ question: '翻译这段文字', answer: answers.translate.text });
  if (answers.explain?.state === 'done') history.push({ question: '解释这段文字', answer: answers.explain.text });
  for (const turn of thread) {
    if (turn.answer.state === 'done' && turn.answer.text) history.push({ question: turn.question, answer: turn.answer.text });
  }
  return history;
}

function handoffDraft(selection: SelectionPayload, answers: Partial<Record<OneShot, Answer>>, thread: Turn[]): string {
  const lines = [`下面是我在「${selection.source || '其他应用'}」里选中的一段文字：`, '"""', selection.text, '"""'];
  const history = historyFor(answers, thread);
  if (history.length > 0) {
    lines.push('', '我在划词窗口里已经问过：');
    for (const turn of history) lines.push(`问：${turn.question}`, `答：${turn.answer}`);
  }
  lines.push('', '');
  return lines.join('\n');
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
      }
    : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
