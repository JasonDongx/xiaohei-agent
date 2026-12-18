import { defaultKeymap } from '@codemirror/commands';
import { bracketMatching, foldKeymap } from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, drawSelection, keymap, type DecorationSet } from '@codemirror/view';
import { useEffect, useRef } from 'react';
import { languageFor } from './cm-language.ts';
import { sharedBase, viewerGutters } from './cm-theme.ts';

/** 跳到第几行（从 1 算）。nonce 每次点都换：同一行再点一次也要重新跳。 */
export type LineJump = { line: number; nonce: number };

export type CodeViewerProps = {
  text: string;
  /** 文件名：决定用哪个语言的解析器。 */
  filename: string;
  /** 做语法高亮。大文件和有长行的文件由调用方关掉。 */
  highlight: boolean;
  wrap: boolean;
  /** 重新打开时恢复到上次的滚动位置。有 jump 时以 jump 为准。 */
  initialScroll: number;
  onScroll(top: number): void;
  jump?: LineJump;
  /** 这次跳转做完了。 */
  onJumped?: (nonce: number) => void;
};

/**
 * 跳到的那一行：整行铺一层底色，直到下一次跳转或文件内容变了。
 * 用行装饰而不是选中整行：选中会让「相同文字高亮」把别处一样的行（比如一堆 `}`）也标出来。
 */
const markJumpLine = StateEffect.define<number>();
const jumpLineMark = Decoration.line({ class: 'cm-jumpLine' });
const jumpLine = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(markJumpLine)) return Decoration.set([jumpLineMark.range(effect.value)]);
    }
    return transaction.docChanged ? Decoration.none : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** 光标放到这一行开头（有焦点时轨上的节点亮在这），滚到视口中间。超出的行号落到最后一行。 */
function revealLine(view: EditorView, lineNumber: number): void {
  const { doc } = view.state;
  const line = doc.line(Math.min(Math.max(lineNumber, 1), doc.lines));
  view.dispatch({
    selection: { anchor: line.from },
    effects: [markJumpLine.of(line.from), EditorView.scrollIntoView(line.from, { y: 'center' })],
  });
}

/**
 * 只读代码查看器：CodeMirror 6。只渲染视口里的行，语法解析是增量的，语言包按需加载。
 *
 * 挂在 Shadow DOM 里：Host 的 CSP 是 style-src 'self'，编辑器默认往 <style> 标签里写样式会被拦；
 * 在 ShadowRoot 里 CodeMirror 改用 adoptedStyleSheets，不受 CSP 限制。颜色用 CSS 变量，会穿过 Shadow 边界继承进来。
 * 这个模块很大，只在第一次预览文本时才由 FileViewer 动态加载。
 */
export default function CodeViewer(props: CodeViewerProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const wrapSlot = useRef(new Compartment()).current;
  const languageSlot = useRef(new Compartment()).current;
  // 创建视图时和回调里读最新的属性，不让整个编辑器因为属性变化重建。
  const latest = useRef(props);
  latest.current = props;
  const shownText = useRef('');

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    const { text, wrap, initialScroll } = latest.current;
    const view = new EditorView({
      parent: shadow,
      root: shadow,
      state: EditorState.create({
        doc: text,
        extensions: [
          sharedBase(),
          viewerGutters(),
          drawSelection(),
          bracketMatching(),
          highlightSelectionMatches(),
          search({ top: true }),
          keymap.of([...defaultKeymap, ...searchKeymap, ...foldKeymap]),
          wrapSlot.of(wrap ? EditorView.lineWrapping : []),
          languageSlot.of([]),
          jumpLine,
        ],
      }),
    });
    viewRef.current = view;
    shownText.current = text;

    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        latest.current.onScroll(view.scrollDOM.scrollTop);
      });
    };
    view.scrollDOM.addEventListener('scroll', onScroll, { passive: true });
    // 恢复上次的位置；等第一次测量完再设，不然高度还是估的。要跳行时由下面的 effect 管。
    if (initialScroll > 0 && !latest.current.jump) {
      requestAnimationFrame(() => {
        view.scrollDOM.scrollTop = initialScroll;
      });
    }

    return () => {
      cancelAnimationFrame(frame);
      view.scrollDOM.removeEventListener('scroll', onScroll);
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // 从对话里点了 `文件:行号`：挂载时、以及开着的时候又点了一次，都跳过去。
  useEffect(() => {
    const view = viewRef.current;
    const jump = props.jump;
    if (!view || !jump) return;
    revealLine(view, jump.line);
    latest.current.onJumped?.(jump.nonce);
  }, [props.jump?.nonce]);

  // 文件变了（Agent 改了它）：换掉整份文档，滚动位置留在原处。
  useEffect(() => {
    const view = viewRef.current;
    if (!view || shownText.current === props.text) return;
    const top = view.scrollDOM.scrollTop;
    shownText.current = props.text;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: props.text } });
    requestAnimationFrame(() => {
      view.scrollDOM.scrollTop = top;
    });
  }, [props.text]);

  // 语言包按文件名懒加载：先显示纯文本，加载完再上色。
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    let cancelled = false;
    view.dispatch({ effects: languageSlot.reconfigure([]) });
    const description = props.highlight ? languageFor(props.filename) : null;
    description
      ?.load()
      .then((support) => {
        if (!cancelled && viewRef.current === view) view.dispatch({ effects: languageSlot.reconfigure(support) });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [props.filename, props.highlight]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: wrapSlot.reconfigure(props.wrap ? EditorView.lineWrapping : []) });
  }, [props.wrap]);

  return <div className="code-host" ref={hostRef} />;
}
