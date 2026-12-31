import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type {
  ContextBreakdownView,
  ContextPartKey,
  GitStatusView,
  McpContextItem,
  ScopeContextView,
  SkillView,
  TimelineItem,
  WorkspaceView,
} from '../../../src/desktop/protocol.ts';
import { loadScopeContext } from './api.ts';
import { compactNumber } from './format.ts';
import { Icon } from './Icon.tsx';

/** skill 默认列这么多条，其余点「还有 N 个」再展开。 */
const COLLAPSED_ROWS = 8;
/** 和 context-panel.css 里的窄窗口断点是同一个数：窄于 1280 时右侧栏改成浮层。 */
const NARROW_QUERY = '(max-width: 1279px)';
/** 工具跑完往往一串一串地来，等这么久没有新的再读一次 git。 */
const REFRESH_DELAY_MS = 800;

/**
 * 右侧栏开关。有会话时宽窗口默认打开、占一列；窄窗口默认收起、打开是浮层。
 * 两种宽度各记各的：窄窗口里关掉浮层，拉宽之后不该连带把常驻的那列也关掉。
 *
 * 还没建会话（新会话）时右栏没有会话可讲，一律不出现；开关也不记状态，
 * 免得在新会话里点了没反应、等到发出第一句时又莫名和上次不一致。
 */
export function usePanelToggle(hasSession: boolean): { open: boolean; toggle: () => void } {
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW_QUERY).matches);
  const [wideOpen, setWideOpen] = useState(true);
  const [narrowOpen, setNarrowOpen] = useState(false);
  useEffect(() => {
    const query = window.matchMedia(NARROW_QUERY);
    const update = () => setNarrow(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  const toggle = useCallback(() => {
    if (!hasSession) return;
    if (narrow) setNarrowOpen((value) => !value);
    else setWideOpen((value) => !value);
  }, [narrow, hasSession]);
  return { open: hasSession && (narrow ? narrowOpen : wideOpen), toggle };
}

/**
 * 右侧栏的数据。换空间时重拉；窗口回到前台时重拉（可能在别处提交、切了分支）；
 * 调用方在工具跑完、一轮结束时调 refresh，变更列表跟着 Agent 改文件刷新。
 */
export function useScopeContext(
  workspaceId: string | null,
  enabled: boolean,
  /** 当前打开的会话：右栏的上下文窗口按这个会话自己的模型算。 */
  sessionId?: string | null,
): { context: ScopeContextView | null; error: string; refresh: () => void } {
  const [context, setContext] = useState<ScopeContextView | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const shownFor = useRef<string | null | undefined>(undefined);

  const refresh = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setTick((value) => value + 1), REFRESH_DELAY_MS);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    const onFocus = () => setTick((value) => value + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    // 换了空间先清掉上一个的，别拿 A 仓库的分支当 B 的显示；同一个空间里刷新就接着显示旧的。
    if (shownFor.current !== workspaceId) {
      shownFor.current = workspaceId;
      setContext(null);
      setError('');
    }
    let current = true;
    loadScopeContext(workspaceId, sessionId).then(
      (next) => {
        if (!current) return;
        setContext(next);
        setError('');
      },
      (caught: unknown) => {
        if (current) setError(caught instanceof Error ? caught.message : String(caught));
      },
    );
    return () => {
      current = false;
    };
  }, [workspaceId, sessionId, enabled, tick]);

  return { context, error, refresh };
}

/** 最后一次有效回复的上下文用量。null 是还没有回复；compacted 是压缩之后还没有新的回复，数不准。 */
export type ContextUsage = { tokens: number; cacheRead: number } | 'compacted' | null;

/**
 * 从时间线末尾往前找最后一次有效回复的用量，规则和 pi 的 getContextUsage 一致：
 * 停止、出错的回复不算；中间隔着压缩提示就说明那次用量是压缩前的，不能再用。
 * 时间线里不带 tone 的提示只有压缩一种（views.ts 的 compactionNotice），出错提示带 tone: 'error'。
 */
export function lastContextUsage(items: readonly TimelineItem[]): ContextUsage {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.kind === 'notice' && item.tone !== 'error') return 'compacted';
    if (item.kind !== 'assistant' || item.state === 'streaming') continue;
    if (item.state === 'error' || item.stopReason === 'aborted') continue;
    const tokens = item.usage?.contextTokens ?? 0;
    if (tokens > 0) return { tokens, cacheRead: item.usage?.cacheRead ?? 0 };
  }
  return null;
}

type ContextPanelProps = {
  open: boolean;
  /** 排在最上面的一张卡片（小黑的形象）。不传就没有。 */
  top?: ReactNode;
  /** 当前空间；undefined 是自由对话。 */
  workspace: WorkspaceView | undefined;
  /** 还没拉回来时为 null。 */
  context: ScopeContextView | null;
  /** 拉取失败的原因；成功后清空。 */
  error: string;
  usage: ContextUsage;
  /** 手动压缩当前会话。没有打开的会话时不传，就不显示按钮。 */
  onCompact?: () => void;
  /** 这个会话正在跑，或者同时在跑的到了上限：按钮灰掉，说明原因。 */
  compactBlocked?: string;
  /** 打开这个仓库的代码预览页。不传就不显示按钮。 */
  onOpenPreview?: (workspace: WorkspaceView) => void;
  /** 点「+N −M」：在预览页里看未提交的改动。不传就只是一行文字。 */
  onOpenChanges?: (workspace: WorkspaceView) => void;
  /** 点某个分项：打开「上下文详情」看原文。不传就只是数字。 */
  onOpenPart?: (part: ContextPartKey) => void;
  /** 点某个 skill：打开它的 SKILL.md。不传就只是几行字。 */
  onOpenSkill?: (skill: SkillView) => void;
};

export function ContextPanel(props: ContextPanelProps) {
  const { workspace, context } = props;
  return (
    // 收起时只是宽度变 0，里面的按钮还在：inert 让它们不能被 Tab 到、也不被读屏读出来。
    <aside className="context-panel" aria-label="当前会话" inert={!props.open}>
      <div className="context-panel-scroll">
        {props.top}
        <section className="ctx-card">
          {workspace ? (
            <>
              <div className="ctx-place">
                <Icon name="folder" />
                <strong title={workspace.name}>{workspace.name}</strong>
                {props.onOpenPreview ? (
                  <button
                    type="button"
                    className="icon-button is-small"
                    title="预览仓库代码"
                    aria-label="预览仓库代码"
                    onClick={() => props.onOpenPreview?.(workspace)}
                  >
                    <Icon name="code" />
                  </button>
                ) : null}
              </div>
              <p className="ctx-path" title={workspace.path}>{shortPath(workspace.path)}</p>
              <BranchRow git={context?.git ?? null} />
              <ChangesRow
                git={context?.git ?? null}
                {...(props.onOpenChanges ? { onOpen: () => props.onOpenChanges?.(workspace) } : {})}
              />
            </>
          ) : (
            <>
              <div className="ctx-place">
                <Icon name="chat" />
                <strong>自由对话</strong>
              </div>
              <p className="ctx-note">不读写本地文件，可以联网搜索和操作浏览器。</p>
            </>
          )}
          {props.error ? <p className="ctx-note is-error">{props.error}</p> : null}
        </section>

        <UsageCard
          usage={props.usage}
          contextWindow={context?.contextWindow ?? null}
          breakdown={context?.breakdown ?? null}
          onCompact={props.onCompact}
          compactBlocked={props.compactBlocked}
          {...(props.onOpenPart ? { onOpenPart: props.onOpenPart } : {})}
        >
          <ResourcesFold
            tools={context?.tools}
            skills={context?.skills}
            mcp={context?.mcp}
            hasWorkspace={Boolean(workspace)}
            loaded={Boolean(context)}
            {...(props.onOpenSkill ? { onOpenSkill: props.onOpenSkill } : {})}
          />
        </UsageCard>
      </div>
    </aside>
  );
}

function BranchRow({ git }: { git: GitStatusView | null }) {
  // 还没读回来时不占位，读回来再出现，免得先闪一下「不是仓库」。
  if (!git) return null;
  if (!git.ok) return <p className="ctx-note">{git.error}</p>;
  const sync = branchSync(git);
  return (
    <div className="ctx-branch">
      <Icon name="gitBranch" />
      {git.branch ? <code title={git.branch}>{git.branch}</code> : <code>HEAD 分离{git.head ? ` · ${git.head}` : ''}</code>}
      {sync ? (
        <span className={`ctx-branch-sync${git.ahead > 0 || git.behind > 0 ? ' is-ahead' : ''}`} title={sync.title}>
          {sync.text}
        </span>
      ) : null}
    </div>
  );
}

function branchSync(git: Extract<GitStatusView, { ok: true }>): { text: string; title: string } | null {
  if (!git.branch) return null;
  if (!git.upstream) return { text: '没有关联远端', title: '这个分支还没设置 upstream' };
  const parts = [git.ahead > 0 ? `↑${git.ahead}` : '', git.behind > 0 ? `↓${git.behind}` : ''].filter(Boolean);
  const title = `比 ${git.upstream} 多 ${git.ahead} 个、少 ${git.behind} 个提交`;
  // upstream 名通常和分支名几乎一样长，已同步时不再往行内重复写，放进悬停提示里。
  if (parts.length === 0) return { text: '已同步', title: `与 ${git.upstream} 同步` };
  if (git.behind === 0) return { text: `${parts[0]} 未推送`, title };
  if (git.ahead === 0) return { text: `${parts[0]} 待拉取`, title };
  return { text: parts.join(' '), title };
}

/** 固定部分的分项，顺序就是条上和列表里的顺序。tone 对应 context-panel.css 里的颜色。 */
const FIXED_PARTS = [
  { part: 'systemPrompt', tone: 'system', label: '系统提示词', hint: '小黑的工作说明、回答风格和工作目录，以及项目里的 AGENTS.md' },
  { part: 'tools', tone: 'tools', label: 'Tools', hint: '小黑内置工具的名字、说明和参数定义' },
  { part: 'mcp', tone: 'mcp', label: 'MCP', hint: 'MCP 服务的工具定义，加上按需加载用的 tool_search；设成按需搜索的服务，工具加载前不占' },
  { part: 'skills', tone: 'skills', label: 'Skills', hint: 'skill 的名字、说明和路径清单；正文用到时才读，算在对话消息里' },
  { part: 'memory', tone: 'memory', label: '记忆', hint: '会话开始时冻结的性格心情、全局记忆、仓库记忆摘要和使用规则' },
] as const satisfies readonly { part: Exclude<ContextPartKey, 'messages'>; tone: string; label: string; hint: string }[];

export type ContextPart = { part: ContextPartKey; tone: string; label: string; hint: string; tokens: number };

/**
 * 总数是最后一次回复的实际用量，固定部分是服务端的估算，剩下的算对话消息。
 * 估算比实际还多时（比如会话中途换了分词差别大的模型），把固定部分等比压到总数以内。
 * 为 0 的分项不列（自由对话没有 skill、老会话没有记忆），对话消息总是列出来。
 */
export function contextParts(tokens: number, breakdown: ContextBreakdownView): ContextPart[] {
  const fixed = FIXED_PARTS.reduce((sum, part) => sum + breakdown[part.part], 0);
  const scale = fixed > tokens ? tokens / fixed : 1;
  const parts: ContextPart[] = FIXED_PARTS.map((part) => ({ ...part, tokens: Math.round(breakdown[part.part] * scale) }));
  const messages = Math.max(0, tokens - parts.reduce((sum, part) => sum + part.tokens, 0));
  return [
    ...parts.filter((part) => part.tokens > 0),
    { part: 'messages', tone: 'messages', label: '对话消息', hint: '提问、回复和工具结果；压缩过就是摘要加最近的原文', tokens: messages },
  ];
}

export function UsageCard({
  usage,
  contextWindow,
  breakdown,
  onCompact,
  compactBlocked,
  onOpenPart,
  /** 指挥官右栏这种窄位置：只留占比、分段条和压缩按钮，不列分项明细。 */
  compact = false,
  children,
}: {
  usage: ContextUsage;
  contextWindow: number | null;
  /** 老会话的记录里没有系统提示词时为 null，只显示总数。 */
  breakdown: ContextBreakdownView | null;
  onCompact?: () => void;
  compactBlocked?: string;
  onOpenPart?: (part: ContextPartKey) => void;
  compact?: boolean;
  /** 卡片底部的折叠区，还没有用量时也显示。 */
  children?: ReactNode;
}) {
  const known = usage && usage !== 'compacted' && contextWindow ? usage : null;
  const parts = known && breakdown ? contextParts(known.tokens, breakdown) : [];
  return (
    <section className="ctx-card">
      <h2 className="ctx-head">上下文</h2>
      {known && contextWindow ? (
        <div>
          <div
            className="ctx-usage-line"
            title={`共 ${known.tokens.toLocaleString()} token，其中缓存命中 ${known.cacheRead.toLocaleString()}。总数是模型返回的实际用量，分项是估算的`}
          >
            <strong>{percent(known.tokens, contextWindow)}</strong>
            <span>已用</span>
            <span className="ctx-usage-total">
              {compactNumber(known.tokens)} / {compactNumber(contextWindow)}
            </span>
          </div>
          <div className="ctx-bar" aria-hidden="true">
            {parts.length > 0 ? (
              parts
                .filter((part) => part.tokens > 0)
                .map((part) => <i key={part.tone} className={`is-${part.tone}`} style={{ width: share(part.tokens, contextWindow) }} />)
            ) : (
              <i className="is-messages" style={{ width: share(known.tokens, contextWindow) }} />
            )}
          </div>
          {!compact && parts.length > 0 ? (
            <ul className="ctx-parts">
              {parts.map((part) =>
                onOpenPart ? (
                  <li key={part.part}>
                    <button
                      type="button"
                      className="ctx-part"
                      title={`${part.hint}。点开看原文`}
                      onClick={() => onOpenPart(part.part)}
                    >
                      <i className={`is-${part.tone}`} />
                      <span>{part.label}</span>
                      <b>{compactNumber(part.tokens)}</b>
                      <b>{exactPercent(part.tokens, contextWindow)}</b>
                    </button>
                  </li>
                ) : (
                  <li key={part.part} className="ctx-part is-static" title={part.hint}>
                    <i className={`is-${part.tone}`} />
                    <span>{part.label}</span>
                    <b>{compactNumber(part.tokens)}</b>
                    <b>{exactPercent(part.tokens, contextWindow)}</b>
                  </li>
                ),
              )}
            </ul>
          ) : null}
          {/* 没有用量或刚压过时不显示：pi 也会拒（对话太短、已经压缩过）。 */}
          {onCompact ? (
            <button
              type="button"
              className="ctx-compact"
              disabled={Boolean(compactBlocked)}
              title={compactBlocked || '把之前的对话整理成摘要，保留最近的原文。之后每轮发的上下文会少很多'}
              onClick={onCompact}
            >
              压缩上下文
            </button>
          ) : null}
        </div>
      ) : (
        <p className="ctx-empty">
          {usage === 'compacted' ? '刚把之前的对话整理成摘要，下一次回复后更新用量。' : '还没有回复，回复后显示占用了多少上下文。'}
        </p>
      )}
      {children}
    </section>
  );
}

/**
 * 变更汇总：跟分支挤在同一张卡片里，一行 +N −M，和 `git diff HEAD --numstat` 的合计对得上。
 * 点它进预览页的「变更」逐个文件对比；没有改动就连这一行也不占位。
 */
function ChangesRow({ git, onOpen }: { git: GitStatusView | null; onOpen?: () => void }) {
  if (!git?.ok || git.totalFiles === 0) return null;
  const added = git.added.toLocaleString();
  const deleted = git.deleted.toLocaleString();
  const summary = `${git.totalFiles} 个文件有未提交的改动：+${added} −${deleted} 行`;
  const content = (
    <>
      <Icon name="fileDiff" />
      {git.added > 0 || git.deleted > 0 ? (
        <>
          {git.added > 0 ? <span className="ctx-add">+{added}</span> : null}
          {git.deleted > 0 ? <span className="ctx-del">−{deleted}</span> : null}
        </>
      ) : (
        // 只有新文件、二进制或新目录时 git 不给行数，退回报个数。
        <span className="ctx-changes-count">{git.totalFiles} 个文件</span>
      )}
    </>
  );
  if (!onOpen) {
    return (
      <div className="ctx-changes" title={summary}>
        {content}
      </div>
    );
  }
  return (
    <button type="button" className="ctx-changes is-link" title={`${summary}。点击逐个文件对比`} onClick={onOpen}>
      {content}
      <span className="ctx-changes-go">查看改动</span>
    </button>
  );
}

/**
 * 上下文卡片底部的折叠区：实际加载的工具、MCP 和 skill 各占一行，默认收起。
 * 顺序和上面的分项一致；三份都是「这一问实际带上了什么」，所以同在这张卡里。
 * 右栏不卸载，换会话时展开状态保留。
 */
function ResourcesFold({
  tools,
  skills,
  mcp,
  hasWorkspace,
  loaded,
  onOpenSkill,
}: {
  tools: string[] | null | undefined;
  skills: SkillView[] | null | undefined;
  mcp: McpContextItem[] | undefined;
  hasWorkspace: boolean;
  loaded: boolean;
  /** 点一行 skill：在预览页里打开它的 SKILL.md。不传就只是几行字。 */
  onOpenSkill?: (skill: SkillView) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const list = hasWorkspace && skills ? skills : [];
  const shown = expanded ? list : list.slice(0, COLLAPSED_ROWS);
  let empty = '';
  if (!hasWorkspace) empty = '自由对话没有读文件的工具，用不上 skill。';
  else if (!loaded) empty = '正在读取…';
  else if (skills === null) empty = '在这个空间提问一次后，这里会列出实际加载的 skill。';
  else if (list.length === 0) empty = '没有加载 skill。';
  return (
    <div className="ctx-folds">
      <FoldRow title="Tools" count={tools?.length}>
        {tools && tools.length > 0 ? (
          <div className="ctx-chips">
            {tools.map((name) => (
              <code key={name}>{name}</code>
            ))}
          </div>
        ) : (
          <p className="ctx-empty">{loaded ? '没有启用的内置工具。' : '正在读取…'}</p>
        )}
      </FoldRow>
      <FoldRow title="MCP" count={mcp?.length}>
        {mcp && mcp.length > 0 ? (
          <ul className="ctx-items">
            {mcp.map((server) => (
              <li key={server.name} className="ctx-item" title={mcpTitle(server)}>
                <span className="ctx-letter" aria-hidden="true">{server.name.slice(0, 1)}</span>
                <span className="ctx-item-name">{server.name}</span>
                <span className={`ctx-item-desc${mcpWarns(server) ? ' is-warn' : ''}`}>{mcpNote(server)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="ctx-empty">{loaded ? '没有启用的 MCP 服务。在设置里接入后会出现在这里。' : '正在读取…'}</p>
        )}
      </FoldRow>
      <FoldRow title="Skills" count={list.length}>
        {empty ? (
          <p className="ctx-empty">{empty}</p>
        ) : (
          <>
            <ul className="ctx-items">
              {shown.map((skill) =>
                onOpenSkill ? (
                  <li key={skill.name}>
                    <button
                      type="button"
                      className="ctx-item is-link"
                      title={`${skill.description}\n点开看 SKILL.md 原文`}
                      onClick={() => onOpenSkill(skill)}
                    >
                      <SkillRow skill={skill} />
                    </button>
                  </li>
                ) : (
                  <li key={skill.name} className="ctx-item" title={skill.description}>
                    <SkillRow skill={skill} />
                  </li>
                ),
              )}
            </ul>
            <MoreButton
              hidden={list.length - shown.length}
              unit="个"
              expanded={expanded}
              onToggle={() => setExpanded((value) => !value)}
            />
          </>
        )}
      </FoldRow>
    </div>
  );
}

/** skill 一行：首字母方块 + 名字 + 说明（放不下就截断，悬停看全）。 */
function SkillRow({ skill }: { skill: SkillView }) {
  return (
    <>
      <span className="ctx-letter" aria-hidden="true">{skill.name.slice(0, 1)}</span>
      <span className="ctx-item-name">{skill.name}</span>
      <span className="ctx-item-desc">{skill.description}</span>
    </>
  );
}

/** 右栏 MCP 一行的说明：最近一问连上了几个工具；还没问过就用最近一次检查的结果。 */
function mcpNote(server: McpContextItem): string {
  if (server.state === 'needs-auth') return '需要登录';
  if (server.tools !== null) return server.tools > 0 ? `${server.tools} 个工具` : '本问没连上';
  if (server.state === 'connected') return '已连接';
  if (server.state && server.state !== 'disabled') return '连不上';
  return '下一问连接';
}

function mcpWarns(server: McpContextItem): boolean {
  return server.state === 'needs-auth' || (server.tools === 0 && server.state !== 'connected');
}

function mcpTitle(server: McpContextItem): string {
  return mcpWarns(server) ? `${server.name}：去设置里的「MCP 服务」看状态` : server.name;
}

/** 折叠区的一行：标题 + 可选的计数，点开显示内容。 */
function FoldRow({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <details className="ctx-fold">
      <summary className="ctx-fold-head">
        <Icon name="chevron" className="ctx-caret" />
        {title}
        {count ? <span className="ctx-head-end">{count}</span> : null}
      </summary>
      <div className="ctx-fold-body">{children}</div>
    </details>
  );
}

/** 「还有 N 个」/「收起」。 */
function MoreButton(props: { hidden: number; unit: string; expanded: boolean; onToggle: () => void }) {
  if (props.hidden <= 0 && !props.expanded) return null;
  return (
    <button type="button" className="ctx-more" onClick={props.onToggle}>
      {props.expanded ? '收起' : `还有 ${props.hidden} ${props.unit}`}
    </button>
  );
}

/** 家目录换成 ~，路径短一截：macOS 的 /Users/xxx、Windows 的 C:\Users\xxx 都认。 */
function shortPath(dir: string): string {
  return dir.replace(/^\/Users\/[^/]+(?=\/|$)/, '~').replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/i, '~');
}

function percent(tokens: number, contextWindow: number): string {
  const value = (tokens / contextWindow) * 100;
  if (value > 0 && value < 1) return '<1%';
  return `${Math.round(value)}%`;
}

/** 分项列表里的占比，保留一位小数：1M 窗口下大多数分项不到 1%。 */
function exactPercent(tokens: number, contextWindow: number): string {
  return `${((tokens / contextWindow) * 100).toFixed(1)}%`;
}

/** 条上的一段，最多占满整根。 */
function share(tokens: number, contextWindow: number): string {
  return `${Math.min(100, Math.max(0, (tokens / contextWindow) * 100))}%`;
}
