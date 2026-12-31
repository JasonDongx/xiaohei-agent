import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { SESSION_SEARCH_QUERY_LIMIT, type SessionSearchHit, type SessionView, type SidebarGroupBy, type WorkspaceView } from '../../../src/desktop/protocol.ts';
import { getSidebarPrefs, saveCollapsedGroups, saveSidebarGroupBy, searchSessionQuestions } from './api.ts';
import { commanderLogo } from './agent-logos.ts';
import { logoUrl } from './brand.ts';
import type { WorkLiveMark, WorkMarks } from './commander-work.ts';
import { groupPage } from './group-page.ts';
import { Icon, type IconName } from './Icon.tsx';
import { platformKeys } from './platform-keys.ts';
import { isScheduledRun } from './schedule-view.ts';
import { dayGroup, fullTime } from './session-time.ts';
import { workspaceLabels } from './workspace-labels.ts';

/** 在跑的会话的行尾标记：绿点在干活，琥珀色在等你确认。 */
export type RunMark = 'running' | 'waiting';

/**
 * 跑完但还没点开看过的会话：done 是正常结束，failed 是这一轮失败了。
 * 只是提醒「这里有个结果等你」，点进会话或者在里面接着发问就清掉，不落盘。
 * label 是悬停提示里的说法：不说时按 kind 用默认的「做完了，点开看看」。
 */
export type DoneMark = { kind: 'done' | 'failed'; at: number; label?: string };

/** 最近打开过的应用内页面：key 是哪一页，at 是最近一次进入的时间。只在这次运行里记。 */
export type PageVisit = { key: string; at: number };

/** 没有命中时共用这一个，免得每次渲染都新建一空表。 */
const NO_HITS: ReadonlyMap<string, SessionSearchHit> = new Map();
/** 停一下再搜：打字过程中不用每个字都去扫一遍会话记录。 */
const SEARCH_DEBOUNCE_MS = 150;

/** 会话上记着的「做完没看」转成侧栏用的标记。看过就没了，Host 那边也会同时清掉。 */
export function doneMarkOf(session: SessionView): DoneMark | undefined {
  if (!session.finishedAt) return undefined;
  return { kind: session.finishedKind ?? 'done', at: Date.parse(session.finishedAt) || Date.now() };
}

/** 会话自己的运行状态和派出去任务的状态合一下：等你确认最要紧，其次是正在跑。 */
function mergeRunMark(run: RunMark | undefined, work: WorkLiveMark | undefined): RunMark | undefined {
  if (run === 'waiting' || work === 'waiting') return 'waiting';
  return run ?? work;
}

/** 打开着的行菜单：点「…」在按钮下面弹，右键在鼠标位置弹。 */
type OpenMenu = {
  sessionId: string;
  x: number;
  y: number;
  /** 点「…」打开时是那个按钮（横向对齐到它的右边，再点一次能收起来）；右键打开时为 null。 */
  anchor: HTMLElement | null;
};

/** 菜单里的一条操作。 */
type MenuEntry = {
  key: string;
  label: string;
  /** 不给图标时留出同样宽的空位，文字照样对齐。 */
  icon?: IconName;
  /** 单选项（分组方式）：选中的那条为 true。不给就是普通操作。 */
  checked?: boolean;
  /** 删除这类不可逆操作显红。 */
  danger?: boolean;
  disabled?: boolean;
  /** 灰掉时说明原因。 */
  hint?: string;
  /** 有子项的条目（「分组方式」）：悬停或按右方向键在右边展开，自己不带动作。 */
  children?: MenuEntry[];
  run?(): void;
};

/** 组名右键菜单：在哪个组上点的，决定「创建」建到哪里。 */
type GroupMenu = {
  /** 这个组的仓库，null 是自由对话；时间 / 状态分组没有归属的仓库，不给就是不能建。 */
  workspaceId?: string | null;
  /** 指挥官组：右键「创建」= 新建指挥官对话草稿。 */
  commander?: boolean;
  x: number;
  y: number;
};

/**
 * 每组默认露出的会话数，多的点「再显示」一次多露几条（见 group-page.ts），也能一次次收回来。
 * 不管按仓库还是按时间 / 状态分组，一组都只露 4 条，仓库多、会话多的时候侧栏不至于被一组占满。
 */
const GROUP_LIMIT = 4;
/** 手动改名的上限，和 Host 的 SESSION_TITLE_LIMIT 一致。 */
const TITLE_LIMIT = 60;
/** 运行中的会话不能归档 / 删除，菜单里灰掉时给的说明。 */
const STOP_HINT = '会话正在运行，先停止任务';
/** 自由对话分组的键；仓库分组用仓库 id。 */
const GENERAL_KEY = 'general';
/** 自由对话不属于任何仓库，分组名和会话行第二行都叫这个。 */
const GENERAL_NAME = '自由对话';
/** 置顶分组的键。它不是仓库，用固定字符串，免得和仓库 id 撞上。 */
const PINNED_KEY = 'pinned';
/** 「定时任务」分组的键，理由同上。 */
const SCHEDULE_KEY = 'schedule';
/** 「定时任务」分组的组名，也是定时会话行第二行写的归属。 */
const SCHEDULE_NAME = '定时任务';
/** 「导航」分组的键：列最近打开过的应用内页面，不是会话。 */
const NAV_KEY = 'nav';
/** 「指挥官」分组的键：固定在「导航」下面，里面的子对话都是指挥官会话（带 commander 标记）。 */
const COMMANDER_KEY = 'commander';
/** 导航最多列几条：最近打开的页面，再多也没用。 */
const NAV_LIMIT = 10;
/** 仓库代码页的键前缀，后面接仓库 id；其它页面的键是固定名字。 */
const PREVIEW_KEY_PREFIX = 'preview:';
/** 非仓库页面的名字和图标：浏览器、设置页、记忆、定时，以及没有仓库的预览页。 */
const PAGE_NAMES: Record<string, { name: string; icon: IconName }> = {
  web: { name: '浏览器', icon: 'globe' },
  settings: { name: '设置页', icon: 'settings' },
  memory: { name: '记忆', icon: 'memory' },
  schedule: { name: '定时', icon: 'clock' },
  preview: { name: '预览', icon: 'code' },
};

/** 分组方式菜单的选项，顺序照 Claude 客户端：时间、状态、仓库。 */
const GROUP_BY_OPTIONS: { value: SidebarGroupBy; label: string }[] = [
  { value: 'date', label: '时间' },
  { value: 'status', label: '状态' },
  { value: 'workspace', label: '仓库' },
];

/** 按状态分组时一条会话的状态。done 包括做完没看、这轮失败和上次被中断：都是「点开看看」。 */
type SessionStatus = RunMark | 'done' | 'idle';

/** 按状态分组时的几组，越需要你动手的越靠前。 */
const STATUS_GROUPS: { status: SessionStatus; name: string }[] = [
  { status: 'waiting', name: '等你确认' },
  { status: 'running', name: '运行中' },
  { status: 'done', name: '待查看' },
  { status: 'idle', name: '空闲' },
];

/**
 * 建了但一句没问过的会话：标题还是默认的「新会话」，更新时间也没动过（发过问 Host 就会 touch）。
 * 以前点「+」就会建一个，侧栏里不再显示；正在看的和正在跑的除外。
 */
export function isUnusedSession(session: SessionView): boolean {
  return session.title === '新会话' && session.updatedAt === session.createdAt;
}

type SessionSidebarProps = {
  workspaces: WorkspaceView[];
  sessions: SessionView[];
  selectedSessionId: string | null;
  selectedWorkspaceId: string | null;
  /** 是不是停在小黑（对话）页。搜索和 ⌘K 只管对话页：右上角点了通知回到这里，不该看到别处留下的搜索。 */
  active: boolean;
  /** 正在跑任务的会话，按会话 id。在跑的不能删；其余会话照常切换、新建。 */
  runMarks: Record<string, RunMark>;
  /** 会话派出去的指挥官任务状态（按发起会话）：有 agent 在干活亮绿点、等确认亮琥珀点、全收工打勾。 */
  workMarks?: Readonly<Record<string, WorkMarks>>;
  onCreateSession(workspaceId: string | null): void;
  onSelectSession(id: string): void;
  onRenameSession(id: string, title: string): void;
  onDeleteSession(id: string): void;
  /** 归档会话：从侧栏收起来，之后在设置页的「已归档会话」里还能找回来。 */
  onArchiveSession(id: string): void;
  /** 置顶 / 取消置顶：拎到最上面的「置顶」区，不算在哪个仓库里。 */
  onPinSession(id: string, pinned: boolean): void;
  /** 点仓库分组头上的代码图标：进入这个仓库的代码查看页。不给就不显示图标。 */
  onOpenWorkspace?: (workspaceId: string) => void;
  /** 打开右边的「浏览器」页：自由浏览，带标签和地址栏。只有桌面应用里有。 */
  onOpenWeb?: () => void;
  webActive: boolean;
  /** 打开模型与 API 设置页。 */
  onOpenSettings(): void;
  settingsActive: boolean;
  /** 有可用更新时在左下角显示入口，点击进入关于页并自动更新。 */
  appUpdateAvailable: boolean;
  /** 可更新到的自动版本号；算不出来时按钮只写「发现新版本」。 */
  appUpdateVersion?: string;
  onAppUpdate(): void;
  /** 关掉左下角的更新提示：状态没变之前不再显示。 */
  onDismissAppUpdate(): void;
  /** 打开「定时」页：定时任务的收件箱和任务列表。 */
  onOpenSchedule(): void;
  scheduleActive: boolean;
  /** 打开「记忆」页：更新记录、性格心情、长期记忆和日记。 */
  onOpenMemory(): void;
  memoryActive: boolean;
  /** 还没更新上、等着看的条数（自动更新没写成的、被撤回的），大于 0 时按钮上带个数字。 */
  memoryPending: number;
  /** 最近打开过的应用内页面（浏览器、设置页、记忆、定时、仓库代码页），按最近进入时间倒序。 */
  recentPages: PageVisit[];
  /** 现在停在哪一页的键；在对话页时为 null。 */
  activePage: string | null;
  /** 点导航组里的一条：切回那个页面，上次看到的东西留着。 */
  onOpenPage(key: string): void;
  /** 打包好的应用不标「预览」。 */
  packaged: boolean;
  /** 在「指挥官」组头点「+」或右键「创建」：开一个新的指挥官草稿（默认四人队伍，不立即建会话）。 */
  onCreateCommanderSession(): void;
  /** 当前是不是指挥官草稿（已选「指挥官」空间还没发消息）：在组里占一行高亮的草稿行。 */
  draftCommander?: boolean;
};

type SessionGroup = {
  /**
   * 折叠和「显示更多」按它记。按仓库分组时是仓库 id、自由对话是 'general'（和以前存下的一样），
   * 按时间 / 状态分组时带 date: / status: 前缀，和仓库 id 撞不上。
   */
  key: string;
  name: string;
  /** 只有按仓库分组时有：「新建会话」建在这个空间里，null 是自由对话。按时间 / 状态分组时不给，也就没有新建按钮。 */
  workspaceId?: string | null;
  sessions: SessionView[];
};

/**
 * 侧栏只管会话：顶栏右边三个按钮（搜索 / 自由对话 / 新建），中间分好组的会话（按时间 / 状态 / 仓库，组名右键切换），底部品牌和三个工具入口。
 * 搜索平时收着，点按钮或 ⌘K 才在顶栏下面展开一行；双击会话（或悬停时点铅笔）改名。
 */
export function SessionSidebar(props: SessionSidebarProps) {
  const [query, setQuery] = useState('');
  /**
   * 提问记录里命中的会话，连着它是对哪个搜索词算出来的。
   * 换了搜索词、新结果还没回来时旧结果不能用：片段里是对不上的词，列出来也说不清为什么命中。
   */
  const [questionSearch, setQuestionSearch] = useState<{ query: string; hits: ReadonlyMap<string, SessionSearchHit> }>({
    query: '',
    hits: NO_HITS,
  });
  /** 搜索行是否展开。有关键词时一定是展开的，不然列表被筛着却看不到为什么。 */
  const [searchOpen, setSearchOpen] = useState(false);
  /** 折起来的分组。存在 Host 的数据目录里，重启后还记得。 */
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  /** 侧栏按什么分组，也存在 Host 里。读回来之前先按仓库。 */
  const [groupBy, setGroupBy] = useState<SidebarGroupBy>('workspace');
  /** 点过「再显示 / 收起」的分组各露到第几条，只在这次打开期间有效。 */
  const [wantedCounts, setWantedCounts] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [editingId, setEditingId] = useState<string | null>(null);
  /** 打开着的行菜单。 */
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  /** 打开着的组名右键菜单：创建会话、换分组方式都从这里进。 */
  const [groupMenu, setGroupMenu] = useState<GroupMenu | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  /** 滚动会话列表的那一层：菜单开着时它一滚就收起来。 */
  const treeRef = useRef<HTMLDivElement>(null);
  /** 存的折叠状态还没读回来之前就点了折叠，就以点的为准。 */
  const toggledRef = useRef(false);
  /** 同理：存的分组方式还没读回来就换过了，以换的为准。 */
  const groupByChangedRef = useRef(false);
  const { selectedSessionId, runMarks, active } = props;
  /** 仓库在界面上的名字（重名的带父目录），会话行第二行写的就是它。 */
  const labels = useMemo(() => workspaceLabels(props.workspaces), [props.workspaces]);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const navItems = useMemo(
    () => makeNavItems(props.recentPages, props.workspaces, labels, props.activePage, normalizedQuery),
    [props.recentPages, props.workspaces, labels, props.activePage, normalizedQuery],
  );
  const hits = questionSearch.query === normalizedQuery ? questionSearch.hits : NO_HITS;
  const { pinned, groups } = useMemo(
    () =>
      makeGroups(
        props.workspaces,
        // 指挥官会话单独归「指挥官」组，不参与仓库 / 时间 / 状态分组。
        props.sessions.filter((session) => !session.commander),
        query,
        (session) =>
          session.id === selectedSessionId || Boolean(runMarks[session.id]) || Boolean(session.pinnedAt),
        groupBy,
        (session) => {
          const mark = runMarks[session.id];
          if (mark) return mark;
          return session.finishedAt || session.interruptedAt ? 'done' : 'idle';
        },
        hits,
      ),
    [props.workspaces, props.sessions, query, selectedSessionId, runMarks, groupBy, hits],
  );
  /**
   * 「指挥官」组里的子对话：固定放在「导航」下面，不跟着分组方式变。
   * 搜索时按标题 / 提问命中筛；平时按最近更新在前。没问过的空会话不列（和普通会话一致）。
   */
  const commanderSessions = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return props.sessions
      .filter((session) => Boolean(session.commander) && !session.archivedAt)
      .filter(
        (session) =>
          session.id === selectedSessionId ||
          Boolean(runMarks[session.id]) ||
          !isUnusedSession(session),
      )
      .filter(
        (session) =>
          !normalized ||
          session.title.toLocaleLowerCase().includes(normalized) ||
          hits.has(session.id),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [props.sessions, query, selectedSessionId, runMarks, hits]);
  /** 菜单对应的会话。会话被删掉或者列表里没了，菜单就跟着消失。 */
  const menuSession = menu ? props.sessions.find((session) => session.id === menu.sessionId) : undefined;
  /** 指挥官组的折叠和分页，和其它组用同一套。 */
  const commanderClosed = collapsed.has(COMMANDER_KEY) && !query;
  const commanderPage = groupPage({
    total: commanderSessions.length,
    limit: GROUP_LIMIT,
    selectedIndex: commanderSessions.findIndex((session) => session.id === selectedSessionId),
    wanted: wantedCounts.get(COMMANDER_KEY),
    searching: Boolean(query),
  });
  const commanderShown = commanderSessions.slice(0, commanderPage.shown);

  useEffect(() => {
    void getSidebarPrefs().then(
      (prefs) => {
        if (!toggledRef.current) setCollapsed(new Set(prefs.collapsedGroups));
        if (!groupByChangedRef.current) setGroupBy(prefs.groupBy);
      },
      () => undefined,
    );
  }, []);

  // 标题之外的命中：会话里的提问记录由 Host 现读，这里防抖请求。
  // 打字过程中先只按标题筛，新结果回来后把提问命中的会话补上。
  useEffect(() => {
    if (!normalizedQuery) {
      setQuestionSearch((current) => (current.query === '' ? current : { query: '', hits: NO_HITS }));
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void searchSessionQuestions(normalizedQuery).then(
        (matches) => {
          if (cancelled) return;
          setQuestionSearch({ query: normalizedQuery, hits: new Map(matches.map((match) => [match.sessionId, match])) });
        },
        () => {
          // 搜不了就当只有标题命中，不打断用户。
          if (!cancelled) setQuestionSearch({ query: normalizedQuery, hits: NO_HITS });
        },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [normalizedQuery]);

  /** 展开搜索行并把光标放进去；已经展开就只是重新聚焦、全选。 */
  function openSearch() {
    setSearchOpen(true);
    searchRef.current?.focus();
    searchRef.current?.select();
  }

  /** 清掉关键词并收起搜索行。 */
  function closeSearch() {
    setQuery('');
    setSearchOpen(false);
  }

  // 刚展开时输入框才挂上来，上面 openSearch 里拿不到它，在这里补一次聚焦。
  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);

  /**
   * 切到别的页面（浏览器、预览、设置、定时）时收起空搜索：搜索框已经不在视野里了，
   * 它却还挂着焦点、按钮还亮着，点通知回到对话页就像凭空多出一个框。有搜索词的留着，列表还筛着。
   */
  useEffect(() => {
    if (!active && !normalizedQuery) setSearchOpen(false);
  }, [active, normalizedQuery]);

  useEffect(() => {
    // ⌘K 只在对话页算快捷键；浏览器页、设置页各有自己的输入，别在这里抢。
    if (!active) return undefined;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        openSearch();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // openSearch 只用到稳定的 setState 和 ref，不需要跟着重新挂监听。
  }, [active]);

  function toggleGroup(key: string) {
    toggledRef.current = true;
    const next = new Set(collapsed);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setCollapsed(next);
    // 存不上只是下次打开不记得，不打扰用户。
    void saveCollapsedGroups([...next]).catch(() => undefined);
  }

  function showCount(key: string, count: number) {
    setWantedCounts((current) => new Map(current).set(key, count));
  }

  /** 换分组方式。折叠状态按各自的键记，切回来还在。 */
  function changeGroupBy(next: SidebarGroupBy) {
    groupByChangedRef.current = true;
    setGroupBy(next);
    // 存不上只是下次打开又按仓库分组，不打扰用户。
    void saveSidebarGroupBy(next).catch(() => undefined);
  }

  /** 组名右键：收起别的菜单，就着鼠标位置弹出组操作。 */
  function openGroupMenu(event: ReactMouseEvent, group: Omit<GroupMenu, 'x' | 'y'>) {
    event.preventDefault();
    setMenu(null);
    setGroupMenu({ ...group, x: event.clientX, y: event.clientY });
  }

  /** 组名右键菜单：「创建」建在这个组里（按仓库分组时才知道建在哪），下面挂「分组方式」子菜单。 */
  function groupMenuItems(menu: GroupMenu): MenuEntry[] {
    return [
      {
        key: 'create',
        label: '创建',
        icon: 'plus',
        disabled: !menu.commander && menu.workspaceId === undefined,
        // 时间 / 状态分组没有归属的仓库，只能用顶部的「+」建在正在看的仓库里。
        hint:
          !menu.commander && menu.workspaceId === undefined
            ? '按仓库分组时才知道建在哪个仓库，先用顶部的「+」'
            : undefined,
        run: () => {
          if (menu.commander) props.onCreateCommanderSession();
          else props.onCreateSession(menu.workspaceId ?? null);
        },
      },
      {
        key: 'groupBy',
        label: '分组方式',
        icon: 'listFilter',
        children: GROUP_BY_OPTIONS.map((option) => ({
          key: option.value,
          label: option.label,
          icon: option.value === groupBy ? 'check' : undefined,
          checked: option.value === groupBy,
          run: () => changeGroupBy(option.value),
        })),
      },
    ];
  }

  /** 菜单里的操作，跟着这条会话的状态走：在跑的不能归档 / 删除。 */
  function menuItems(session: SessionView): MenuEntry[] {
    const live = Boolean(runMarks[session.id]);
    const pinned = Boolean(session.pinnedAt);
    const stopHint = live ? STOP_HINT : undefined;
    return [
      // 指挥官的子对话固定归在「指挥官」组，不参与置顶区，所以不提供置顶。
      ...(session.commander
        ? []
        : [
            {
              key: 'pin',
              label: pinned ? '取消置顶' : '置顶',
              icon: pinned ? ('pinOff' as const) : ('pin' as const),
              run: () => props.onPinSession(session.id, !pinned),
            },
          ]),
      { key: 'rename', label: '改名', icon: 'pencil', run: () => setEditingId(session.id) },
      {
        key: 'archive',
        label: '归档',
        icon: 'archive',
        disabled: live,
        hint: stopHint,
        run: () => props.onArchiveSession(session.id),
      },
      {
        key: 'delete',
        label: '删除',
        icon: 'trash',
        danger: true,
        disabled: live,
        hint: stopHint,
        run: () => props.onDeleteSession(session.id),
      },
    ];
  }

  /**
   * 会话属于哪个组（仓库、自由对话或定时任务），写在行的第二行。
   * 置顶区永远写：它把各仓库的会话拎到一起，不管怎么分组都看不出出处。
   * 其余分组只在按时间 / 状态分组时写：同一组混着各仓库的会话，要靠它分清；按仓库分组时组名就在头上，不重复。
   * 仓库已经不在列表里的会话（只会出现在置顶区）写「未知仓库」，让置顶区的行高一致。
   */
  function ownerOf(session: SessionView, inPinned: boolean): string | undefined {
    // 指挥官的子对话归在「指挥官」组，行里不写归属（组名已经说了）。
    if (session.commander) return undefined;
    if (groupBy === 'workspace' && !inPinned) return undefined;
    // 定时会话不归任何仓库，写它所在的组，不写「自由对话」。
    if (session.schedule) return SCHEDULE_NAME;
    if (session.workspaceId === null) return GENERAL_NAME;
    return labels.get(session.workspaceId) ?? '未知仓库';
  }

  /** 一条会话的一行：置顶区、各分组共用，菜单、改名、高亮都一样。 */
  function renderRow(session: SessionView, inPinned = false) {
    // 会话派出去的指挥官任务：还在干活就把行尾显示成在跑，最近一轮都收工了打勾。
    const work = props.workMarks?.[session.id];
    const doneFromWork = work?.done
      ? {
          kind: work.done.kind,
          at: work.done.at,
          label: work.done.kind === 'failed' ? '派出去的任务没成功，点开看看原因' : '全部工作完成',
        }
      : undefined;
    return (
      <SessionRow
        key={session.id}
        session={session}
        owner={ownerOf(session, inPinned)}
        hit={hits.get(session.id)}
        query={query}
        active={session.id === selectedSessionId}
        mark={mergeRunMark(runMarks[session.id], work?.live)}
        done={doneMarkOf(session) ?? doneFromWork}
        editing={session.id === editingId}
        menuOpen={menu?.sessionId === session.id}
        onSelect={() => props.onSelectSession(session.id)}
        onStartRename={() => setEditingId(session.id)}
        onRename={(title) => {
          setEditingId(null);
          props.onRenameSession(session.id, title);
        }}
        onCancelRename={() => setEditingId(null)}
        onOpenMenu={(at) => setMenu({ sessionId: session.id, ...at })}
        onCloseMenu={() => setMenu(null)}
      />
    );
  }

  return (
    <aside className="sidebar">
      <div className="sidebar-titlebar">
        {/* 没有系统标题栏的平台上（Windows / Linux）左上角空着：放一枚品牌标记。macOS 那边是红绿灯，不显示。 */}
        <div className="sidebar-titlebar-brand">
          <img src={logoUrl} alt="" />
          <span>小黑</span>
        </div>
        <div className="sidebar-actions">
          <button
            type="button"
            className="icon-button"
            title={`搜索会话和提问（${platformKeys('⌘K')}）`}
            aria-label="搜索会话和提问"
            aria-expanded={searchOpen}
            aria-controls="sidebar-search"
            // 按下时别让输入框先失焦：失焦会把空搜索行收掉，紧接着的点击又把它打开，等于关不掉。
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => (searchOpen ? closeSearch() : openSearch())}
          >
            <Icon name="search" />
          </button>
          <button
            type="button"
            className="icon-button"
            title="新建自由对话"
            aria-label="新建自由对话"
            onClick={() => props.onCreateSession(null)}
          >
            <Icon name="chatPlus" />
          </button>
          <button
            type="button"
            className="new-session"
            title="新建会话"
            aria-label="新建会话"
            onClick={() => props.onCreateSession(props.selectedWorkspaceId)}
          >
            <Icon name="plus" />
          </button>
        </div>
      </div>
      {searchOpen ? (
        <div className="sidebar-search" id="sidebar-search">
          <label className="session-search">
            <Icon name="search" />
            <input
              ref={searchRef}
              type="search"
              value={query}
              maxLength={SESSION_SEARCH_QUERY_LIMIT}
              aria-label="搜索会话和提问"
              placeholder="搜索会话和提问"
              onChange={(event) => setQuery(event.target.value)}
              // 没输入就离开，这一行就收回去；输入了的留着，列表还筛着，用户得看得到、清得掉。
              onBlur={() => {
                if (!query) setSearchOpen(false);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') closeSearch();
              }}
            />
            {query ? (
              <button
                type="button"
                className="session-search-clear"
                title="清空搜索"
                aria-label="清空搜索"
                // 按下时别让输入框先失焦，清完还能接着打字。
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setQuery('');
                  searchRef.current?.focus();
                }}
              >
                <Icon name="close" />
              </button>
            ) : null}
          </label>
        </div>
      ) : null}
      <div className="session-tree" ref={treeRef}>
        {/* 置顶区排在最上面，不跟着分组方式变；折起来和其他分组一样记在 Host 里。 */}
        {pinned.length > 0 ? (
          <section
            className={`session-group session-group-pinned${collapsed.has(PINNED_KEY) && !query ? ' is-closed' : ''}`}
            key={PINNED_KEY}
          >
            <div
              className="session-group-head"
              onContextMenu={(event) => openGroupMenu(event, {})}
            >
              <button
                className="session-group-toggle"
                type="button"
                aria-expanded={!(collapsed.has(PINNED_KEY) && !query)}
                onClick={() => toggleGroup(PINNED_KEY)}
              >
                <strong>置顶</strong>
                <Icon name="chevron" className="session-group-caret" />
              </button>
            </div>
            <div className="session-group-list">{pinned.map((session) => renderRow(session, true))}</div>
          </section>
        ) : null}
        {navItems.length > 0 ? (
          <section
            className={`session-group session-group-nav${collapsed.has(NAV_KEY) && !query ? ' is-closed' : ''}`}
            key={NAV_KEY}
          >
            <div className="session-group-head">
              <button
                className="session-group-toggle"
                type="button"
                aria-expanded={!(collapsed.has(NAV_KEY) && !query)}
                onClick={() => toggleGroup(NAV_KEY)}
              >
                <strong>导航</strong>
                <Icon name="chevron" className="session-group-caret" />
              </button>
            </div>
            <div className="session-group-list">
              {navItems.map((item) => (
                <div className={`session-row nav-row${item.active ? ' is-active' : ''}`} key={item.key}>
                  <button
                    type="button"
                    className="session-select"
                    title={item.active ? `${item.name} · 现在在这里` : item.name}
                    aria-current={item.active ? 'page' : undefined}
                    onClick={() => props.onOpenPage(item.key)}
                  >
                    <span className="nav-icon">
                      <Icon name={item.icon} />
                    </span>
                    <span className="session-title">{item.name}</span>
                  </button>
                </div>
              ))}
            </div>
          </section>
        ) : null}
        {/* 指挥官组：固定钉在「导航」下面，不跟着分组方式变；组名左边是 logo，组头「+」新建指挥官草稿。 */}
        <section
          className={`session-group session-group-commander${commanderClosed ? ' is-closed' : ''}`}
          key={COMMANDER_KEY}
        >
          <div
            className={`session-group-head${props.draftCommander ? ' is-current' : ''}`}
            onContextMenu={(event) => openGroupMenu(event, { commander: true })}
          >
            <button
              className="session-group-toggle"
              type="button"
              aria-expanded={!commanderClosed}
              onClick={() => toggleGroup(COMMANDER_KEY)}
            >
              <img className="session-group-logo" src={commanderLogo} alt="" />
              <strong>指挥官</strong>
              <Icon name="chevron" className="session-group-caret" />
            </button>
            <button
              className="icon-button is-small session-group-new"
              type="button"
              title="新建指挥官对话"
              aria-label="在 指挥官 中新建对话"
              onClick={() => props.onCreateCommanderSession()}
            >
              <Icon name="plus" />
            </button>
          </div>
          {commanderClosed ? null : (
            <div className="session-group-list">
              {props.draftCommander ? (
                <div className="session-row has-owner is-active is-draft">
                  <button className="session-select" type="button" title="新的指挥官对话（草稿）· 还没发送">
                    <span className="session-lines">
                      <span className="session-line">
                        <span className="session-title">新的指挥官对话</span>
                      </span>
                      <span className="session-owner">草稿 · 还没发送</span>
                    </span>
                  </button>
                </div>
              ) : null}
              {commanderShown.map((session) => renderRow(session))}
              {commanderPage.more > 0 || commanderPage.less > 0 ? (
                <div className="session-group-pager">
                  {commanderPage.more > 0 ? (
                    <button
                      type="button"
                      className="session-group-more"
                      onClick={() => showCount(COMMANDER_KEY, commanderPage.shown + commanderPage.more)}
                    >
                      {commanderPage.hidden > commanderPage.more
                        ? `再显示 ${commanderPage.more} 条（还有 ${commanderPage.hidden} 条）`
                        : `显示剩下 ${commanderPage.more} 条`}
                    </button>
                  ) : null}
                  {commanderPage.less > 0 ? (
                    <button
                      type="button"
                      className="session-group-more"
                      onClick={() => showCount(COMMANDER_KEY, commanderPage.shown - commanderPage.less)}
                    >
                      收起 {commanderPage.less} 条
                    </button>
                  ) : null}
                </div>
              ) : null}
              {commanderSessions.length === 0 && !props.draftCommander ? (
                <p className="empty-group">暂无会话</p>
              ) : null}
            </div>
          )}
        </section>
        {groups.map((group) => {
          const key = group.key;
          const workspaceId = group.workspaceId;
          const isClosed = collapsed.has(key) && !query;
          // 搜索时全部列出；平时只露最近几条，正在看的那条排得再靠后也露出来。
          const limit = GROUP_LIMIT;
          const page = groupPage({
            total: group.sessions.length,
            limit,
            selectedIndex: group.sessions.findIndex((session) => session.id === selectedSessionId),
            wanted: wantedCounts.get(key),
            searching: Boolean(query),
          });
          const shown = group.sessions.slice(0, page.shown);
          return (
            <section className={`session-group${isClosed ? ' is-closed' : ''}`} key={key}>
              <div
                className={`session-group-head${workspaceId !== undefined && props.selectedWorkspaceId === workspaceId ? ' is-current' : ''}`}
                onContextMenu={(event) => openGroupMenu(event, { workspaceId })}
              >
                <button
                  className="session-group-toggle"
                  type="button"
                  aria-expanded={!isClosed}
                  onClick={() => toggleGroup(key)}
                >
                  <strong>{group.name}</strong>
                  <Icon name="chevron" className="session-group-caret" />
                </button>
                {/* 看仓库代码：平时不露，悬停时出现在「+」左边，点它进这个仓库的代码查看页。 */}
                {typeof workspaceId === 'string' && props.onOpenWorkspace ? (
                  <button
                    type="button"
                    className="icon-button is-small session-group-code"
                    title={`查看仓库代码：${group.name}`}
                    aria-label={`查看仓库代码：${group.name}`}
                    onClick={() => props.onOpenWorkspace?.(workspaceId)}
                  >
                    <Icon name="code" />
                  </button>
                ) : null}
                {/* 只有按仓库分组时知道「在哪里」新建；按时间 / 状态分组时用顶部的「+」。 */}
                {workspaceId !== undefined ? (
                  <button
                    className="icon-button is-small session-group-new"
                    type="button"
                    title="新建会话"
                    aria-label={`在 ${group.name} 中新建会话`}
                    onClick={() => props.onCreateSession(workspaceId)}
                  >
                    <Icon name="plus" />
                  </button>
                ) : null}
              </div>
              <div className="session-group-list">
                {shown.map((session) => renderRow(session))}
                {page.more > 0 || page.less > 0 ? (
                  <div className="session-group-pager">
                    {page.more > 0 ? (
                      <button
                        type="button"
                        className="session-group-more"
                        onClick={() => showCount(key, page.shown + page.more)}
                      >
                        {page.hidden > page.more
                          ? `再显示 ${page.more} 条（还有 ${page.hidden} 条）`
                          : `显示剩下 ${page.more} 条`}
                      </button>
                    ) : null}
                    {page.less > 0 ? (
                      <button
                        type="button"
                        className="session-group-more"
                        onClick={() => showCount(key, page.shown - page.less)}
                      >
                        收起 {page.less} 条
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {group.sessions.length === 0 ? <p className="empty-group">暂无会话</p> : null}
              </div>
            </section>
          );
        })}
        {pinned.length === 0 && groups.length === 0 && navItems.length === 0 && commanderSessions.length === 0 && !props.draftCommander ? (
          <p className="no-results">没有匹配的会话</p>
        ) : null}
      </div>
      <div className="sidebar-bottom">
        {props.appUpdateAvailable ? (
          <div className="sidebar-update">
            <button
              type="button"
              className="sidebar-update-main"
              title={`发现${props.appUpdateVersion ? ` v${props.appUpdateVersion}` : '新版本'}，点击进入关于页并自动打包更新；更新后会重启小黑`}
              onClick={props.onAppUpdate}
            >
              <Icon name="update" />
              <strong>{props.appUpdateVersion ? `发现 v${props.appUpdateVersion}` : '发现新版本'}</strong>
              <span>更新并重启</span>
            </button>
            <button
              type="button"
              className="sidebar-update-close"
              title="关闭提示"
              aria-label="关闭更新提示"
              onClick={props.onDismissAppUpdate}
            >
              <Icon name="close" />
            </button>
          </div>
        ) : null}
        <div className="sidebar-footer">
          <div className="sidebar-brand">
            <img src={logoUrl} alt="" />
            <strong>小黑</strong>
            {props.packaged ? null : (
              <span className="sidebar-preview" title="开发时的预览，不是打包好的应用">
                预览
              </span>
            )}
          </div>
          {props.onOpenWeb ? (
            <button
              type="button"
              className={`icon-button${props.webActive ? ' is-on' : ''}`}
              title="浏览器"
              aria-label="打开浏览器"
              aria-current={props.webActive ? 'page' : undefined}
              onClick={props.onOpenWeb}
            >
              <Icon name="globe" />
            </button>
          ) : null}
          <button
            type="button"
            className={`icon-button sidebar-badged${props.memoryActive ? ' is-on' : ''}`}
            title={props.memoryPending > 0 ? `记忆 · 有 ${props.memoryPending} 条更新等你看` : '记忆'}
            aria-label={props.memoryPending > 0 ? `记忆，${props.memoryPending} 条等你看` : '记忆'}
            aria-current={props.memoryActive ? 'page' : undefined}
            onClick={props.onOpenMemory}
          >
            <Icon name="memory" />
            {props.memoryPending > 0 ? <span className="sidebar-badge">{props.memoryPending > 9 ? '9+' : props.memoryPending}</span> : null}
          </button>
          <button
            type="button"
            className={`icon-button${props.scheduleActive ? ' is-on' : ''}`}
            title="定时"
            aria-label="定时"
            aria-current={props.scheduleActive ? 'page' : undefined}
            onClick={props.onOpenSchedule}
          >
            <Icon name="clock" />
          </button>
          <button
            type="button"
            className={`icon-button${props.settingsActive ? ' is-on' : ''}`}
            title="设置"
            aria-label="设置"
            aria-current={props.settingsActive ? 'page' : undefined}
            onClick={props.onOpenSettings}
          >
            <Icon name="settings" />
          </button>
        </div>
      </div>
      {/* 菜单挂到 body 上：会话列表是滚动容器，放在行里会被裁掉。 */}
      {menu && menuSession ? (
        <SessionMenu
          x={menu.x}
          y={menu.y}
          anchor={menu.anchor}
          scroller={treeRef}
          items={menuItems(menuSession)}
          onClose={() => setMenu(null)}
        />
      ) : null}
      {groupMenu ? (
        <SessionMenu
          x={groupMenu.x}
          y={groupMenu.y}
          anchor={null}
          scroller={treeRef}
          label="分组操作"
          items={groupMenuItems(groupMenu)}
          onClose={() => setGroupMenu(null)}
        />
      ) : null}
    </aside>
  );
}

type SessionRowProps = {
  session: SessionView;
  /** 所在的仓库名（自由对话是「自由对话」）。给了就占两行：标题在上，它在下。 */
  owner?: string;
  /**
   * 搜索时在提问记录里命中了：第二行改显命中的那句话，比仓库名更能说明这条为什么被列出来。
   * 仓库名和更新时间都还在悬停提示里。
   */
  hit?: SessionSearchHit;
  /** 当前的搜索词，用来把片段里命中的部分标出来。 */
  query?: string;
  active: boolean;
  mark?: RunMark;
  done?: DoneMark;
  editing: boolean;
  /** 这一行的菜单正开着。 */
  menuOpen: boolean;
  onSelect(): void;
  onStartRename(): void;
  onRename(title: string): void;
  onCancelRename(): void;
  onOpenMenu(at: { anchor: HTMLElement | null; x: number; y: number }): void;
  onCloseMenu(): void;
};

function SessionRow(props: SessionRowProps) {
  const { session, mark, done } = props;
  const live = Boolean(mark);
  const liveLabel = mark === 'waiting' ? '等你确认' : '正在运行';
  // 可能隔了一夜才重新打开应用，不说「刚做完」。
  const doneLabel = done?.label ?? (done?.kind === 'failed' ? '这轮没成功，点开看看原因' : '做完了，点开看看');
  /** 上次那一轮没跑完就退出了（应用被关掉、Host 崩了）：小黑重启后要靠这个标识把话说清楚。 */
  const interrupted = !live && !done && Boolean(session.interruptedAt);
  const interruptedLabel = '上次的任务被中断了，点开看看';
  /** 悬停提示里的状态：跑着 > 做完没看 > 上次被中断 > 更新时间。 */
  const tail = live
    ? liveLabel
    : done
      ? `${doneLabel} · ${fullTime(new Date(done.at).toISOString())}`
      : interrupted
        ? interruptedLabel
        : `更新于 ${fullTime(session.updatedAt)}`;
  /** 有仓库名或命中片段时占两行：标题在上，它在下面。 */
  const twoLines = Boolean(props.owner || props.hit);
  const hitLabel = props.hit ? `提问里找到 ${props.hit.count} 处：${props.hit.snippet}` : undefined;
  return (
    <div
      className={`session-row${twoLines ? ' has-owner' : ''}${props.active ? ' is-active' : ''}${props.editing ? ' is-editing' : ''}${props.menuOpen ? ' is-menu-open' : ''}`}
      onContextMenu={(event) => {
        // 右键就地弹菜单，不用先把鼠标挪到「…」上。改名的时候留给输入框自己的菜单。
        if (props.editing) return;
        event.preventDefault();
        props.onOpenMenu({ anchor: null, x: event.clientX, y: event.clientY });
      }}
    >
      {props.editing ? (
        <TitleEditor initial={session.title} onCommit={props.onRename} onCancel={props.onCancelRename} />
      ) : (
        <>
          <button
            className="session-select"
            type="button"
            title={`${session.title}\n${props.owner ? `${props.owner} · ` : ''}${tail} · 双击改名 · 右键更多操作${hitLabel ? `\n${hitLabel}` : ''}`}
            onClick={props.onSelect}
            onDoubleClick={props.onStartRename}
          >
            <span className="session-lines">
              <span className="session-line">
                {session.forkedFrom ? (
                  <span
                    className="session-fork"
                    title={`分叉自《${session.forkedFrom.title}》`}
                    aria-label={`分叉自《${session.forkedFrom.title}》`}
                  >
                    <Icon name="gitBranch" />
                  </span>
                ) : null}
                <span className="session-title">{session.title}</span>
              </span>
              {props.hit ? (
                <span className="session-owner session-hit" title={hitLabel}>
                  <MatchSnippet text={props.hit.snippet} query={props.query ?? ''} />
                </span>
              ) : props.owner ? (
                <span className="session-owner">{props.owner}</span>
              ) : null}
            </span>
          </button>
          {/* 行尾只放状态，不显时间（时间在悬停提示里）；悬停时让位给「…」。 */}
          {live ? (
            <i className={`session-live${mark === 'waiting' ? ' is-waiting' : ''}`} role="img" aria-label={liveLabel} />
          ) : done ? (
            <span className={`session-done${done.kind === 'failed' ? ' is-failed' : ''}`} role="img" aria-label={doneLabel}>
              <Icon name={done.kind === 'failed' ? 'alert' : 'check'} />
            </span>
          ) : interrupted ? (
            <span className="session-interrupted" role="img" aria-label={interruptedLabel}>
              <Icon name="alert" />
            </span>
          ) : null}
          <button
            className="icon-button is-small session-action session-more"
            type="button"
            title="更多操作"
            aria-label={`更多操作：${session.title}`}
            aria-haspopup="menu"
            aria-expanded={props.menuOpen}
            onClick={(event) => {
              if (props.menuOpen) {
                props.onCloseMenu();
                return;
              }
              const rect = event.currentTarget.getBoundingClientRect();
              // 从按钮的右下角往右、往下展开。
              props.onOpenMenu({ anchor: event.currentTarget, x: rect.right + 4, y: rect.bottom + 4 });
            }}
          >
            <Icon name="more" />
          </button>
        </>
      )}
    </div>
  );
}

/** 命中的提问片段：把搜索到的词标出来。片段是 Host 截好的，这里只负责高亮。 */
function MatchSnippet(props: { text: string; query: string }) {
  const needle = props.query.trim().toLocaleLowerCase();
  const at = needle ? props.text.toLocaleLowerCase().indexOf(needle) : -1;
  if (at < 0) return <>{props.text}</>;
  return (
    <>
      {props.text.slice(0, at)}
      <mark>{props.text.slice(at, at + needle.length)}</mark>
      {props.text.slice(at + needle.length)}
    </>
  );
}

/**
 * 一行会话的操作菜单。渲染到 body 上：会话列表是滚动容器，放在行里会被裁掉。
 * 靠近窗口边缘时往回收，不让菜单跑出屏幕。
 */
function SessionMenu(props: {
  /** 菜单左上角想放哪儿：从这儿往右下展开（点「…」是按钮的右下方，右键是鼠标位置）。 */
  x: number;
  y: number;
  /** 开菜单的那个按钮：点它不算点外面，交给按钮自己开关。 */
  anchor: HTMLElement | null;
  /** 会话列表那一层。它一滚，菜单就跟不准位置了，收起来。 */
  scroller: RefObject<HTMLDivElement | null>;
  items: MenuEntry[];
  /** 读屏念的菜单名，默认是会话操作。 */
  label?: string;
  onClose(): void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  /** 展开着的子菜单（「分组方式」所在的那个父项）。 */
  const [openSub, setOpenSub] = useState<string | null>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  /** 量出实际尺寸前先藏起来，不然会在原位闪一下。 */
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const { x, y, anchor, onClose, scroller } = props;

  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element) return;
    const { width, height } = element.getBoundingClientRect();
    const gap = 8;
    // 默认往右下展开；右边 / 下边放不下就翻到另一边，不让菜单跑出窗口。
    const left = x + width + gap > window.innerWidth ? x - width - gap : x;
    const top = y + height + gap > window.innerHeight ? y - height - gap : y;
    setAt({
      left: Math.max(gap, Math.min(left, window.innerWidth - width - gap)),
      top: Math.max(gap, Math.min(top, window.innerHeight - height - gap)),
    });
  }, [x, y]);

  // 打开就把焦点放进菜单：右键或键盘开的也能直接上下键走。单选菜单停在选中的那条上。
  useEffect(() => {
    const menu = menuRef.current;
    const target =
      menu?.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled)') ??
      menu?.querySelector<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)');
    target?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    function onPointerDown(event: PointerEvent) {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || anchor?.contains(target)) return;
      onClose();
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        // 关掉后把焦点还给开菜单的那个按钮，不然焦点会掉到 body 上。
        if (anchor?.isConnected) anchor.focus();
      }
    }
    // 窗口一动（或会话列表自己棱了一下），菜单位置就不准了，直接收起来比飘在别处好。
    // 只盯会话列表的滚动：右边会话区自动滚到底也算 scroll，盯 document 会把刚开的菜单误关掉。
    const bail = () => onClose();
    const list = scroller.current;
    document.addEventListener('pointerdown', onPointerDown, true);
    list?.addEventListener('scroll', bail, { passive: true });
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', bail);
    window.addEventListener('blur', bail);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      list?.removeEventListener('scroll', bail);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', bail);
      window.removeEventListener('blur', bail);
    };
  }, [anchor, onClose, scroller]);

  /** 上下键在菜单里走，到家门口停住。 */
  function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)') ?? [])];
    if (items.length === 0) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === 'ArrowUp' ? -1 : 1;
    const index = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : (current + step + items.length) % items.length;
    items[index]?.focus();
  }

  return createPortal(
    <div
      ref={menuRef}
      className="session-menu"
      role="menu"
      aria-label={props.label ?? '会话操作'}
      style={{ left: at?.left ?? x, top: at?.top ?? y, visibility: at ? 'visible' : 'hidden' }}
      onKeyDown={onMenuKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      {props.items.map((item) =>
        item.children ? (
          <div
            key={item.key}
            className="session-menu-group"
            onMouseEnter={() => setOpenSub(item.key)}
            // 移到别的项上时，那个项会接手；移出菜单就收起来。
            onMouseLeave={() => setOpenSub((current) => (current === item.key ? null : current))}
          >
            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={openSub === item.key}
              className={`session-menu-item${openSub === item.key ? ' is-open' : ''}`}
              disabled={item.disabled}
              title={item.hint}
              onClick={() => setOpenSub((current) => (current === item.key ? null : item.key))}
              onKeyDown={(event) => {
                // 右方向键进子菜单；子菜单要等这一帧渲染完才在 DOM 里。
                if (event.key !== 'ArrowRight') return;
                event.preventDefault();
                event.stopPropagation();
                setOpenSub(item.key);
                requestAnimationFrame(() => {
                  submenuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
                });
              }}
            >
              {item.icon ? <Icon name={item.icon} /> : <span className="session-menu-spacer" aria-hidden="true" />}
              <span>{item.label}</span>
              <Icon name="chevronRight" className="session-menu-caret" />
            </button>
            {openSub === item.key ? (
              <div ref={submenuRef} className="session-menu is-submenu" role="menu" aria-label={item.label}>
                {item.children.map((child) => (
                  <button
                    key={child.key}
                    type="button"
                    role={child.checked === undefined ? 'menuitem' : 'menuitemradio'}
                    aria-checked={child.checked}
                    className="session-menu-item"
                    disabled={child.disabled}
                    title={child.hint}
                    onKeyDown={(event) => {
                      // 左方向键退回父项。
                      if (event.key !== 'ArrowLeft') return;
                      event.preventDefault();
                      event.stopPropagation();
                      setOpenSub(null);
                      submenuRef.current?.closest('.session-menu-group')?.querySelector('button')?.focus();
                    }}
                    onClick={() => {
                      onClose();
                      child.run?.();
                    }}
                  >
                    {child.icon ? <Icon name={child.icon} /> : <span className="session-menu-spacer" aria-hidden="true" />}
                    <span>{child.label}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          <button
            key={item.key}
            type="button"
            role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={item.checked}
            className={`session-menu-item${item.danger ? ' is-danger' : ''}`}
            disabled={item.disabled}
            title={item.hint}
            onClick={() => {
              // 先收菜单再动手：删除会弹确认框，菜单留在后面很怪。
              onClose();
              item.run?.();
            }}
          >
            {item.icon ? <Icon name={item.icon} /> : <span className="session-menu-spacer" aria-hidden="true" />}
            <span>{item.label}</span>
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}

/** 行内改名：Enter 或点别处保存，Esc 放弃。没改或者删空了也算放弃。 */
function TitleEditor(props: { initial: string; onCommit(title: string): void; onCancel(): void }) {
  const [value, setValue] = useState(props.initial);
  const inputRef = useRef<HTMLInputElement>(null);
  // Enter 保存后输入框卸载还会触发一次 blur，只认第一次。
  const doneRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  function finish(save: boolean) {
    if (doneRef.current) return;
    doneRef.current = true;
    const title = value.replace(/\s+/g, ' ').trim();
    if (save && title && title !== props.initial) props.onCommit(title);
    else props.onCancel();
  }

  return (
    <input
      ref={inputRef}
      className="session-rename"
      value={value}
      maxLength={TITLE_LIMIT}
      aria-label="会话标题"
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          finish(true);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          finish(false);
        }
      }}
    />
  );
}

/** 导航组里的一行：名字、图标和是不是正在看的页面。 */
type PageNavItem = { key: string; name: string; icon: IconName; active: boolean };

/**
 * 导航组的条目：这次运行里最近打开过的页面，按最近进入时间倒序，最多 NAV_LIMIT 条。
 * 仓库已经不在 workspaces 里的不列；搜索时按名字筛。
 */
function makeNavItems(
  visits: PageVisit[],
  workspaces: WorkspaceView[],
  labels: ReadonlyMap<string, string>,
  activePage: string | null,
  query: string,
): PageNavItem[] {
  const items: PageNavItem[] = [];
  for (const visit of [...visits].sort((a, b) => b.at - a.at)) {
    let name: string;
    let icon: IconName;
    if (visit.key.startsWith(PREVIEW_KEY_PREFIX)) {
      const id = visit.key.slice(PREVIEW_KEY_PREFIX.length);
      if (!workspaces.some((workspace) => workspace.id === id)) continue;
      name = labels.get(id) ?? '未知仓库';
      icon = 'code';
    } else {
      const known = PAGE_NAMES[visit.key];
      if (!known) continue;
      name = known.name;
      icon = known.icon;
    }
    if (query && !name.toLocaleLowerCase().includes(query)) continue;
    items.push({ key: visit.key, name, icon, active: visit.key === activePage });
    if (items.length >= NAV_LIMIT) break;
  }
  return items;
}

function makeGroups(
  workspaces: WorkspaceView[],
  sessions: SessionView[],
  query: string,
  keep: (session: SessionView) => boolean,
  groupBy: SidebarGroupBy,
  statusOf: (session: SessionView) => SessionStatus,
  /** 提问记录里命中的会话。标题命中之外，这些也列出来。 */
  questionHits: ReadonlyMap<string, SessionSearchHit>,
): { pinned: SessionView[]; groups: SessionGroup[] } {
  const normalized = query.trim().toLocaleLowerCase();
  // 归档的会话只在设置页里看，侧栏连搜索都不列出来。
  const listed = sessions.filter(
    (session) => !session.archivedAt && (keep(session) || !isUnusedSession(session)),
  );
  const filtered = normalized
    ? listed.filter(
        (session) =>
          session.title.toLocaleLowerCase().includes(normalized) || questionHits.has(session.id),
      )
    : listed;
  // 置顶的从各分组里拎出来单独一组，排在所有分组上面。
  const pinned = pinnedOrder(filtered.filter((session) => Boolean(session.pinnedAt)));
  const rest = filtered.filter((session) => !session.pinnedAt);
  // 定时任务开出来的会话单独成一组，和仓库组、自由对话组一样跟着组里最新一条会话的时间排位置；没有就不出这一组。
  // 和各分组一样只列自由对话和还在的仓库里的会话。
  const known = new Set(workspaces.map((workspace) => workspace.id));
  const scheduled = rest
    .filter((session) => isScheduledRun(session) && (session.workspaceId === null || known.has(session.workspaceId)))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const groups = groupSessions(
    workspaces,
    rest.filter((session) => !isScheduledRun(session)),
    scheduled.length > 0 ? { key: SCHEDULE_KEY, name: SCHEDULE_NAME, sessions: scheduled } : undefined,
    groupBy,
    statusOf,
    Boolean(normalized),
  );
  return { pinned, groups };
}

/**
 * 置顶、归档和定时任务运行以外的会话按分组方式分组。
 * 按仓库：每个仓库一组，最近有提问的排最上面，自由对话和定时任务也按这个规则参与排序、一条会话都没有时垄底；
 * 空仓库也留着（好在里面新建），搜索时才藏。
 * 按时间 / 状态：空的组不显示。和按仓库一样，只列自由对话和还在的仓库里的会话，切换分组不会多出或少掉会话；
 * 定时任务组没有「组活跃度」可比，单独排在前面。
 */
function groupSessions(
  workspaces: WorkspaceView[],
  sessions: SessionView[],
  /** 「定时任务」组；一条定时会话都没有时不给。 */
  scheduled: SessionGroup | undefined,
  groupBy: SidebarGroupBy,
  statusOf: (session: SessionView) => SessionStatus,
  searching: boolean,
): SessionGroup[] {
  if (groupBy === 'workspace') {
    // 最近有提问的排最上面：位置看组里最近一条会话的更新时间（提问就会让它变新），
    // 还没有会话的仓库按加入时间算，刚加的不会沉在底下；时间一样时保持 Host 给的顺序。
    // 重名的仓库靠父目录区分，组名用 workspaceLabels 给的名字。
    const labels = workspaceLabels(workspaces);
    const entries: { at: string; group: SessionGroup }[] = workspaces.map((workspace) => {
      const own = sessions.filter((session) => session.workspaceId === workspace.id);
      return {
        at: latestUpdatedAt(own) || workspace.lastOpenedAt,
        group: {
          key: workspace.id,
          name: labels.get(workspace.id) ?? workspace.name,
          workspaceId: workspace.id,
          sessions: own,
        },
      };
    });
    // 定时任务组和自由对话一样：位置跟着组里最近一条会话走，刚聊过就挪到最上面。
    if (scheduled) entries.push({ at: latestUpdatedAt(scheduled.sessions), group: scheduled });
    // 自由对话不是仓库，位置照样跟着里面最近一条会话走：刚聊过就挪到最上面。
    // 它没有「加入时间」，一条会话都没有时排在最后。
    const general = sessions.filter((session) => session.workspaceId === null);
    entries.push({
      at: latestUpdatedAt(general),
      group: { key: GENERAL_KEY, name: GENERAL_NAME, workspaceId: null, sessions: general },
    });
    const groups = entries.sort((a, b) => b.at.localeCompare(a.at)).map((entry) => entry.group);
    return searching ? groups.filter((group) => group.sessions.length > 0) : groups;
  }
  const known = new Set(workspaces.map((workspace) => workspace.id));
  const listed = sessions.filter((session) => session.workspaceId === null || known.has(session.workspaceId));
  if (groupBy === 'status') {
    const statusGroups = STATUS_GROUPS.map(({ status, name }) => ({
      key: `status:${status}`,
      name,
      sessions: listed.filter((session) => statusOf(session) === status),
    })).filter((group) => group.sessions.length > 0);
    return scheduled ? [scheduled, ...statusGroups] : statusGroups;
  }
  // 按时间：先按更新时间从新到旧排，分组也就跟着从今天往前排，「更早」垄底。
  const now = new Date();
  const groups = new Map<string, SessionGroup>();
  for (const session of listed.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    const day = dayGroup(session.updatedAt, now);
    const key = `date:${day.key}`;
    const group = groups.get(key) ?? { key, name: day.label, sessions: [] };
    group.sessions.push(session);
    groups.set(key, group);
  }
  const dateGroups = [...groups.values()];
  return scheduled ? [scheduled, ...dateGroups] : dateGroups;
}

/** 一组会话里最新的更新时间，一条都没有时是空串。每次提问都会把会话的 updatedAt 顶到最新，组也就跟着挪到最上面。 */
function latestUpdatedAt(sessions: SessionView[]): string {
  return sessions.reduce((latest, session) => (session.updatedAt > latest ? session.updatedAt : latest), '');
}

/** 置顶区的顺序：后置顶的在上。改会话、发消息都不会让它们换位置。 */
function pinnedOrder(sessions: SessionView[]): SessionView[] {
  return sessions.slice().sort((a, b) => (b.pinnedAt ?? '').localeCompare(a.pinnedAt ?? ''));
}
