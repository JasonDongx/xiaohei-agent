import { useEffect, useMemo, useRef, useState } from 'react';
import { DIR_ENTRY_LIMIT } from '../../../src/desktop/file-kinds.ts';
import { ancestorsOf, basenameOf, dirnameOf, joinPath, localDisplayPath, localLead } from '../../../src/desktop/preview-paths.ts';
import { codeTheme, codeThemeVars } from '../../../src/desktop/code-themes.ts';
import type {
  AppearancePrefs,
  DirectoryView,
  GitFileStatus,
  GitFileView,
  GitStatusView,
  WorkspaceView,
} from '../../../src/desktop/protocol.ts';
import { ChangeList } from './ChangeList.tsx';
import type { LineJump } from './CodeViewer.tsx';
import { DiffView } from './DiffView.tsx';
import { FileTree, type TreeRow } from './FileTree.tsx';
import { FileViewer } from './FileViewer.tsx';
import { LOCAL_SCOPE, listFiles, loadGitStatus } from './files-api.ts';
import { Icon } from './Icon.tsx';
import { SidebarToggle } from './SidebarToggle.tsx';

export type PreviewMode = 'files' | 'changes';

/**
 * 从别处要预览页打开的东西。file 的 path：仓库里的是相对仓库根目录，local 的是绝对路径（仓库外的文件）。
 * dir 只会是仓库里的目录（仓库外的目录由 App 交给访达）。
 */
export type PreviewTarget = { kind: 'file'; path: string; local: boolean; line?: number } | { kind: 'dir'; path: string };

/** nonce 变了才算一次新的请求。mode：右栏点进来时停在「文件」还是「变更」。open：对话里点了路径。 */
export type PreviewRequest = { nonce: number; mode?: PreviewMode; open?: PreviewTarget };

type PreviewTab = {
  id: number;
  kind: 'file' | 'diff';
  /** 仓库里的相对仓库根目录；local 的相对本机根目录 /（绝对路径去掉开头的 /），见 files-api 的 LOCAL_SCOPE。 */
  path: string;
  /** 仓库外的文件，只会是 file。不在文件树里，路径栏从 ~ 或 / 起。 */
  local?: true;
  /** 对话里点 `文件:行号` 打开的：要跳到的行。 */
  jump?: LineJump;
};

type DirState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; view: DirectoryView };

/** 每个仓库各记各的：切到别的仓库再切回来，标签、展开的目录、左栏模式都还在。 */
type RepoState = {
  tabs: PreviewTab[];
  activeId: number;
  /** 展开着的目录，相对路径；根目录始终展开，不在这里。 */
  expanded: string[];
  dirs: Record<string, DirState>;
  mode: PreviewMode;
  git: GitStatusView | null;
  /** 「变更」树形时收起的目录。 */
  changeCollapsed: string[];
};

const EMPTY: RepoState = { tabs: [], activeId: 0, expanded: [], dirs: {}, mode: 'files', git: null, changeCollapsed: [] };
/** 同时开着的标签上限，满了关掉最早打开的。 */
const MAX_TABS = 20;

/**
 * 预览页：左边是文件树 / 未提交的改动，右边是标签 + 查看器（文件或对比）。
 * 从右栏「仓库」卡片进来，或者在对话里点回复中的路径进来。仓库外的文件也开成标签，只是不在文件树里；
 * 自由对话里点开的没有仓库，就只有标签和查看器、没有左栏。
 * 和浏览器页一样常驻：切会话、切设置页只把整片挪出视口（见 App 里的 is-away），回来还在原处。
 *
 * 性能上的取舍：目录按需列（展开才读）；树按固定行高只渲染看得见的行；
 * 只有当前标签挂着查看器，其余标签只存路径和滚动位置；读过的文本有按大小限额的缓存。
 */
export function PreviewPage({
  workspace,
  active,
  changeSignal,
  request,
  home,
  appearance,
  onAppearance,
  sidebarOpen,
  onToggleSidebar,
  onClose,
  onReveal,
}: {
  /** 要预览的仓库；只看仓库外文件（从自由对话里点开）时为 null。 */
  workspace: WorkspaceView | null;
  /** 现在是不是停在这一页；不是就把整片挪出视口。 */
  active: boolean;
  /** 右栏的 git 状态每刷新一次就换一个值：Agent 改了文件，预览跟着核对。 */
  changeSignal: unknown;
  request: PreviewRequest | null;
  /** 主目录的绝对路径：仓库外的文件在路径栏上写成 ~/…。还没拿到时是空串。 */
  home: string;
  /** 代码配色、对比方式、变更的展示方式都在这里，改了由 App 存盘。 */
  appearance: AppearancePrefs;
  onAppearance(patch: Partial<AppearancePrefs>): void;
  /** 左侧会话栏展开着没有：顶栏最左边的侧栏开关跟着显示「收起」还是「展开」。 */
  sidebarOpen: boolean;
  onToggleSidebar(): void;
  onClose(): void;
  /** 在访达里显示目录（仓库目录、仓库外文件所在的目录）；浏览器预览里没有，不传就不显示按钮。 */
  onReveal?: (dir: string) => void;
}) {
  const [states, setStates] = useState<Record<string, RepoState>>({});
  /** 窗口回到前台、Agent 改完文件时加一：目录重新列、改动重新读、打开的文件悄悄核对。 */
  const [tick, setTick] = useState(0);
  const [reveal, setReveal] = useState<{ path: string; nonce: number } | null>(null);
  const tabSeq = useRef(0);
  const scrolls = useRef(new Map<string, number>());
  /** 已经跳过的行（按 nonce）：标签重新挂载时恢复滚动位置，不再跳一次。 */
  const jumped = useRef(new Set<number>());
  const statesRef = useRef(states);
  statesRef.current = states;

  const workspaceId = workspace?.id ?? '';
  const repo = states[workspaceId] ?? EMPTY;
  const activeTab = repo.tabs.find((tab) => tab.id === repo.activeId) ?? null;
  const git = repo.git;

  function update(id: string, change: (state: RepoState) => RepoState): void {
    setStates((current) => ({ ...current, [id]: change(current[id] ?? EMPTY) }));
  }

  /** 读一个目录。silent：已经有内容时不闪「读取中」，只在读回来后替换。 */
  function loadDir(id: string, dir: string, silent = false): void {
    const existing = statesRef.current[id]?.dirs[dir];
    if (!silent || !existing || existing.status !== 'ok') {
      update(id, (state) => ({ ...state, dirs: { ...state.dirs, [dir]: { status: 'loading' } } }));
    }
    listFiles(id, dir)
      .then((view) => update(id, (state) => ({ ...state, dirs: { ...state.dirs, [dir]: { status: 'ok', view } } })))
      .catch((error: unknown) =>
        update(id, (state) => ({
          ...state,
          dirs: { ...state.dirs, [dir]: { status: 'error', message: errorText(error) } },
        })),
      );
  }

  function loadGit(id: string): void {
    loadGitStatus(id)
      .then((view) => update(id, (state) => ({ ...state, git: view })))
      .catch((error: unknown) => update(id, (state) => ({ ...state, git: { ok: false, error: errorText(error) } })));
  }

  // 回到这一页、窗口回到前台、Agent 动过文件：核对一遍。
  useEffect(() => {
    if (active) setTick((value) => value + 1);
  }, [active, changeSignal]);
  useEffect(() => {
    if (!active) return;
    const onFocus = () => setTick((value) => value + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [active]);

  // 第一次看这个仓库：列根目录。之后每次核对：根目录和展开着的目录悄悄重新列，改动重新读。
  useEffect(() => {
    if (!workspace) return;
    const state = statesRef.current[workspace.id];
    loadGit(workspace.id);
    if (!state?.dirs['']) {
      loadDir(workspace.id, '');
      return;
    }
    for (const dir of ['', ...state.expanded]) loadDir(workspace.id, dir, true);
  }, [workspace?.id, tick]);

  // 右栏点「+N −M」进来停在「变更」，点仓库按钮进来停在「文件」；对话里点了路径就打开它。
  useEffect(() => {
    if (!request) return;
    const { mode, open } = request;
    if (workspace && mode) update(workspace.id, (state) => ({ ...state, mode }));
    if (open?.kind === 'dir') revealDir(open.path);
    else if (open?.local) openTab(open.path.replace(/^\/+/, ''), 'file', { local: true, ...(open.line ? { line: open.line } : {}) });
    else if (open) openTab(open.path, 'file', open.line ? { line: open.line } : {});
  }, [request?.nonce]);

  function setMode(mode: PreviewMode): void {
    update(workspaceId, (state) => ({ ...state, mode }));
  }

  function toggleDir(dir: string): void {
    if (!workspace) return;
    const open = repo.expanded.includes(dir);
    update(workspace.id, (state) => ({
      ...state,
      expanded: open ? state.expanded.filter((item) => item !== dir) : [...state.expanded, dir],
    }));
    if (!open && repo.dirs[dir]?.status !== 'ok') loadDir(workspace.id, dir);
  }

  /** 展开这些目录（已经读过的不重读）。 */
  function expandDirs(id: string, dirs: string[]): void {
    update(id, (state) => ({ ...state, expanded: [...new Set([...state.expanded, ...dirs])] }));
    for (const dir of dirs) {
      if (statesRef.current[id]?.dirs[dir]?.status !== 'ok') loadDir(id, dir);
    }
  }

  /** 打开标签（已经开着就切过去）。local：仓库外的文件；line：跳到这一行。 */
  function openTab(path: string, kind: PreviewTab['kind'], options: { local?: boolean; line?: number } = {}): void {
    const local = options.local === true;
    if (!local && !workspace) return;
    const id = workspaceId;
    const jump = options.line ? { line: options.line, nonce: performance.now() } : undefined;
    update(id, (state) => {
      const existing = state.tabs.find((tab) => tab.path === path && tab.kind === kind && Boolean(tab.local) === local);
      const opened: PreviewTab = existing ?? { id: ++tabSeq.current, path, kind, ...(local ? { local: true as const } : {}) };
      const tab = jump ? { ...opened, jump } : opened;
      let tabs = existing ? state.tabs.map((item) => (item.id === tab.id ? tab : item)) : [...state.tabs, tab];
      // 标签太多时关掉最早打开的（不会关刚打开的这个）。
      while (tabs.length > MAX_TABS) {
        const oldest = tabs.findIndex((item) => item.id !== tab.id);
        tabs = tabs.filter((_, index) => index !== oldest);
      }
      return { ...state, tabs, activeId: tab.id };
    });
    if (kind === 'file' && !local) {
      // 文件所在的目录在树里展开并定位过去，树和查看器对得上。
      expandDirs(id, ancestorsOf(path).slice(1));
      setReveal({ path, nonce: performance.now() });
    }
  }

  /** 在「文件」里定位到某个目录：切过去、展开它和它的上级。 */
  function revealDir(dir: string): void {
    if (!workspace) return;
    update(workspace.id, (state) => ({ ...state, mode: 'files' }));
    expandDirs(workspace.id, [...ancestorsOf(dir).slice(1), dir]);
    setReveal({ path: dir, nonce: performance.now() });
  }

  function closeTab(tabId: number): void {
    if (!workspace) return;
    update(workspace.id, (state) => {
      const index = state.tabs.findIndex((tab) => tab.id === tabId);
      if (index < 0) return state;
      const tabs = state.tabs.filter((tab) => tab.id !== tabId);
      const neighbour = tabs[Math.min(index, tabs.length - 1)];
      return { ...state, tabs, activeId: state.activeId === tabId ? (neighbour?.id ?? 0) : state.activeId };
    });
  }

  const marks = useMemo(() => changeMarks(git), [git]);
  const rows = useMemo(() => buildRows(repo, marks), [repo.dirs, repo.expanded, marks]);
  const changeCount = git?.ok ? git.totalFiles : 0;
  // 同名文件开了好几个同类标签时，带上所在目录区分（同一个文件的「文件」和「对比」靠图标就分得开）。
  const nameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const tab of repo.tabs) {
      const key = `${tab.kind}:${basenameOf(tab.path)}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [repo.tabs]);
  const fileOf = (path: string): GitFileView | undefined => (git?.ok ? git.files.find((file) => file.path === path) : undefined);
  const scopeOf = (tab: PreviewTab) => (tab.local ? LOCAL_SCOPE : workspaceId);
  const scrollKey = (tab: PreviewTab) => `${scopeOf(tab)}\0${tab.kind}\0${tab.path}`;
  /** 仓库外文件路径栏上的目录：在访达里显示（浏览器预览里没有访达，就不能点）。 */
  const revealLocalDir = onReveal ? (dir: string) => onReveal(`/${dir}`) : undefined;
  const pendingJump = activeTab?.jump && !jumped.current.has(activeTab.jump.nonce) ? activeTab.jump : undefined;
  // 代码配色变成 CSS 变量挂在根上，Shadow DOM 里的编辑器继承得到。
  const themeVars = useMemo(() => codeThemeVars(codeTheme(appearance.codeTheme)), [appearance.codeTheme]);
  const setCodeTheme = (id: string) => onAppearance({ codeTheme: id });

  return (
    <div className={`preview-page${active ? '' : ' is-away'}${workspace ? '' : ' is-bare'}`} aria-hidden={!active} style={themeVars}>
      {workspace ? (
        <aside className="pv-side">
          <header className="pv-side-head">
            <SidebarToggle open={sidebarOpen} onToggle={onToggleSidebar} />
            <strong className="pv-repo" title={workspace?.path}>
              {workspace?.name ?? '预览'}
            </strong>
            {git?.ok && git.branch ? (
              <span className="pv-branch" title={`当前分支 ${git.branch}`}>
                <Icon name="gitBranch" />
                {git.branch}
              </span>
            ) : null}
            <span className="pv-spacer" />
            {workspace && onReveal ? (
              <button
                type="button"
                className="pv-icon"
                title="在访达中显示仓库目录"
                aria-label="在访达中显示"
                onClick={() => onReveal(workspace.path)}
              >
                <Icon name="external" />
              </button>
            ) : null}
          </header>

          <div className="pv-mode" role="tablist" aria-label="左栏显示">
            <button type="button" role="tab" aria-selected={repo.mode === 'files'} className={repo.mode === 'files' ? 'is-on' : ''} onClick={() => setMode('files')}>
              文件
            </button>
            <button type="button" role="tab" aria-selected={repo.mode === 'changes'} className={repo.mode === 'changes' ? 'is-on' : ''} onClick={() => setMode('changes')}>
              变更
              {changeCount > 0 ? <span className="pv-mode-count">{changeCount > 999 ? '999+' : changeCount}</span> : null}
            </button>
          </div>

          {repo.mode === 'files' ? (
            <FileTree
              rows={rows}
              openPath={activeTab?.kind === 'file' ? activeTab.path : null}
              reveal={reveal}
              onToggle={toggleDir}
              onOpen={(path) => openTab(path, 'file')}
            />
          ) : (
            <ChangeList
              git={git}
              view={appearance.changesView}
              onView={(changesView) => onAppearance({ changesView })}
              collapsed={repo.changeCollapsed}
              onToggleDir={(dir) =>
                update(workspaceId, (state) => ({
                  ...state,
                  changeCollapsed: state.changeCollapsed.includes(dir)
                    ? state.changeCollapsed.filter((item) => item !== dir)
                    : [...state.changeCollapsed, dir],
                }))
              }
              activePath={activeTab?.kind === 'diff' ? activeTab.path : null}
              onOpenDiff={(path) => openTab(path, 'diff')}
              onOpenDir={revealDir}
            />
          )}
        </aside>
      ) : null}

      <div className="pv-main">
        <div className="pv-strip">
          {workspace ? null : <SidebarToggle open={sidebarOpen} onToggle={onToggleSidebar} />}
          <div className="pv-tabs" role="tablist" aria-label="已打开的文件">
            {repo.tabs.map((tab) => {
              const name = basenameOf(tab.path);
              const parent = basenameOf(dirnameOf(tab.path));
              const isActive = tab.id === repo.activeId;
              const title = tab.local
                ? `${localDisplayPath(tab.path, home)} · 仓库外的文件`
                : `${tab.path}${tab.kind === 'diff' ? ' · 对比 HEAD' : ''}`;
              return (
                <div key={tab.id} className={`pv-tab${isActive ? ' is-active' : ''}${tab.kind === 'diff' ? ' is-diff' : ''}`}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className="pv-tab-main"
                    title={title}
                    onClick={() => update(workspaceId, (state) => ({ ...state, activeId: tab.id }))}
                    onAuxClick={(event) => {
                      // 中键关闭，和浏览器标签一样。
                      if (event.button === 1) closeTab(tab.id);
                    }}
                  >
                    {tab.kind === 'diff' ? <Icon name="fileDiff" className="pv-tab-glyph" /> : null}
                    {tab.local ? <Icon name="drive" className="pv-tab-glyph" /> : null}
                    <span className="pv-tab-name">{name}</span>
                    {(nameCounts.get(`${tab.kind}:${name}`) ?? 0) > 1 && parent ? <span className="pv-tab-dir">{parent}</span> : null}
                  </button>
                  <button type="button" className="pv-tab-close" aria-label={`关闭 ${name}`} title="关闭" onClick={() => closeTab(tab.id)}>
                    <Icon name="close" />
                  </button>
                </div>
              );
            })}
          </div>
          <button type="button" className="pv-icon pv-strip-close" title="收起，回到对话（标签保留）" aria-label="收起" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>

        <div className="pv-content">
          {activeTab?.kind === 'file' && (activeTab.local || workspace) ? (
            <FileViewer
              key={`${workspaceId}:${activeTab.id}`}
              scope={scopeOf(activeTab)}
              path={activeTab.path}
              {...(activeTab.local ? { lead: localLead(activeTab.path, home) } : {})}
              {...(pendingJump ? { jump: pendingJump, onJumped: (nonce: number) => jumped.current.add(nonce) } : {})}
              tick={tick}
              initialScroll={scrolls.current.get(scrollKey(activeTab)) ?? 0}
              onScroll={(top) => scrolls.current.set(scrollKey(activeTab), top)}
              onOpenPath={(path) => openTab(path, 'file', { local: activeTab.local === true })}
              {...(activeTab.local ? (revealLocalDir ? { onRevealDir: revealLocalDir } : {}) : { onRevealDir: revealDir })}
              codeTheme={appearance.codeTheme}
              onCodeTheme={setCodeTheme}
            />
          ) : null}
          {workspace && activeTab?.kind === 'diff' ? (
            <DiffView
              key={`${workspace.id}:${activeTab.id}`}
              workspaceId={workspace.id}
              path={activeTab.path}
              file={fileOf(activeTab.path)}
              headRev={git?.ok ? git.head : null}
              tick={tick}
              layout={appearance.diffLayout}
              onLayout={(diffLayout) => onAppearance({ diffLayout })}
              initialScroll={scrolls.current.get(scrollKey(activeTab)) ?? 0}
              onScroll={(top) => scrolls.current.set(scrollKey(activeTab), top)}
              onOpenFile={(path) => openTab(path, 'file')}
              onRevealDir={revealDir}
              codeTheme={appearance.codeTheme}
              onCodeTheme={setCodeTheme}
            />
          ) : null}
          {!activeTab && !workspace ? (
            <div className="pv-empty">
              <p className="pv-empty-title">在对话里点回复中的文件路径，会在这里打开</p>
            </div>
          ) : null}
          {!activeTab && workspace ? (
            <div className="pv-empty">
              <p className="pv-empty-title">{repo.mode === 'changes' ? '选一个改动过的文件，和 HEAD 对比' : '选一个文件开始阅读'}</p>
              <p className="pv-empty-keys">
                <kbd>↑</kbd>
                <kbd>↓</kbd> 移动 <kbd>→</kbd> 展开 <kbd>Enter</kbd> 打开
              </p>
              {repo.mode === 'files' && changeCount > 0 ? (
                <button type="button" className="pv-empty-action" onClick={() => setMode('changes')}>
                  查看 {changeCount.toLocaleString()} 个文件的改动
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

type ChangeMarks = {
  files: Map<string, GitFileStatus>;
  /** 未跟踪的整个新目录（git 合成的 dir/ 那一条）。 */
  dirs: Map<string, GitFileStatus>;
  /** 有改动的文件的所有上级目录。 */
  dirty: Set<string>;
};

const NO_MARKS: ChangeMarks = { files: new Map(), dirs: new Map(), dirty: new Set() };

function changeMarks(git: GitStatusView | null): ChangeMarks {
  if (!git?.ok || git.files.length === 0) return NO_MARKS;
  const marks: ChangeMarks = { files: new Map(), dirs: new Map(), dirty: new Set() };
  for (const file of git.files) {
    const isDir = file.path.endsWith('/');
    const path = isDir ? file.path.slice(0, -1) : file.path;
    (isDir ? marks.dirs : marks.files).set(path, file.status);
    for (const dir of ancestorsOf(path).slice(1)) marks.dirty.add(dir);
  }
  return marks;
}

/** 把「展开的目录 + 已读到的列表」摊平成一行一行，交给虚拟化的树。未跟踪目录里的东西都算未跟踪。 */
function buildRows(repo: RepoState, marks: ChangeMarks): TreeRow[] {
  const rows: TreeRow[] = [];
  const expanded = new Set(repo.expanded);
  const walk = (dir: string, depth: number, inherited: GitFileStatus | undefined) => {
    const state = repo.dirs[dir];
    if (!state || state.status === 'loading') {
      if (dir === '') rows.push({ key: 'loading', kind: 'note', path: '', name: '读取中…', depth, tone: 'muted' });
      return;
    }
    if (state.status === 'error') {
      rows.push({ key: `error:${dir}`, kind: 'note', path: dir, name: state.message, depth, tone: 'error' });
      return;
    }
    for (const entry of state.view.entries) {
      const path = joinPath(dir, entry.name);
      if (entry.kind === 'file') {
        const mark = inherited ?? marks.files.get(path);
        rows.push({ key: path, kind: 'file', path, name: entry.name, depth, ...(mark ? { mark } : {}) });
        continue;
      }
      const open = expanded.has(path);
      const mark = inherited ?? marks.dirs.get(path);
      rows.push({
        key: path,
        kind: 'dir',
        path,
        name: entry.name,
        depth,
        expanded: open,
        loading: open && repo.dirs[path]?.status === 'loading',
        ...(mark ? { mark } : {}),
        dirty: marks.dirty.has(path),
      });
      if (open) walk(path, depth + 1, mark);
    }
    if (state.view.entries.length === 0) {
      rows.push({ key: `empty:${dir}`, kind: 'note', path: dir, name: '空目录', depth, tone: 'muted' });
    }
    if (state.view.truncated) {
      rows.push({
        key: `more:${dir}`,
        kind: 'note',
        path: dir,
        name: `还有 ${(state.view.total - DIR_ENTRY_LIMIT).toLocaleString()} 项没有列出`,
        depth,
        tone: 'muted',
      });
    }
  };
  walk('', 0, undefined);
  return rows;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
