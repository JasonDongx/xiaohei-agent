import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from './Icon.tsx';
import { SelectionAsk, type AskMode, type AskTarget } from './SelectionAsk.tsx';
import { selectionQuote } from './selection-quote.ts';

type InAppSelectionProps = {
  /** 「转到小黑」：开一个新的自由对话，把这段对话填进输入框。 */
  onHandoff(draft: string): void;
  /** 「引用」：把选中的文字作为引用块追加到输入框，不发送。 */
  onQuote(text: string): void;
};

type Pick = {
  text: string;
  /** 选区所在那一块（整条消息、单个代码块）的内容，作为问答的参考。 */
  context: string;
  /** 浮条左上角，视口坐标。 */
  left: number;
  top: number;
};

/** 浮窗这次要问的东西：一段选中文字加它所在的那块内容。key 用来换一段文字就换一个新对话。 */
type Asking = AskTarget & { key: number; mode: AskMode };

/** 浮条本身的高度，只用来判断放选区上方还是下方。 */
const BAR_HEIGHT = 36;
/** 距离窗口边缘的留白。 */
const EDGE = 8;
/** 浮条宽度估个上限，用来把 left 夹在窗口里。 */
const BAR_WIDTH = 340;
/** 和全局划词保持一致，太长的选中只带前一段。 */
const MAX_TEXT = 8000;
/** 所在区域内容的上限，和 Host 的 QUICK_LIMITS.context 对齐。 */
const MAX_CONTEXT = 6000;
/** 复制后「已复制」停留多久再收起。 */
const COPIED_MS = 1200;
/** 从选区往上找「这块内容」的边界：一条消息、一张工具卡片、一段思考或代码。 */
const BLOCK_SELECTOR = '.assistant-message, .user-message, .step-card, .thought-text, pre';

/**
 * 应用内的划词浮条。
 *
 * 全局划词走的是 macOS Accessibility API，读不到小黑自己窗口里的选区（Chromium 的 AX 树
 * 不给外部读），所以这里改从 renderer 的 getSelection() 拿文字和位置。
 * 左键选中就浮出来，在选中的文字上点右键也浮出来（Electron 窗口里本来没有右键菜单）。
 */
export function InAppSelection({ onHandoff, onQuote }: InAppSelectionProps) {
  const [pick, setPick] = useState<Pick | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [copied, setCopied] = useState(false);
  const barRef = useRef<HTMLDivElement | null>(null);
  const askSeq = useRef(0);

  const readSelection = useCallback(() => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      setPick(null);
      return;
    }
    const text = selection.toString().trim();
    if (!text) {
      setPick(null);
      return;
    }
    // 浮窗里划选自己的回答不算：那段话不是「要拿去问的内容」。
    if (selectionElement(selection)?.closest('.selection-ask')) {
      setPick(null);
      return;
    }
    const rect = selection.getRangeAt(0).getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setPick(null);
      return;
    }
    // 上方顶到窗口边就翻到选区下面，别让浮条跑到标题栏上。
    const above = rect.top - BAR_HEIGHT - 8 >= EDGE;
    setCopied(false);
    setPick({
      text: text.slice(0, MAX_TEXT),
      context: blockText(selection, text),
      left: clamp(rect.left, EDGE, Math.max(EDGE, window.innerWidth - BAR_WIDTH)),
      top: above ? rect.top - BAR_HEIGHT - 8 : rect.bottom + 8,
    });
  }, []);

  useEffect(() => {
    const onMouseUp = (event: MouseEvent) => {
      if (barRef.current?.contains(event.target as Node)) return;
      // 等浏览器把这次选区的结果写进去再读。
      window.setTimeout(readSelection, 0);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      const selecting =
        event.key === 'Shift' ||
        event.key.startsWith('Arrow') ||
        (event.key.toLowerCase() === 'a' && (event.metaKey || event.ctrlKey));
      if (!selecting) return;
      window.setTimeout(readSelection, 0);
    };
    // 选区被点掉、页面滚走、窗口变了大小：浮条跟着走，不留在一个空位置上。
    const onDismiss = (event: MouseEvent) => {
      if (barRef.current?.contains(event.target as Node)) return;
      setPick(null);
    };
    const onScroll = () => setPick(null);
    const onResize = () => setPick(null);
    // 选中之后在文字上点右键：这里没有系统菜单，直接把浮条叫出来。
    const onContextMenu = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (barRef.current?.contains(target)) return;
      if (target?.closest('input, textarea, [contenteditable="true"]')) return;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.toString().trim()) return;
      event.preventDefault();
      readSelection();
    };

    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keyup', onKeyUp);
    document.addEventListener('mousedown', onDismiss);
    document.addEventListener('contextmenu', onContextMenu);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('keyup', onKeyUp);
      document.removeEventListener('mousedown', onDismiss);
      document.removeEventListener('contextmenu', onContextMenu);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [readSelection]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => {
      setCopied(false);
      setPick(null);
    }, COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!pick) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPick(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [pick]);

  function open(mode: AskMode) {
    if (!pick) return;
    // 每次都是一个新对话：换一段文字问，不要把上一段的问答带过来。
    setAsking({ ...pick, key: ++askSeq.current, mode });
    // 选区留着也没意义，顺手清掉，免得浮条再冒出来。
    window.getSelection()?.removeAllRanges();
    setPick(null);
  }

  function quote() {
    if (!pick) return;
    // 带上所在的那块内容，小黑才知道这句在说什么。
    onQuote(selectionQuote({ text: pick.text, context: pick.context }));
    // 引用已经进了输入框，选区和浮条都没用了；输入框随后会拿到焦点。
    window.getSelection()?.removeAllRanges();
    setPick(null);
  }

  function copy() {
    if (!pick) return;
    void navigator.clipboard
      .writeText(pick.text)
      .then(() => setCopied(true))
      .catch(() => setPick(null));
  }

  return (
    <>
      {pick ? (
        <div
          ref={barRef}
          className="in-app-selection"
          style={{ left: pick.left, top: pick.top }}
          // 按下去别把选区清掉：清掉就读不到文字，按钮也点不着了。
          onMouseDown={(event) => event.preventDefault()}
          role="toolbar"
          aria-label="选中文字后的操作"
        >
          <button type="button" onClick={() => open('explain')} title="直接解释这段，带上它所在的内容作参考">
            <Icon name="explain" />
            解释
          </button>
          <button type="button" onClick={() => open('translate')} title="翻译这段，中文译成英文，其余译成中文">
            <Icon name="translate" />
            翻译
          </button>
          <button type="button" onClick={() => open('ask')} title="针对这段追问：写下你的问题再问，不带仓库">
            <Icon name="chatPlus" />
            追问
          </button>
          <button type="button" onClick={quote} title="把这段作为引用加到输入框，接着写你的问题">
            <Icon name="quote" />
            引用
          </button>
          <button type="button" onClick={copy}>
            <Icon name={copied ? 'check' : 'copy'} />
            {copied ? '已复制' : '复制'}
          </button>
        </div>
      ) : null}

      {asking ? (
        <SelectionAsk
          key={asking.key}
          target={asking}
          mode={asking.mode}
          onClose={() => setAsking(null)}
          onHandoff={(draft) => {
            setAsking(null);
            onHandoff(draft);
          }}
        />
      ) : null}
    </>
  );
}

/**
 * 选区所在那一块的内容。选一句话问「这句什么意思」时，只给这一句模型读不出指代；
 * 带上整条消息或整个代码块就够了，所以向上找最近的一个块边界，不扩大到整段对话。
 */
function blockText(selection: Selection, text: string): string {
  const block = selectionElement(selection)?.closest(BLOCK_SELECTOR);
  const content = block?.textContent?.trim() ?? '';
  if (!content || content === text) return '';
  return content.slice(0, MAX_CONTEXT);
}

/** 选区起点所在的元素：可能是元素本身，也可能是文字节点。 */
function selectionElement(selection: Selection): Element | null {
  const node = selection.anchorNode;
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
