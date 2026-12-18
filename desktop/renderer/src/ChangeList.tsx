import { useMemo } from 'react';
import { changeTreeRows } from '../../../src/desktop/change-tree.ts';
import { basenameOf, dirnameOf } from '../../../src/desktop/preview-paths.ts';
import type { ChangesView, GitStatusView } from '../../../src/desktop/protocol.ts';
import { STATUS_LABEL } from './DiffView.tsx';
import { FileTree, STATUS_LETTER, type TreeRow } from './FileTree.tsx';
import { Icon } from './Icon.tsx';
import { Segmented } from './ViewerBar.tsx';

type ChangeListProps = {
  /** 还没读回来时为 null。 */
  git: GitStatusView | null;
  view: ChangesView;
  onView(view: ChangesView): void;
  /** 树形时收起的目录。 */
  collapsed: readonly string[];
  onToggleDir(path: string): void;
  /** 正在看对比的那个文件，高亮。 */
  activePath: string | null;
  onOpenDiff(path: string): void;
  /** 未跟踪的整个新目录（git 合成一条 dir/）：去「文件」里展开它。 */
  onOpenDir(path: string): void;
};

/**
 * 左栏「变更」：未提交的改动，和右栏的 +N −M 是同一份数据。
 * 树形按目录分层（单一子目录并成一行，目录上合计增删）；平铺按改动量排，多的在前。
 */
export function ChangeList(props: ChangeListProps) {
  const { git, view } = props;
  const collapsed = useMemo(() => new Set(props.collapsed), [props.collapsed]);
  const files = git?.ok ? git.files : null;
  const entryDirs = useMemo(() => new Set((files ?? []).filter((file) => file.path.endsWith('/')).map((file) => file.path.slice(0, -1))), [files]);
  const rows = useMemo<TreeRow[]>(
    () =>
      files
        ? changeTreeRows(files, collapsed).map((row) =>
            row.kind === 'dir'
              ? {
                  key: `dir:${row.path}`,
                  kind: 'dir',
                  path: row.path,
                  name: row.name,
                  depth: row.depth,
                  expanded: row.expanded,
                  loading: false,
                  counts: { added: row.added, deleted: row.deleted },
                }
              : {
                  key: `${row.entryDir ? 'entry' : 'file'}:${row.path}`,
                  kind: 'file',
                  path: row.path,
                  name: row.name,
                  depth: row.depth,
                  mark: row.status,
                  counts: { added: row.added, deleted: row.deleted },
                },
          )
        : [],
    [files, collapsed],
  );

  if (!git) return <p className="pv-side-note">读取中…</p>;
  if (!git.ok) return <p className="pv-side-note">{git.error}</p>;
  if (git.totalFiles === 0) {
    return (
      <div className="pv-side-empty">
        <p>没有未提交的改动</p>
        <p className="pv-side-note">工作区和 HEAD 一致。</p>
      </div>
    );
  }

  const hidden = git.totalFiles - git.files.length;
  const open = (path: string) => (entryDirs.has(path) ? props.onOpenDir(path) : props.onOpenDiff(path));
  return (
    <div className="pv-changes">
      <div className="pv-changes-head">
        <span>{git.totalFiles.toLocaleString()} 个文件</span>
        <span className="pv-counts">
          {git.added > 0 ? <span className="pv-add">+{git.added.toLocaleString()}</span> : null}
          {git.deleted > 0 ? <span className="pv-del">−{git.deleted.toLocaleString()}</span> : null}
        </span>
        <span className="pv-spacer" />
        <Segmented<ChangesView>
          label="变更的展示方式"
          value={view}
          onChange={props.onView}
          options={[
            { value: 'tree', label: <Icon name="listTree" />, title: '按目录树形展示' },
            { value: 'list', label: <Icon name="list" />, title: '平铺，按改动量排序' },
          ]}
        />
      </div>
      {view === 'tree' ? (
        <FileTree rows={rows} openPath={props.activePath} reveal={null} onToggle={props.onToggleDir} onOpen={open} />
      ) : (
        <ul className="pv-changes-list">
          {git.files.map((file) => {
            const isDir = file.path.endsWith('/');
            const path = isDir ? file.path.slice(0, -1) : file.path;
            const dir = dirnameOf(path);
            return (
              <li key={file.path}>
                <button
                  type="button"
                  className={`pv-change is-${file.status}${!isDir && props.activePath === path ? ' is-open' : ''}`}
                  title={`${file.path} · ${STATUS_LABEL[file.status]}${isDir ? '（整个目录）' : ''}`}
                  onClick={() => open(path)}
                >
                  <span className="pv-change-mark" aria-label={STATUS_LABEL[file.status]}>
                    {STATUS_LETTER[file.status]}
                  </span>
                  <span className="pv-change-name">
                    {basenameOf(path)}
                    {isDir ? '/' : ''}
                  </span>
                  {dir ? <span className="pv-change-dir">{dir}</span> : null}
                  <span className="pv-counts">
                    {file.added ? <span className="pv-add">+{file.added.toLocaleString()}</span> : null}
                    {file.deleted ? <span className="pv-del">−{file.deleted.toLocaleString()}</span> : null}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {hidden > 0 ? (
        <p className="pv-side-note">
          还有 {hidden.toLocaleString()} 个文件没列出，按改动量只列了前 {git.files.length} 个。
        </p>
      ) : null}
    </div>
  );
}
