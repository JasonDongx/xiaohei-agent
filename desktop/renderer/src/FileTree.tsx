import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import type { GitFileStatus } from '../../../src/desktop/protocol.ts';
import { Icon } from './Icon.tsx';

/** 树里的一行。目录展开后，它的子项紧跟在后面，用 depth 缩进。 */
export type TreeRow =
  | {
      key: string;
      kind: 'dir';
      path: string;
      name: string;
      depth: number;
      expanded: boolean;
      loading: boolean;
      /** 目录本身是未跟踪的新目录。 */
      mark?: GitFileStatus;
      /** 里面有未提交的改动。 */
      dirty?: boolean;
      /** 变更树里目录上合计的增删行数。 */
      counts?: RowCounts;
    }
  | { key: string; kind: 'file'; path: string; name: string; depth: number; mark?: GitFileStatus; counts?: RowCounts }
  | { key: string; kind: 'note'; path: string; name: string; depth: number; tone: 'error' | 'muted' };

export type RowCounts = { added: number | null; deleted: number | null };

/** 文件状态在行尾的字母，和 git status --short 一致（冲突用 ! 更醒目）。 */
export const STATUS_LETTER: Record<GitFileStatus, string> = {
  modified: 'M',
  added: 'A',
  untracked: 'U',
  deleted: 'D',
  renamed: 'R',
  conflicted: '!',
};

/** 行高。固定行高才能只渲染看得见的那几行，目录里有几千项也不卡。 */
export const TREE_ROW_HEIGHT = 26;
const OVERSCAN = 8;

type FileTreeProps = {
  rows: TreeRow[];
  /** 当前打开的文件，高亮。 */
  openPath: string | null;
  /** 让某一行滚进视野并放上键盘光标；nonce 变了才算新的一次。 */
  reveal: { path: string; nonce: number } | null;
  onToggle(path: string): void;
  onOpen(path: string): void;
};

export function FileTree({ rows, openPath, reveal, onToggle, onOpen }: FileTreeProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(600);
  /** 键盘光标所在的行（用路径记，目录展开收起后行号会变）。 */
  const [cursor, setCursor] = useState<string | null>(null);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    setHeight(element.clientHeight);
    const observer = new ResizeObserver(() => setHeight(element.clientHeight));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // 要定位的行可能还没出现（目录刚展开、还在读）：rows 变了再试一次，找到就不再管。
  const pendingReveal = useRef<string | null>(null);
  useEffect(() => {
    if (reveal) pendingReveal.current = reveal.path;
  }, [reveal?.nonce]);
  useEffect(() => {
    const target = pendingReveal.current;
    if (target === null) return;
    const index = rows.findIndex((row) => row.kind !== 'note' && row.path === target);
    if (index < 0) return;
    pendingReveal.current = null;
    setCursor(target);
    scrollIntoView(index, true);
  }, [rows, reveal?.nonce]);

  const first = Math.max(0, Math.floor(scrollTop / TREE_ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((scrollTop + height) / TREE_ROW_HEIGHT) + OVERSCAN);
  const visible = rows.slice(first, last);
  const cursorIndex = rows.findIndex((row) => row.kind !== 'note' && row.path === cursor);

  /** 滚到能看见这一行。center：离得远时放到中间（定位用），否则只滚到刚好露出（键盘移动用）。 */
  function scrollIntoView(index: number, center = false) {
    const element = scrollRef.current;
    if (!element) return;
    const top = index * TREE_ROW_HEIGHT;
    const outside = top < element.scrollTop || top + TREE_ROW_HEIGHT > element.scrollTop + element.clientHeight;
    if (!outside) return;
    if (center) element.scrollTop = Math.max(0, top - element.clientHeight / 2);
    else if (top < element.scrollTop) element.scrollTop = top;
    else element.scrollTop = top + TREE_ROW_HEIGHT - element.clientHeight;
  }

  function moveCursor(index: number) {
    const target = rows[index];
    if (!target) return;
    setCursor(target.path);
    scrollIntoView(index);
  }

  function stepTo(direction: 1 | -1) {
    let index = cursorIndex < 0 ? (direction === 1 ? -1 : rows.length) : cursorIndex;
    do index += direction;
    while (rows[index]?.kind === 'note');
    if (index >= 0 && index < rows.length) moveCursor(index);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const row = cursorIndex >= 0 ? rows[cursorIndex] : undefined;
    switch (event.key) {
      case 'ArrowDown':
        stepTo(1);
        break;
      case 'ArrowUp':
        stepTo(-1);
        break;
      case 'ArrowRight':
        if (row?.kind === 'dir' && !row.expanded) onToggle(row.path);
        else stepTo(1);
        break;
      case 'ArrowLeft':
        if (row?.kind === 'dir' && row.expanded) onToggle(row.path);
        else if (row) {
          // 回到上一层的目录。
          for (let index = cursorIndex - 1; index >= 0; index--) {
            const parent = rows[index];
            if (parent && parent.kind === 'dir' && parent.depth < row.depth) {
              moveCursor(index);
              break;
            }
          }
        }
        break;
      case 'Enter':
      case ' ':
        if (row?.kind === 'dir') onToggle(row.path);
        else if (row?.kind === 'file') onOpen(row.path);
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  return (
    <div
      className="pv-tree"
      ref={scrollRef}
      role="tree"
      aria-label="仓库文件"
      tabIndex={0}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      onKeyDown={onKeyDown}
    >
      <div className="pv-tree-space" style={{ height: rows.length * TREE_ROW_HEIGHT }}>
        <div className="pv-tree-rows" style={{ transform: `translateY(${first * TREE_ROW_HEIGHT}px)` }}>
          {visible.map((row) => {
            // 缩进和缩进轨都按 depth 算，见 preview.css 的 .pv-tree-row。
            const depth = { '--depth': row.depth } as CSSProperties;
            if (row.kind === 'note') {
              return (
                <div key={row.key} className={`pv-tree-row is-note is-${row.tone}`} style={depth}>
                  <span className="pv-tree-name">{row.name}</span>
                </div>
              );
            }
            const isOpen = row.kind === 'file' && row.path === openPath;
            const classes = [
              'pv-tree-row',
              row.kind === 'dir' ? 'is-dir' : 'is-file',
              isOpen ? 'is-open' : '',
              row.path === cursor ? 'is-cursor' : '',
              row.mark ? `is-${row.mark}` : '',
            ];
            return (
              <div
                key={row.key}
                role="treeitem"
                aria-level={row.depth + 1}
                aria-expanded={row.kind === 'dir' ? row.expanded : undefined}
                aria-selected={isOpen}
                className={classes.filter(Boolean).join(' ')}
                style={depth}
                title={row.path}
                onClick={() => {
                  setCursor(row.path);
                  scrollRef.current?.focus({ preventScroll: true });
                  if (row.kind === 'dir') onToggle(row.path);
                  else onOpen(row.path);
                }}
              >
                {row.kind === 'dir' ? (
                  <Icon name="chevronRight" className={`pv-tree-caret${row.expanded ? ' is-open' : ''}`} />
                ) : (
                  <span className="pv-tree-caret" aria-hidden="true" />
                )}
                <span className="pv-tree-name">{row.name}</span>
                {row.kind === 'dir' && row.loading ? <Icon name="loader" className="pv-tree-spin" /> : null}
                {row.counts ? <Counts counts={row.counts} /> : null}
                {row.mark ? (
                  <span className="pv-tree-mark" title={`未提交的改动：${row.mark}`}>
                    {STATUS_LETTER[row.mark]}
                  </span>
                ) : row.kind === 'dir' && row.dirty ? (
                  <span className="pv-tree-dot" title="里面有未提交的改动" />
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function Counts({ counts }: { counts: RowCounts }) {
  if (!counts.added && !counts.deleted) return null;
  return (
    <span className="pv-counts">
      {counts.added ? <span className="pv-add">+{counts.added.toLocaleString()}</span> : null}
      {counts.deleted ? <span className="pv-del">−{counts.deleted.toLocaleString()}</span> : null}
    </span>
  );
}
