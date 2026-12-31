import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { pageAddressForModel } from '../../../src/desktop/browser-address.ts';
import type { QuickRequest, QuickTurn } from '../../../src/desktop/protocol.ts';
import { logoUrl } from './brand.ts';
import { Icon } from './Icon.tsx';
import { streamQuick } from './quick-api.ts';
import { AnswerView, emptyAnswer, errorText, metaText, type Answer } from './SelectionAsk.tsx';

type Turn = {
  id: number;
  question: string;
  answer: Answer;
  /** 这一问用的页面（已去掉查询串）：换了页面后，之前的问答不再当作追问的历史。 */
  pageKey: string;
  /** 这一问发出去时选中的文字，没有为空串。重试时照原样再发。 */
  selection: string;
  /** 这一问是否附带了页面正文。 */
  withText: boolean;
};

export type WebChatPage = {
  url: string;
  title: string;
  /** 给模型看的页面地址；不传就用 url 去掉查询串。本机 HTML 传文件路径，不带内部令牌地址。 */
  address?: string;
};

type WebChatProps = {
  page: WebChatPage;
  /** 在网页里右键「问小黑」带来的选中文字；空串表示没有。 */
  selection: string;
  onClearSelection(): void;
  /** 读当前页面的可见文字。只有用户打开「附带页面正文」才会调。 */
  readPageText(): Promise<string>;
  /** 对话栏现在正对着用户（栏开着、标签是当前标签、浏览器页在最前）：用来把光标放进输入框。 */
  focused: boolean;
  onClose(): void;
};

/** 复制回答后「已复制」停留多久恢复。 */
const COPIED_MS = 1200;

/**
 * 浏览器页右侧的「问小黑」对话栏。每个标签一个实例，各自记着自己的问答。
 *
 * 走 Host 的 /api/quick（action: page）：不带仓库、不用工具、不落会话。
 * 默认只把页面标题、去掉查询串的地址和选中的文字交给模型；页面正文要用户打开开关才会读、才会发。
 */
export function WebChat({ page, selection, onClearSelection, readPageText, focused, onClose }: WebChatProps) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const [withText, setWithText] = useState(false);
  const [copied, setCopied] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const controller = useRef<AbortController | null>(null);
  const turnSeq = useRef(0);

  const pageKey = page.address ?? pageAddressForModel(page.url);
  const canAsk = pageKey !== '';
  const last = turns.at(-1);
  const busy = last?.answer.state === 'streaming';

  useEffect(() => () => controller.current?.abort(), []);

  useEffect(() => {
    if (focused) inputRef.current?.focus();
  }, [focused]);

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

  function submit(event?: FormEvent) {
    event?.preventDefault();
    const question = input.trim();
    if (!question || busy || !canAsk) return;
    setInput('');
    const turn: Turn = {
      id: ++turnSeq.current,
      question,
      answer: emptyAnswer(),
      pageKey,
      selection,
      withText,
    };
    setTurns((prev) => [...prev, turn]);
    streamTurn(turn, turns);
  }

  /** 发一次流式请求。history 取同一个页面上已经答完的问答，失败和正在跑的不带。 */
  function streamTurn(turn: Turn, earlier: Turn[]) {
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    const apply = (fn: (answer: Answer) => Answer) => {
      if (current.signal.aborted) return;
      setTurns((prev) => prev.map((item) => (item.id === turn.id ? { ...item, answer: fn(item.answer) } : item)));
    };

    void (async () => {
      let context = '';
      if (turn.withText) {
        try {
          context = (await readPageText()).trim();
        } catch (error) {
          apply((answer) => ({ ...answer, state: 'error', error: `读不到页面正文：${errorText(error)}` }));
          return;
        }
        if (current.signal.aborted) return;
      }
      const request: QuickRequest = {
        action: 'page',
        text: turn.selection,
        source: '浏览器',
        question: turn.question,
        history: historyFor(earlier, turn.pageKey),
        page: { url: turn.pageKey, title: page.title },
        ...(context ? { context } : {}),
      };
      await streamQuick(
        request,
        (event) => {
          if (event.type === 'delta') apply((answer) => ({ ...answer, text: answer.text + event.text }));
          else if (event.type === 'done') apply((answer) => ({ ...answer, state: 'done', meta: event }));
          else if (event.type === 'error') apply((answer) => ({ ...answer, state: 'error', error: event.error }));
        },
        current.signal,
      );
    })()
      .catch((error: unknown) => apply((answer) => ({ ...answer, state: 'error', error: errorText(error) })))
      .finally(() => {
        // 流结束却没收到 done/error（连接断了），不要一直转圈。
        apply((answer) =>
          answer.state === 'streaming' ? { ...answer, state: 'error', error: '连接中断，请重试' } : answer,
        );
        if (controller.current === current) controller.current = null;
      });
  }

  /** 某一条答错了重来：替换那一条，条件照它当时发出去的样子。 */
  function retry(turn: Turn) {
    const earlier = turns.slice(0, turns.findIndex((item) => item.id === turn.id));
    setTurns((prev) => prev.map((item) => (item.id === turn.id ? { ...item, answer: emptyAnswer() } : item)));
    streamTurn(turn, earlier);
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

  function onInputKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  }

  function copyAnswer() {
    const text = last?.answer.text;
    if (!text) return;
    void navigator.clipboard
      .writeText(text)
      .then(() => setCopied(true))
      .catch(() => setCopied(false));
  }

  return (
    <div className="web-chat" role="region" aria-label="问小黑">
      <header className="web-chat-head">
        <img src={logoUrl} alt="" draggable={false} />
        <strong>问小黑</strong>
        <span className="web-chat-scope" title="这次对话不带仓库、不用工具，只看这个网页的标题、地址和你给的内容">
          不带仓库
        </span>
        <button type="button" className="icon-button is-small" aria-label="收起对话栏" title="收起" onClick={onClose}>
          <Icon name="close" />
        </button>
      </header>

      <div className="web-chat-context">
        <p className="web-chat-page" title={page.address ?? page.url}>
          <Icon name="globe" />
          <span>{canAsk ? page.title || pageKey : '先打开一个网页'}</span>
        </p>
        {selection ? (
          <p className="web-chat-selection" title={selection}>
            <span>选中：{selection}</span>
            <button type="button" aria-label="不再带上选中的文字" title="不带这段文字" onClick={onClearSelection}>
              <Icon name="close" />
            </button>
          </p>
        ) : null}
        <label className="web-chat-toggle" title="打开后，这页的可见文字（最多 2 万字）会发给模型；默认只发标题和地址">
          <input
            type="checkbox"
            checked={withText}
            disabled={!canAsk}
            onChange={(event) => setWithText(event.target.checked)}
          />
          <span>附带页面正文</span>
        </label>
      </div>

      <div ref={bodyRef} className="selection-ask-body web-chat-body">
        {turns.length === 0 ? (
          <p className="selection-ask-hint">
            {canAsk
              ? '问问这个网页：「这页讲什么」「帮我找出价格」。在网页里选中文字再右键「问小黑」，会带上选中的内容。'
              : '打开一个网页后，就可以围绕它提问。'}
          </p>
        ) : (
          turns.map((turn) => (
            <article key={turn.id} className="selection-ask-turn">
              <p className="selection-ask-question">{turn.question}</p>
              {turn.selection || turn.withText ? (
                <p className="web-chat-sent">
                  已附带：{[turn.selection ? '选中的文字' : '', turn.withText ? '页面正文' : ''].filter(Boolean).join('、')}
                </p>
              ) : null}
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
          disabled={!canAsk}
          placeholder={canAsk ? '问点什么…' : '先打开一个网页'}
          aria-label="就这个网页提问"
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={onInputKeyDown}
        />
        <button
          type="button"
          className="selection-ask-send"
          aria-label={busy ? '停止' : '发送'}
          title={busy ? '停止' : '发送（Enter）'}
          onClick={() => (busy ? stop() : submit())}
          disabled={busy ? false : !canAsk || !input.trim()}
        >
          <Icon name={busy ? 'stop' : 'arrowUp'} />
        </button>
      </form>

      <footer className="selection-ask-foot web-chat-foot">
        <span className="selection-ask-meta">{last?.answer.meta ? metaText(last.answer.meta) : ''}</span>
        <button type="button" className="selection-ask-link" disabled={!last?.answer.text} onClick={copyAnswer}>
          {copied ? '已复制' : '复制回答'}
        </button>
      </footer>
    </div>
  );
}

function historyFor(turns: Turn[], pageKey: string): QuickTurn[] {
  return turns
    .filter((turn) => turn.pageKey === pageKey && turn.answer.state === 'done' && turn.answer.text)
    .map((turn) => ({ question: turn.question, answer: turn.answer.text }));
}
