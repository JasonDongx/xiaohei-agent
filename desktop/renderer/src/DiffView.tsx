import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { HIGHLIGHT_LIMIT, LONG_LINE_LIMIT } from '../../../src/desktop/file-kinds.ts';
import { textStats } from '../../../src/desktop/file-text.ts';
import { basenameOf } from '../../../src/desktop/preview-paths.ts';
import type { DiffLayout, GitFileStatus, GitFileView } from '../../../src/desktop/protocol.ts';
import { comparable, loadDiffPair, type DiffPair } from './diff-data.ts';
import { Icon } from './Icon.tsx';
import { ThemeMenu } from './ThemeMenu.tsx';
import { Segmented, ViewerBar } from './ViewerBar.tsx';

// 和 CodeViewer 共用 CodeMirror 的那几个包，第一次打开对比时才加载。
const DiffEditor = lazy(() => import('./DiffEditor.tsx'));

export const STATUS_LABEL: Record<GitFileStatus, string> = {
  modified: '已修改',
  added: '新文件',
  untracked: '新文件',
  deleted: '已删除',
  renamed: '已重命名',
  conflicted: '有冲突',
};

type Loaded =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'unavailable'; reason: string }
  | { status: 'ready'; head: string; work: string; highlight: boolean };

type DiffViewProps = {
  workspaceId: string;
  path: string;
  /** 右栏同一份 git 状态里的这一项；列表外的文件（超过上限、刚提交）为 undefined，按「已修改」去对比。 */
  file: GitFileView | undefined;
  /** HEAD 提交的短 hash，显示在左边那栏的标题上。 */
  headRev: string | null;
  tick: number;
  layout: DiffLayout;
  onLayout(layout: DiffLayout): void;
  initialScroll: number;
  onScroll(top: number): void;
  onOpenFile(path: string): void;
  onRevealDir(dir: string): void;
  codeTheme: string;
  onCodeTheme(id: string): void;
};

export function DiffView(props: DiffViewProps) {
  const { workspaceId, path, file, tick } = props;
  const status = file?.status ?? 'modified';
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  const [retry, setRetry] = useState(0);
  const [wrap, setWrap] = useState(false);
  const [nav, setNav] = useState<{ step: 1 | -1; nonce: number } | null>(null);
  const [position, setPosition] = useState({ index: -1, count: 0 });
  const previous = useRef<DiffPair | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    loadDiffPair(workspaceId, path, status, previous.current, controller.signal)
      .then((pair) => {
        if (controller.signal.aborted) return;
        const unchanged = previous.current && previous.current.head === pair.head && previous.current.work === pair.work;
        previous.current = pair;
        if (unchanged) return;
        const texts = comparable(pair);
        if (!texts.ok) {
          setLoaded({ status: 'unavailable', reason: texts.reason });
          return;
        }
        if (texts.head === texts.work) {
          setLoaded({ status: 'unavailable', reason: '内容和 HEAD 一样：没有改动，或者只改了文件权限、换行符。' });
          return;
        }
        const longest = Math.max(textStats(texts.head).maxLineLength, textStats(texts.work).maxLineLength);
        const size = Math.max(texts.head.length, texts.work.length);
        setLoaded({ status: 'ready', head: texts.head, work: texts.work, highlight: size <= HIGHLIGHT_LIMIT && longest <= LONG_LINE_LIMIT });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLoaded({ status: 'error', message: error instanceof Error ? error.message : String(error) });
      });
    return () => controller.abort();
  }, [workspaceId, path, status, tick, retry]);

  const step = (direction: 1 | -1) => setNav({ step: direction, nonce: performance.now() });
  const counts = file && (file.added !== null || file.deleted !== null) ? file : null;

  return (
    <section className="pv-viewer">
      <ViewerBar path={path} onRevealDir={props.onRevealDir}>
        <span className={`pv-status is-${status}`}>{STATUS_LABEL[status]}</span>
        {counts ? (
          <span className="pv-counts">
            {counts.added ? <span className="pv-add">+{counts.added.toLocaleString()}</span> : null}
            {counts.deleted ? <span className="pv-del">−{counts.deleted.toLocaleString()}</span> : null}
          </span>
        ) : null}
        {loaded.status === 'ready' ? (
          <>
            <span className="pv-tool-sep" aria-hidden="true" />
            <div className="pv-nav" role="group" aria-label="改动导航">
              <button
                type="button"
                className="pv-icon"
                title="上一处改动（Shift+F7）"
                aria-label="上一处改动"
                disabled={position.count === 0}
                onClick={() => step(-1)}
              >
                <Icon name="chevronUp" />
              </button>
              <span className="pv-nav-count" aria-live="polite">
                {position.count === 0 ? '无' : position.index < 0 ? `${position.count} 处` : `${position.index + 1} / ${position.count}`}
              </span>
              <button
                type="button"
                className="pv-icon"
                title="下一处改动（F7）"
                aria-label="下一处改动"
                disabled={position.count === 0}
                onClick={() => step(1)}
              >
                <Icon name="chevron" />
              </button>
            </div>
            <Segmented<DiffLayout>
              label="对比方式"
              value={props.layout}
              onChange={props.onLayout}
              options={[
                { value: 'split', label: <Icon name="columns" />, title: '并排对比' },
                { value: 'unified', label: <Icon name="rows" />, title: '行内对比' },
              ]}
            />
            <ThemeMenu value={props.codeTheme} onChange={props.onCodeTheme} />
            <button
              type="button"
              className={`pv-icon${wrap ? ' is-on' : ''}`}
              title="长行自动折行"
              aria-label="自动换行"
              aria-pressed={wrap}
              onClick={() => setWrap((value) => !value)}
            >
              <Icon name="wrap" />
            </button>
          </>
        ) : null}
        {status !== 'deleted' ? (
          <button type="button" className="pv-icon" title="打开这个文件" aria-label="打开这个文件" onClick={() => props.onOpenFile(path)}>
            <Icon name="fileText" />
          </button>
        ) : null}
      </ViewerBar>

      {loaded.status === 'ready' && props.layout === 'split' ? (
        <div className="pv-diff-heads" aria-hidden="true">
          <span>
            <b>HEAD</b>
            {props.headRev ? <code>{props.headRev}</code> : null}
            {status === 'added' || status === 'untracked' ? <em>没有这个文件</em> : null}
          </span>
          <span>
            <b>工作区</b>
            {status === 'deleted' ? <em>已删除</em> : null}
          </span>
        </div>
      ) : null}

      <div className="pv-viewer-body">
        {loaded.status === 'loading' ? <p className="pv-state">读取中…</p> : null}
        {loaded.status === 'error' ? (
          <div className="pv-state is-error" role="alert">
            <p>{loaded.message}</p>
            <button type="button" onClick={() => setRetry((value) => value + 1)}>
              重试
            </button>
          </div>
        ) : null}
        {loaded.status === 'unavailable' ? (
          <div className="pv-state">
            <p>{loaded.reason}</p>
            {status !== 'deleted' ? (
              <button type="button" onClick={() => props.onOpenFile(path)}>
                打开文件
              </button>
            ) : null}
          </div>
        ) : null}
        {loaded.status === 'ready' ? (
          <Suspense fallback={<p className="pv-state">加载对比视图…</p>}>
            <DiffEditor
              head={loaded.head}
              work={loaded.work}
              filename={basenameOf(path)}
              highlight={loaded.highlight}
              layout={props.layout}
              wrap={wrap}
              nav={nav}
              onPosition={(index, count) => setPosition({ index, count })}
              initialScroll={props.initialScroll}
              onScroll={props.onScroll}
            />
          </Suspense>
        ) : null}
      </div>
    </section>
  );
}
