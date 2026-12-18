// 只读查看器和对比视图共用的 CodeMirror 外观：主题、语法配色、中文文案、行号旁那条「轨」。
// 颜色都读 CSS 变量：--cm-*、--syn-*、--diff-* 由代码配色主题生成（code-themes.ts），设在预览页根上，穿过 Shadow DOM 继承进来。
import { HighlightStyle, foldGutter, syntaxHighlighting } from '@codemirror/language';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, GutterMarker, gutter, highlightActiveLineGutter, lineNumbers } from '@codemirror/view';
import { tags } from '@lezer/highlight';

/**
 * 行号右边那条竖线。和对话里的工序轨是同一个意思：光标所在行在轨上亮一个节点（只在编辑器有焦点时）。
 * 对比视图里不用它：那边由 @codemirror/merge 的改动标记占同一个位置，样式也画成轨（见 diffTheme）。
 */
const railGutter = gutter({
  class: 'cm-rail',
  renderEmptyElements: true,
  lineMarker: () => null,
  initialSpacer: () => railSpacer,
});

class RailSpacer extends GutterMarker {}
const railSpacer = new RailSpacer();

/** 折叠标记：一个细箭头，平时藏着，鼠标移到行号区才出来。 */
function foldMarker(open: boolean): HTMLElement {
  const marker = document.createElement('span');
  marker.className = `cm-fold-marker${open ? ' is-open' : ''}`;
  marker.innerHTML =
    '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  return marker;
}

/** 行号、折叠、轨，按这个顺序从左到右。对比视图不带折叠和轨。 */
export function viewerGutters(): Extension {
  return [lineNumbers(), foldGutter({ markerDOM: foldMarker }), railGutter, highlightActiveLineGutter()];
}

export function sharedBase(): Extension {
  return [
    EditorState.readOnly.of(true),
    EditorState.phrases.of(PHRASES),
    syntaxHighlighting(highlightStyle),
    viewerTheme,
  ];
}

// 语法配色：每个角色一个 CSS 变量，颜色由代码配色主题给（src/desktop/code-themes.ts）。
// 不用粗体（看久了累），也不用斜体（中文没有斜体字形，浏览器硬斜出来很难看）；只有 Markdown 的标题和强调例外。
const v = (role: string) => `var(--syn-${role})`;
export const highlightStyle = HighlightStyle.define([
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: v('comment') },
  {
    tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword, tags.operatorKeyword, tags.definitionKeyword, tags.modifier],
    color: v('keyword'),
  },
  { tag: [tags.operator, tags.derefOperator], color: v('operator') },
  { tag: [tags.punctuation, tags.separator, tags.bracket, tags.angleBracket], color: v('punctuation') },
  { tag: [tags.string, tags.special(tags.string), tags.character, tags.attributeValue, tags.docString], color: v('string') },
  { tag: [tags.regexp, tags.escape], color: v('regexp') },
  { tag: [tags.number, tags.integer, tags.float, tags.unit], color: v('number') },
  { tag: [tags.bool, tags.null, tags.atom, tags.self, tags.color, tags.constant(tags.variableName)], color: v('constant') },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.function(tags.definition(tags.variableName)),
      tags.macroName,
    ],
    color: v('function'),
  },
  {
    tag: [tags.typeName, tags.className, tags.namespace, tags.standard(tags.typeName), tags.definition(tags.typeName)],
    color: v('type'),
  },
  { tag: [tags.propertyName, tags.definition(tags.propertyName), tags.labelName], color: v('property') },
  { tag: tags.variableName, color: v('variable') },
  { tag: tags.definition(tags.variableName), color: v('definition') },
  { tag: tags.tagName, color: v('tag') },
  { tag: tags.attributeName, color: v('attribute') },
  { tag: [tags.meta, tags.annotation, tags.processingInstruction, tags.documentMeta], color: v('meta') },
  { tag: tags.heading, color: v('heading'), fontWeight: '600' },
  { tag: tags.strong, fontWeight: '600' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.link, tags.url], color: v('link'), textDecoration: 'underline', textUnderlineOffset: '2px' },
  { tag: tags.inserted, color: v('inserted') },
  { tag: tags.deleted, color: v('deleted') },
  { tag: tags.invalid, color: v('invalid') },
]);

export const viewerTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--cm-bg)',
    color: 'var(--cm-fg)',
    colorScheme: 'var(--cm-scheme)',
    // 跟着设置里的代码字号走（见 typography.ts 的 --code-scale）。
    fontSize: 'calc(12.5px * var(--code-scale, 1))',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'var(--mono)',
    lineHeight: '1.6',
    overflow: 'auto',
    scrollbarWidth: 'thin',
    scrollbarColor: 'var(--cm-thumb) transparent',
  },
  '.cm-content': { padding: '10px 0 40vh' },
  '.cm-line': { padding: '0 24px 0 14px' },

  // 行号区和纸面同色，不画底色和边框：分隔只靠那条轨。
  '.cm-gutters': { backgroundColor: 'var(--cm-bg)', color: 'var(--cm-gutter)', border: 'none' },
  '.cm-lineNumbers .cm-gutterElement': {
    minWidth: '36px',
    padding: '0 4px 0 18px',
    fontVariantNumeric: 'tabular-nums',
    fontSize: '0.92em',
  },
  '.cm-lineNumbers .cm-activeLineGutter': { backgroundColor: 'transparent' },
  '&.cm-focused .cm-lineNumbers .cm-activeLineGutter': { color: 'var(--cm-gutter-active)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent' },

  '.cm-foldGutter .cm-gutterElement': {
    display: 'flex',
    width: '14px',
    alignItems: 'center',
    justifyContent: 'center',
    color: 'var(--cm-gutter)',
    cursor: 'pointer',
  },
  '.cm-fold-marker': { display: 'flex', opacity: '0', transition: 'opacity 120ms ease' },
  '.cm-fold-marker.is-open svg': { transform: 'rotate(90deg)' },
  '.cm-gutters:hover .cm-fold-marker': { opacity: '1' },
  // 已经折起来的一直露着，不然找不到在哪折的。
  '.cm-fold-marker:not(.is-open)': { opacity: '0.9' },

  // 轨：整列一条 1px 竖线；有焦点时光标所在行亮一个带白色光圈的节点。
  '.cm-rail': {
    width: '13px',
    background: 'linear-gradient(var(--cm-rail), var(--cm-rail)) center / 1px 100% no-repeat',
  },
  '.cm-rail .cm-gutterElement': { width: '13px' },
  '&.cm-focused .cm-rail .cm-activeLineGutter': {
    background:
      'radial-gradient(circle at center, var(--cm-rail-active) 0 2.6px, var(--cm-bg) 2.7px 4.4px, transparent 4.5px) center / 13px 13px no-repeat',
  },

  // 只读：不画光标，「在哪一行」由轨上的节点表示。选择器要和 drawSelection 的那条一样具体才压得住。
  '.cm-cursor, .cm-dropCursor, &.cm-focused > .cm-scroller > .cm-cursorLayer .cm-cursor': { display: 'none' },
  '.cm-selectionBackground': { backgroundColor: 'var(--cm-select-blur)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': { backgroundColor: 'var(--cm-select)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--cm-match)', borderRadius: '2px' },
  // 从对话里点 `文件:行号` 跳到的那一行（CodeViewer 的 jumpLine）。
  '.cm-jumpLine': { backgroundColor: 'var(--cm-find)' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
    backgroundColor: 'transparent',
    outline: '1px solid var(--cm-bracket)',
    borderRadius: '2px',
  },
  '.cm-foldPlaceholder': {
    margin: '0 3px',
    padding: '0 6px',
    border: 'none',
    borderRadius: '4px',
    backgroundColor: 'var(--cm-panel)',
    color: 'var(--cm-panel-text)',
  },

  // 查找面板：一条细栏，和预览页的工具栏同一套样式。
  '.cm-panels': { backgroundColor: 'var(--cm-panel)', color: 'var(--cm-fg)', fontFamily: 'var(--ui)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--cm-rule)' },
  '.cm-panel.cm-search': {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
    padding: '7px 36px 7px 14px',
    fontSize: '12px',
  },
  '.cm-panel.cm-search br': { display: 'none' },
  '.cm-textfield': {
    height: '26px',
    margin: '0',
    padding: '0 9px',
    border: '1px solid var(--cm-rule)',
    borderRadius: '7px',
    backgroundColor: 'var(--cm-bg)',
    color: 'var(--cm-fg)',
    fontFamily: 'var(--mono)',
    fontSize: '12px',
  },
  '.cm-textfield:focus': { outline: 'none', borderColor: 'var(--cm-rail-active)', boxShadow: '0 0 0 2px var(--cm-select)' },
  '.cm-button': {
    height: '26px',
    margin: '0',
    padding: '0 10px',
    border: '1px solid var(--cm-rule)',
    borderRadius: '7px',
    backgroundImage: 'none',
    backgroundColor: 'var(--cm-bg)',
    color: 'var(--cm-fg)',
    fontFamily: 'var(--ui)',
    fontSize: '12px',
    cursor: 'pointer',
  },
  '.cm-button:hover': { backgroundColor: 'var(--cm-select-blur)', color: 'var(--cm-fg)' },
  '.cm-panel.cm-search label': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    margin: '0 2px',
    color: 'var(--cm-panel-text)',
    fontSize: '12px',
  },
  '.cm-panel.cm-search input[type=checkbox]': { margin: '0', accentColor: 'var(--cm-rail-active)' },
  '.cm-panel.cm-search [name=close]': {
    top: '50%',
    right: '12px',
    width: '22px',
    height: '22px',
    padding: '0',
    transform: 'translateY(-50%)',
    borderRadius: '6px',
    color: 'var(--cm-panel-text)',
    fontSize: '16px',
    lineHeight: '22px',
    cursor: 'pointer',
  },
  '.cm-panel.cm-search [name=close]:hover': { backgroundColor: 'var(--cm-select-blur)', color: 'var(--cm-fg)' },
  '.cm-searchMatch': { backgroundColor: 'var(--cm-find)', borderRadius: '2px' },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'var(--cm-find-current)',
    boxShadow: '0 0 0 1px var(--cm-find-current)',
  },

  '.cm-tooltip': {
    border: '1px solid var(--cm-rule)',
    borderRadius: '8px',
    backgroundColor: 'var(--cm-bg)',
    boxShadow: '0 8px 24px rgb(0 0 0 / 16%)',
    color: 'var(--cm-fg)',
  },
});

/**
 * 对比视图专用：改动行的底色、改动的字、轨上的红绿段、折起来的未改动区。
 * 左边（HEAD）只用红，右边（工作区）只用绿；行内整块变化用更深一档的底色标出来。
 */
export const diffTheme = EditorView.theme({
  '&.cm-merge-a .cm-changedLine, .cm-deletedChunk': { backgroundColor: 'var(--diff-del-line)' },
  '&.cm-merge-b .cm-changedLine, .cm-inlineChangedLine': { backgroundColor: 'var(--diff-add-line)' },
  '&.cm-merge-a .cm-changedText, .cm-deletedChunk .cm-deletedText': {
    background: 'var(--diff-del-text)',
    borderRadius: '2px',
  },
  '&.cm-merge-b .cm-changedText': { background: 'var(--diff-add-text)', borderRadius: '2px' },
  '&.cm-merge-b .cm-deletedText': { background: 'var(--diff-del-text)' },
  '.cm-deletedChunk': { paddingLeft: '14px' },
  '.cm-deletedChunk .cm-deletedLine': { opacity: '0.85' },
  // 整块新增、整块删除：只留整行底色（见 DiffEditor 的 wholeChunkLines）。
  '.cm-wholeChange .cm-changedText': { background: 'none' },
  '.cm-deletedChunk:has(+ .cm-afterWholeDelete) .cm-deletedText': { background: 'none' },
  // 并排时编辑器跟着栏一起长高（栏的 flex 在 DiffEditor 里设），行号区拉伸到底。
  '&.cm-merge-a, &.cm-merge-b': { flexGrow: '1' },
  '&.cm-merge-a .cm-scroller, &.cm-merge-b .cm-scroller': { flexGrow: '1' },
  '&.cm-merge-a .cm-gutters, &.cm-merge-b .cm-gutters': { alignSelf: 'stretch', height: 'auto' },
  // 并排时两栏之间一条发丝线；一边没有对应行的空位画细斜纹，表示「这里本来就没有行」。
  '&.cm-merge-b': { borderLeft: '1px solid var(--cm-rule)' },
  '.cm-mergeSpacer': {
    backgroundImage: 'repeating-linear-gradient(-45deg, transparent 0 5px, var(--cm-rule) 5px 6px)',
  },

  // 改动标记画成轨：一列 1px 竖线，改动的行上换成 3px 的色段。
  '.cm-changeGutter': {
    width: '13px',
    paddingLeft: '0',
    background: 'linear-gradient(var(--cm-rail), var(--cm-rail)) center / 1px 100% no-repeat',
  },
  '.cm-changeGutter .cm-gutterElement': { width: '13px' },
  '&.cm-merge-a .cm-changedLineGutter, .cm-deletedLineGutter': {
    background: 'linear-gradient(var(--diff-del-rail), var(--diff-del-rail)) center / 3px 100% no-repeat',
  },
  '&.cm-merge-b .cm-changedLineGutter': {
    background: 'linear-gradient(var(--diff-add-rail), var(--diff-add-rail)) center / 3px 100% no-repeat',
  },
  '.cm-inlineChangedLineGutter': {
    background: 'linear-gradient(var(--diff-add-rail), var(--diff-add-rail)) center / 3px 100% no-repeat',
  },

  // 折起来的未改动区：一条细带，点了展开。去掉默认的 ⦚ 符号和渐变。
  '.cm-collapsedLines': {
    margin: '4px 0',
    padding: '3px 14px',
    borderTop: '1px dashed var(--cm-rule)',
    borderBottom: '1px dashed var(--cm-rule)',
    background: 'var(--cm-panel)',
    color: 'var(--cm-panel-text)',
    fontFamily: 'var(--ui)',
    fontSize: '11.5px',
    cursor: 'pointer',
  },
  '.cm-collapsedLines:before, .cm-collapsedLines:after': { content: 'none' },
  '.cm-collapsedLines:hover': { background: 'var(--cm-select-blur)', color: 'var(--cm-fg)' },
});

// 查找面板、折叠提示、对比视图里能看到的文案。
const PHRASES: Record<string, string> = {
  Find: '查找',
  Replace: '替换',
  next: '下一个',
  previous: '上一个',
  all: '全部',
  'match case': '区分大小写',
  regexp: '正则',
  'by word': '整词',
  close: '关闭',
  'Go to line': '跳到行',
  go: '跳转',
  'Fold line': '折叠',
  'Unfold line': '展开',
  'folded code': '已折叠',
  unfold: '展开',
  '$ unchanged lines': '⋯  $ 行未改动，点击展开',
  '$ more lines': '还有 $ 行',
};
