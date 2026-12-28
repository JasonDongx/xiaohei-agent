import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkAutolinkBoundary } from '../../../src/desktop/markdown-autolinks.ts';
import type { QuickEvent, QuickRequest, QuickTurn } from '../../../src/desktop/protocol.ts';
import { logoUrl } from './brand.ts';
import { Icon } from './Icon.tsx';
import { streamQuick } from './quick-api.ts';
import { selectionQuote } from './selection-quote.ts';

export type DoneMeta = Extract<QuickEvent, { type: 'done' }>;

export type Answer = {
  text: string;
  state: 'streaming' | 'done' | 'error';
  error?: string;
  meta?: DoneMeta;
};

type Turn = { id: number; action: 'ask' | 'translate' | 'explain'; question: string; answer: Answer };

/** 浮窗打开时做什么：ask 等用户提问（追问），translate 马上翻译选中的文字，explain 马上解释选中的文字。 */
export type AskMode = 'ask' | 'translate' | 'explain';

export type AskTarget = {
  /** 选中的文字：这次对话只看它和它的所在区域。 */
  text: string;
  /** 选中文字所在那块区域的内容，用来理解指代；和选中文字一样或没有时为空。 */
  context: string;
  /** 浮窗左上角，视口坐标。 */
  left: number;
  top: number;
};

type SelectionAskProps = {
  target: AskTarget;
  mode?: AskMode;
  onClose(): void;
  /** 带着这段对话去新的自由对话：那边才有仓库和工具。 */
  onHandoff(draft: string): void;
};

/** 浮窗在视口里的左上角。 */
type Position = { left: number; top: number };

/** 浮窗宽度，和 selection-ask.css 里的 width 一致，用来把窗口夹在视口里。 */
const CARD_WIDTH = 380;
/** 距离窗口边缘的留白。 */
const EDGE = 12;
/** 复制回答后「已复制」停留多久恢复。 */
const COPIED_MS = 1200;
/** 翻译、解释那一轮在对话里的问题文字，也是后续追问时带给模型的历史。和全局划词浮窗保持一致。 */
const TRANSLATE_QUESTION = '翻译这段文字';
const EXPLAIN_QUESTION = '解释这段文字';

export const emptyAnswer = (): Answer => ({ text: '', state: 'streaming' });

/**
 * 应用内划词后的对话浮窗。
 *
 * 走 Host 的 /api/quick：不带工具、不落会话、不读仓库，只把选中的那段（和它所在的那块）
 * 交给模型，所以回答快，也不会污染正在跑的会话。要继续带着仓库干活就点「转到小黑」。
 */
export function SelectionAsk({ target, mode = 'ask', onClose, onHandoff }: SelectionAskProps) {
  // 翻译、解释模式一打开就有第一轮，id 固定为 1；之后的追问从 2 开始。
  const [turns, setTurns] = useState<Turn[]>(() => {
    if (mode === 'translate') return [{ id: 1, action: 'translate', question: TRANSLATE_QUESTION, answer: emptyAnswer() }];
    if (mode === 'explain') return [{ id: 1, action: 'explain', question: EXPLAIN_QUESTION, answer: emptyAnswer() }];
    return [];
  });
  const [input, setInput] = useState('');
  const [copied, setCopied] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  // 用户拖过之后的位置；没拖过就跟着选区走。换一段选区浮窗会重新挂载，位置也重新贴回选区旁。
  const [moved, setMoved] = useState<Position | null>(null);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ pointerId: number; startX: number; startY: number; left: number; top: number } | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const controller = useRef<AbortController | null>(null);
  const turnSeq = useRef(mode === 'ask' ? 0 : 1);

  const last = turns.at(-1);
  const busy = last?.answer.state === 'streaming';
  // 用户自己问过才算「有内容」；只有自动翻译的那一轮，点外面就收起，和浮条一样轻。
  const hasContent = turns.some((turn) => turn.action === 'ask');

  // 浮窗跟着选区出现：贴住它左边，右/下不够就翻到里面来。拖过就留在拖到的地方。
  const place = moved ?? placeCard(target);

  useEffect(() => {
    inputRef.current?.focus();
    // StrictMode 下这里会跑两遍：第一遍的请求在清理时被 abort，第二遍重新发，结果只落一份。
    if (mode === 'translate') streamTurn(1, 'translate', TRANSLATE_QUESTION);
    else if (mode === 'explain') streamTurn(1, 'explain', EXPLAIN_QUESTION);
    return () => controller.current?.abort();
    // 只在打开时跑一次；换一段文字会换 key 重新挂载。
  }, []);

  // 点了浮窗外面：用户还没追问就收起（翻译中也一样），问过就留着，别把对话点没了。
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (cardRef.current?.contains(event.target as Node)) return;
      if (!hasContent) onClose();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [hasContent, onClose]);

  // 拖过的位置要一直留在视口里：窗口变小、回答变长长高时把卡片挪回来。
  const dragged = moved !== null;
  useEffect(() => {
    if (!dragged) return;
    const card = cardRef.current;
    if (!card) return;
    const keepInView = () =>
      setMoved((prev) => {
        if (!prev) return prev;
        const next = clampPosition(prev, card);
        return next.left === prev.left && next.top === prev.top ? prev : next;
      });
    const observer = new ResizeObserver(keepInView);
    observer.observe(card);
    window.addEventListener('resize', keepInView);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', keepInView);
    };
  }, [dragged]);

  // 新内容出现时滚到底。
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (body) body.scrollTop = body.scrollHeight;
  }, [turns]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const ask = (question: string) => {
    const id = ++turnSeq.current;
    setTurns((prev) => [...prev, { id, action: 'ask', question, answer: emptyAnswer() }]);
    streamTurn(id, 'ask', question);
  };

  /** 发一次流式请求。追问的 history 用已经答完的那些轮（含翻译那一轮），失败和正在跑的不带。 */
  function streamTurn(id: number, action: Turn['action'], question: string) {
    const request: QuickRequest =
      action === 'translate'
        ? { action: 'translate', text: target.text, source: '小黑' }
        : action === 'explain'
          ? {
              action: 'explain',
              text: target.text,
              source: '小黑',
              ...(target.context ? { context: target.context } : {}),
            }
          : {
              action: 'ask',
              text: target.text,
              source: '小黑',
              question,
              history: historyFor(turns.filter((turn) => turn.id !== id)),
              ...(target.context ? { context: target.context } : {}),
            };

    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    const apply = (fn: (answer: Answer) => Answer) => {
      if (current.signal.aborted) return;
      setTurns((prev) => prev.map((turn) => (turn.id === id ? { ...turn, answer: fn(turn.answer) } : turn)));
    };

    void streamQuick(
      request,
      (event) => {
        if (event.type === 'delta') apply((answer) => ({ ...answer, text: answer.text + event.text }));
        else if (event.type === 'done') apply((answer) => ({ ...answer, state: 'done', meta: event }));
        else if (event.type === 'error') apply((answer) => ({ ...answer, state: 'error', error: event.error }));
      },
      current.signal,
    )
      .catch((error: unknown) => apply((answer) => ({ ...answer, state: 'error', error: errorText(error) })))
      .finally(() => {
        // 流结束却没收到 done/error（连接断了），不要一直转圈。
        apply((answer) =>
          answer.state === 'streaming' ? { ...answer, state: 'error', error: '连接中断，请重试' } : answer,
        );
        if (controller.current === current) controller.current = null;
      });
  }

  /** 某一条答错了重来：替换那一条，不乱添新轮。 */
  function retry(turn: Turn) {
    setTurns((prev) => prev.map((item) => (item.id === turn.id ? { ...item, answer: emptyAnswer() } : item)));
    streamTurn(turn.id, turn.action, turn.question);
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
    controller.current?.abort();
    controller.current = null;
    setTurns((prev) =>
      prev.map((turn, index) =>
        index === prev.length - 1 && turn.answer.state === 'streaming'
          ? { ...turn, answer: { ...turn.answer, state: 'done' } }
          : turn,
      ),
    );
  }

  /** 按住头部拖动浮窗：只有头部是抓手，正文里的文字还要能选。 */
  function startDrag(event: ReactPointerEvent<HTMLElement>) {
    if (event.button !== 0) return;
    // 头部里的按钮（关闭）照常点，不拦。
    if ((event.target as Element | null)?.closest('button')) return;
    const card = cardRef.current;
    if (!card) return;
    const rect = card.getBoundingClientRect();
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    event.preventDefault();
  }

  function moveDrag(event: ReactPointerEvent<HTMLElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    setMoved(
      clampPosition(
        {
          left: current.left + event.clientX - current.startX,
          top: current.top + event.clientY - current.startY,
        },
        cardRef.current,
      ),
    );
  }

  function endDrag(event: ReactPointerEvent<HTMLElement>) {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function copyAnswer() {
    const text = last?.answer.text;
    if (!text) return;
    void navigator.clipboard
      .writeText(text)
      .then(() => setCopied(true))
      .catch(() => setCopied(false));
  }

  const title = mode === 'translate' ? '翻译' : mode === 'explain' ? '解释' : '追问';
  // 翻译不看所在区域；解释和追问都会用到，有就显示「带上…作参考」。
  const usesContext = mode !== 'translate' || turns.some((turn) => turn.action === 'ask');

  return (
    <div
      ref={cardRef}
      className={`selection-ask${dragging ? ' is-dragging' : ''}`}
      style={{ left: place.left, top: place.top }}
      role="dialog"
      aria-label={title}
    >
      <header
        className="selection-ask-head"
        title="按住拖动"
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={() => {
          drag.current = null;
          setDragging(false);
        }}
      >
        <img src={logoUrl} alt="" draggable={false} />
        <span className="selection-ask-title">{title}</span>
        <span className="selection-ask-scope" title="这次对话不带仓库、不用工具，只看选中的内容">
          不带仓库
        </span>
        <button type="button" className="selection-ask-icon" aria-label="关闭" title="关闭（Esc）" onClick={onClose}>
          <Icon name="close" />
        </button>
      </header>

      <p className="selection-ask-quote" title={target.text}>{target.text}</p>

      {target.context && usesContext ? (
        <section className={`selection-ask-context${contextOpen ? ' is-open' : ''}`}>
          <button type="button" className="selection-ask-context-toggle" onClick={() => setContextOpen((open) => !open)}>
            <Icon name="chevronRight" />
            带上这段所在的内容作参考
          </button>
          {contextOpen ? <pre className="selection-ask-context-body">{target.context}</pre> : null}
        </section>
      ) : null}

      <div ref={bodyRef} className="selection-ask-body">
        {turns.length === 0 ? (
          <p className="selection-ask-hint">围绕选中的文字问点什么，比如「这句想表达什么」「换成更口语的说法」。</p>
        ) : (
          turns.map((turn) => (
            <article key={turn.id} className="selection-ask-turn">
              <p className="selection-ask-question">{turn.question}</p>
              <AnswerView answer={turn.answer} onRetry={() => retry(turn)} />
            </article>
          ))
        )}
      </div>

      <form className="selection-ask-compose" onSubmit={submit}>
        <textarea
          ref={inputRef}
          rows={1}
          value={input}
          placeholder="问点什么…"
          aria-label="基于选中的文字提问"
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={onInputKeyDown}
        />
        <button
          type="button"
          className="selection-ask-send"
          aria-label={busy ? '停止' : '发送'}
          title={busy ? '停止' : '发送（Enter）'}
          onClick={() => (busy ? stop() : submit())}
          disabled={busy ? false : !input.trim()}
        >
          <Icon name={busy ? 'stop' : 'arrowUp'} />
        </button>
      </form>

      <footer className="selection-ask-foot">
        <span className="selection-ask-meta">{last?.answer.meta ? metaText(last.answer.meta) : ''}</span>
        <button type="button" className="selection-ask-link" disabled={!last?.answer.text} onClick={copyAnswer}>
          {copied ? '已复制' : last?.action === 'translate' ? '复制译文' : '复制回答'}
        </button>
        <button type="button" className="selection-ask-link" onClick={() => onHandoff(handoffDraft(target, turns))}>
          转到小黑
        </button>
      </footer>
    </div>
  );
}

/** 回答正文：骨架、错误和 Markdown。「浏览器」页的对话栏也用它。 */
export function AnswerView({ answer, onRetry }: { answer: Answer; onRetry?: () => void }) {
  if (answer.state === 'error') {
    return (
      <p className="selection-ask-error">
        {answer.error}
        <button type="button" className="selection-ask-link" onClick={onRetry}>重试</button>
      </p>
    );
  }
  if (!answer.text) {
    return (
      <div className="selection-ask-skeleton" aria-label="小黑正在想">
        <i />
        <i />
      </div>
    );
  }
  return (
    <div className={`selection-ask-answer${answer.state === 'streaming' ? ' is-streaming' : ''}`}>
      <AnswerMarkdown text={answer.text} />
    </div>
  );
}

// 应用里的链接由 App 的点击拦截统一处理：默认内置浏览器，按住 ⌘ / Ctrl 用系统默认浏览器；
// 浮窗没有内置浏览器，主进程会把新窗口里的 http(s) 地址交给系统浏览器。
const markdownComponents: Components = {
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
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

/** 把浮窗位置夹在视口里，整张卡片都留出边距。 */
function clampPosition(pos: Position, card: HTMLElement | null): Position {
  const width = card ? card.offsetWidth : CARD_WIDTH;
  const height = card ? card.offsetHeight : 0;
  const maxLeft = Math.max(EDGE, window.innerWidth - width - EDGE);
  const maxTop = Math.max(EDGE, window.innerHeight - height - EDGE);
  return {
    left: Math.min(Math.max(pos.left, EDGE), maxLeft),
    top: Math.min(Math.max(pos.top, EDGE), maxTop),
  };
}

/** 把浮窗放在选区旁边，并在视口里夹一下；底部不够高时向上长。 */
function placeCard(target: AskTarget): { left: number; top: number } {
  const left = Math.min(Math.max(target.left, EDGE), Math.max(EDGE, window.innerWidth - CARD_WIDTH - EDGE));
  const maxHeight = Math.min(520, Math.round(window.innerHeight * 0.7));
  const top =
    target.top + maxHeight + EDGE > window.innerHeight
      ? Math.max(EDGE, window.innerHeight - maxHeight - EDGE)
      : target.top;
  return { left, top };
}

function historyFor(turns: Turn[]): QuickTurn[] {
  return turns
    .filter((turn) => turn.answer.state === 'done' && turn.answer.text)
    .map((turn) => ({ question: turn.question, answer: turn.answer.text }));
}

/** 转到小黑：选中文字连同所在内容、已经问过的问答带成引用，缺的问题由用户补。 */
function handoffDraft(target: AskTarget, turns: Turn[]): string {
  return selectionQuote({ text: target.text, context: target.context, history: historyFor(turns) });
}

export function metaText(meta: DoneMeta): string {
  const parts = [];
  if (meta.firstTokenMs !== null) parts.push(`首字 ${(meta.firstTokenMs / 1000).toFixed(1)}s`);
  if (meta.thinking) parts.push('含思考');
  if (meta.stopReason === 'length') parts.push('已截断');
  // 网关回的名字有时带厂商前缀（deepseek/deepseek-flash）或日期后缀（-261017），只留型号。
  const model = meta.model.split('/').pop() ?? meta.model;
  parts.push(model.replace(/^claude-(kr-claude-)?/, '').replace(/-\d{6}$/, ''));
  return parts.join(' · ');
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
