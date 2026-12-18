import { defaultKeymap } from '@codemirror/commands';
import { MergeView, getChunks, unifiedMergeView, type Chunk } from '@codemirror/merge';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  drawSelection,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { RangeSetBuilder } from '@codemirror/state';
import { useEffect, useRef } from 'react';
import type { DiffLayout } from '../../../src/desktop/protocol.ts';
import { languageFor } from './cm-language.ts';
import { diffTheme, sharedBase } from './cm-theme.ts';


export type DiffEditorProps = {
  /** HEAD 里的版本；新文件是空串。 */
  head: string;
  /** 工作区里的版本；删掉的文件是空串。 */
  work: string;
  filename: string;
  highlight: boolean;
  layout: DiffLayout;
  wrap: boolean;
  /** 上一处 / 下一处：nonce 变了才算一次新的请求。 */
  nav: { step: 1 | -1; nonce: number } | null;
  /** 改动一共几处、现在停在第几处（从 0 数，还没跳过是 -1）。 */
  onPosition(index: number, count: number): void;
  initialScroll: number;
  onScroll(top: number): void;
};

/** 没改动的地方折起来，前后各留 3 行；连续不到 6 行的不折。 */
const COLLAPSE = { margin: 3, minSize: 6 } as const;
/** 大文件的差异算法最多跑这么久，超时就退回粗一点的结果，不卡住界面。 */
const DIFF_CONFIG = { scanLimit: 500, timeout: 2000 } as const;

/**
 * 对比视图：并排用 @codemirror/merge 的 MergeView，行内用 unifiedMergeView。
 * 和 CodeViewer 一样挂在 Shadow DOM 里、共用一套主题；这个模块也是懒加载的。
 * 两份文本、布局、换行变了就整个重建：重建只是重算一次差异，比逐个同步编辑器状态简单可靠。
 */
export default function DiffEditor(props: DiffEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  /** 现在停在第几处改动，以及跳转用的函数。重建时换掉。 */
  const position = useRef(-1);
  const goRef = useRef<(step: 1 | -1) => void>(() => undefined);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    const { head, work, filename, highlight, layout, wrap, initialScroll } = latest.current;

    const languageSlots: Compartment[] = [];
    const editorExtensions = (): Extension => {
      const slot = new Compartment();
      languageSlots.push(slot);
      return [
        sharedBase(),
        lineNumbers(),
        highlightActiveLineGutter(),
        drawSelection(),
        highlightSelectionMatches(),
        search({ top: true }),
        // F7 / Shift+F7：跳到下一处 / 上一处改动，和常见编辑器的对比视图一致。
        keymap.of([
          { key: 'F7', run: () => (goRef.current(1), true) },
          { key: 'Shift-F7', run: () => (goRef.current(-1), true) },
          ...searchKeymap,
          ...defaultKeymap,
        ]),
        diffTheme,
        wholeChunkLines,
        wrap ? EditorView.lineWrapping : [],
        slot.of([]),
      ];
    };

    let editors: EditorView[];
    let target: EditorView;
    let scroller: HTMLElement;
    let chunks: () => readonly Chunk[];
    let destroy: () => void;

    if (layout === 'split') {
      const merge = new MergeView({
        a: { doc: head, extensions: editorExtensions() },
        b: { doc: work, extensions: editorExtensions() },
        parent: shadow,
        root: shadow,
        gutter: true,
        highlightChanges: true,
        collapseUnchanged: COLLAPSE,
        diffConfig: DIFF_CONFIG,
      });
      // MergeView 自己不滚：外层这个容器滚，两边一起走。
      Object.assign(merge.dom.style, {
        height: '100%',
        backgroundColor: 'var(--cm-bg)',
        colorScheme: 'var(--cm-scheme)',
        scrollbarWidth: 'thin',
        scrollbarColor: 'var(--cm-thumb) transparent',
      });
      // 内容比窗口短时，两栏照样撑满高度：分隔线和轨一直画到底，不在半截断掉。
      const columns = merge.dom.firstElementChild as HTMLElement | null;
      if (columns) {
        columns.style.minHeight = '100%';
        for (const column of Array.from(columns.children) as HTMLElement[]) {
          Object.assign(column.style, { display: 'flex', flexDirection: 'column' });
        }
      }
      editors = [merge.a, merge.b];
      target = merge.b;
      scroller = merge.dom;
      chunks = () => merge.chunks;
      destroy = () => merge.destroy();
    } else {
      const view = new EditorView({
        parent: shadow,
        root: shadow,
        state: EditorState.create({
          doc: work,
          extensions: [
            editorExtensions(),
            unifiedMergeView({
              original: head,
              mergeControls: false,
              gutter: true,
              highlightChanges: true,
              syntaxHighlightDeletions: highlight,
              collapseUnchanged: COLLAPSE,
              diffConfig: DIFF_CONFIG,
            }),
          ],
        }),
      });
      editors = [view];
      target = view;
      scroller = view.scrollDOM;
      chunks = () => getChunks(view.state)?.chunks ?? [];
      destroy = () => view.destroy();
    }

    position.current = -1;
    latest.current.onPosition(-1, chunks().length);
    goRef.current = (step) => {
      const list = chunks();
      if (list.length === 0) return;
      const next = (position.current + step + list.length) % list.length;
      const chunk = list[next]!;
      const pos = Math.min(chunk.fromB, target.state.doc.length);
      position.current = next;
      target.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
      target.focus();
      latest.current.onPosition(next, list.length);
    };

    // 语言包按需加载，加载完给每个编辑器上色。
    let cancelled = false;
    const description = highlight ? languageFor(filename) : null;
    description
      ?.load()
      .then((support) => {
        if (cancelled) return;
        editors.forEach((editor, index) => editor.dispatch({ effects: languageSlots[index]!.reconfigure(support) }));
      })
      .catch(() => undefined);

    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        latest.current.onScroll(scroller.scrollTop);
      });
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    if (initialScroll > 0) {
      requestAnimationFrame(() => {
        scroller.scrollTop = initialScroll;
      });
    }

    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      scroller.removeEventListener('scroll', onScroll);
      destroy();
      goRef.current = () => undefined;
    };
  }, [props.head, props.work, props.layout, props.wrap, props.filename, props.highlight]);

  useEffect(() => {
    if (props.nav) goRef.current(props.nav.step);
  }, [props.nav?.nonce]);

  return <div className="code-host" ref={hostRef} />;
}

const wholeLine = Decoration.line({ class: 'cm-wholeChange' });
const afterWholeDelete = Decoration.line({ class: 'cm-afterWholeDelete' });

/**
 * 整块新增 / 整块删除的行打个标记：这些行只要整行底色，字级高亮会把整段刷成一块块深色，很重。
 * 改了一部分的行不受影响，照样能看出具体改了哪几个字。
 * 行内对比里整块删除是一个插件画的块，它后面那一行打 cm-afterWholeDelete，CSS 用 :has(+ …) 认出来。
 * 只算视口里的行。
 */
const wholeChunkLines = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildWholeChunkLines(view);
    }
    update(update: ViewUpdate) {
      const chunksChanged = getChunks(update.startState)?.chunks !== getChunks(update.state)?.chunks;
      if (update.docChanged || update.viewportChanged || chunksChanged) this.decorations = buildWholeChunkLines(update.view);
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

function buildWholeChunkLines(view: EditorView): DecorationSet {
  const info = getChunks(view.state);
  if (!info || info.chunks.length === 0) return Decoration.none;
  const { doc } = view.state;
  const { from: top, to: bottom } = view.viewport;
  const builder = new RangeSetBuilder<Decoration>();
  for (const chunk of info.chunks) {
    const onA = info.side === 'a';
    const [from, to, end] = onA ? [chunk.fromA, chunk.toA, chunk.endA] : [chunk.fromB, chunk.toB, chunk.endB];
    const otherEmpty = onA ? chunk.fromB === chunk.toB : chunk.fromA === chunk.toA;
    if (end < top) continue;
    if (from > bottom) break;
    if (from === to) {
      // 这一边没有行：行内对比里这就是整块删除，标记紧跟在删除块后面的那一行。
      if (info.side === 'b' && from < doc.length) builder.add(doc.lineAt(from).from, doc.lineAt(from).from, afterWholeDelete);
      continue;
    }
    if (!otherEmpty) continue;
    for (let pos = from; pos <= Math.min(end, bottom); ) {
      const line = doc.lineAt(pos);
      if (line.to >= top) builder.add(line.from, line.from, wholeLine);
      pos = line.to + 1;
    }
  }
  return builder.finish();
}
