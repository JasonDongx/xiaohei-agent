import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkAutolinkBoundary } from '../../../src/desktop/markdown-autolinks.ts';
import { MEMORY_SCOPE_LABELS, memoryChangesText, memoryNoticeText, memoryScopes } from '../../../src/desktop/memory-text.ts';
import type { ApprovalDecision, ApprovalView, CommanderTaskView, LocatedPathView, TimelineItem } from '../../../src/desktop/protocol.ts';
import { ApprovalRuleForm } from './ApprovalRuleForm.tsx';
import { commanderLogo } from './agent-logos.ts';
import { logoUrl } from './brand.ts';
import { BrowserCard } from './BrowserCard.tsx';
import { CodeBlock } from './CodeBlock.tsx';
import { copyText } from './clipboard.ts';
import { FileLinkContext, MessageCode, MessageImage, MessageLink, type FileLinkScope } from './FileLink.tsx';
import { compactNumber } from './format.ts';
import { Icon } from './Icon.tsx';
import { ImageLightbox } from './ImageLightbox.tsx';
import { splitQuotes } from './quote.ts';
import { sessionImageUrl } from './session-image-url.ts';
import { TaskGroupCard } from './TaskGroupCard.tsx';
import { isTaskReport, liveTaskGroups, taskGroupOfReport } from './task-groups.ts';
import {
  groupTimeline,
  quietBlocks,
  type ThoughtStep as ThoughtStepItem,
  type TimelineBlock,
  type TurnSummary,
} from './timeline.ts';
import { stripFailedCommand, toolDetail, toolError, toolExitNote, toolFailed, toolLabel, toolNote, toolPath, toolStopped } from './tool-labels.ts';

type ConversationProps = {
  items: TimelineItem[];
  hasSession: boolean;
  /** 当前会话 id：浏览器卡片报位置、重新打开时要它。 */
  sessionId?: string;
  /** 会话所在仓库的根目录，步骤里的路径按它写成相对路径；自由对话没有。 */
  root?: string;
  /** 会话所在仓库的 id：回复里的相对路径按它找文件；自由对话没有。 */
  workspaceId?: string;
  /** 点了回复里指向本机文件或目录的路径。 */
  onOpenFile(target: LocatedPathView, line?: number): void;
  /** 能不能在访达里显示仓库外的目录：浏览器预览里不能。 */
  canReveal: boolean;
  /** 正在看的这个会话正在跑。 */
  running: boolean;
  /** 顶栏同一份状态文字，没有步骤在动时显示在等待提示里。 */
  status: string;
  /** 发出去批得动就返回 true；没批成（网络挂了、规则被服务端拒了）返回 false，闸门把按钮放开让人重试。 */
  onApproval(toolCallId: string, approvalId: string, decision: ApprovalDecision, rule?: string): Promise<boolean>;
  /** 撤销一次记忆改动。失败由调用方报错，这里只管按钮的等待状态。 */
  onUndoMemory(memoryId: string): Promise<void>;
  /** 上次的任务被中断时，点提示上的「继续」：把这一轮接着做下去。 */
  onContinue(): void;
  /** 点提示上的「忽略」：只收掉中断提示和侧栏的叹号，不跑新的一轮。 */
  onDismissInterrupted(): void;
  /** 从这条回复分叉：把到这一轮结束为止的对话另存成新会话，之后各聊各的。 */
  onFork(item: Extract<TimelineItem, { kind: 'assistant' }>): void;
  /** 点提问气泡下的「编辑」：把这句原话放回输入框，改完可以重新发送。 */
  onEdit(item: Extract<TimelineItem, { kind: 'user' }>): void;
  /** 点「已分叉 N 次」跳到那个会话。 */
  onOpenFork(sessionId: string): void;
  /** 浏览器卡片：重新打开收起来的网页 / 关掉正在显示的网页。 */
  onBrowserReopen(cardId: string): void;
  onBrowserClose(cardId: string): void;
  /** 浏览器网页的显示比例（只影响看，不影响 AI 读页面和点击）。 */
  browserZoom: number;
  onBrowserZoom(zoom: number): void;
  /** 指挥官对话只留人话：不画思考、工具步骤（等确认的除外）和每轮用量统计。 */
  human?: boolean;
  /** 指挥官的任务列表（SSE 实时更新）：并行派单的进度和结果卡读它。 */
  tasks?: CommanderTaskView[];
  /** 还没开始对话时放在欢迎语上面的形象（小黑）。不给就用 logo。 */
  hero?: ReactNode;
};

type ToolItem = Extract<TimelineItem, { kind: 'tool' }>;
type EntryItem = Exclude<TimelineItem, { kind: 'tool' }>;
type OnApproval = ConversationProps['onApproval'];

/** 离底部不到这么多就算在底部（缩放时 scrollTop 带小数）。 */
const BOTTOM_EPSILON = 4;
/** 往下翻到离底部这么近时，重新跟着新内容滚动；离得比这远时显示「回到底部」。 */
const STICK_THRESHOLD = 120;
/** 这些键会让页面往上滚，按了就算用户自己往上翻。 */
const UP_KEYS = new Set(['ArrowUp', 'PageUp', 'Home']);

/**
 * 会话列表。滚动跟随规则：
 * - 进入会话时贴在底部（App 换会话时用 key 重新挂载），加载完、图片解码完都停在最底部。
 * - 贴底时内容变高（流式回复、新的工具步骤）就跟着滚到底。
 * - 只有用户自己往上翻（滚轮、键盘、拖滚动条）或点开某个步骤看详情，才停止跟随；
 *   内容变短、图片加载这类页面自己引起的滚动不算。翻回底部附近再接上，或点「回到底部」。
 * - 用户发出新消息（含插话）、出现要确认的操作时，不管翻到哪儿都回到底部。
 */
export const Conversation = memo(function Conversation(props: ConversationProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  /** 是否跟着新内容滚到底。只在滚动处理里读写，不触发渲染。 */
  const stickRef = useRef(true);
  /** stickRef 的渲染版本：没在跟随时，上面的工序轨不折叠，免得正在看的内容跳走（滚动锚定是关着的）。 */
  const [following, setFollowing] = useState(true);
  const setStick = (value: boolean) => {
    stickRef.current = value;
    setFollowing(value);
  };
  /** 已经处理过的「刚发出的消息」和「等确认」，避免同一条反复把人拉回底部。 */
  const seenRef = useRef<Set<string>>(new Set());
  const [showJump, setShowJump] = useState(false);
  const human = Boolean(props.human);
  const grouped = useMemo(() => groupTimeline(props.items, props.running), [props.items, props.running]);
  // 指挥官对话只留人话：思考、工具步骤、用量统计都从对话里拿掉（待确认的闸门留着）。
  const blocks = useMemo(() => (human ? quietBlocks(grouped) : grouped), [grouped, human]);
  const showList = props.hasSession && grouped.length > 0;
  // 还在跑的并行批次挂到对话末尾；结果通知一来它就换成对话里那张卡，不会重复。
  const liveGroups = useMemo(
    () => liveTaskGroups(props.tasks ?? [], props.sessionId, props.items),
    [props.tasks, props.sessionId, props.items],
  );
  // 人话模式不画工具步骤，所以除了等确认之外，运行中就一直显示「正在回复」的输入中提示。
  const waitingForUser = props.items.some((item) => item.kind === 'tool' && item.approval?.state === 'pending');
  const working = props.running && (human ? !waitingForUser : !hasVisibleProgress(props.items));
  // 回复里的路径链接读这一份。回调走 ref：App 每次渲染都给新函数，不能让所有路径跟着重渲染。
  const openFileRef = useRef(props.onOpenFile);
  openFileRef.current = props.onOpenFile;
  const fileLinks = useMemo<FileLinkScope>(
    () => ({
      workspaceId: props.workspaceId ?? null,
      canReveal: props.canReveal,
      open: (target, line) => openFileRef.current(target, line),
    }),
    [props.workspaceId, props.canReveal],
  );

  // DOM 更新后、绘制前滚到底，进入会话时不会先闪一下顶部。
  useLayoutEffect(() => {
    const seen = seenRef.current;
    for (const key of attentionKeys(props.items)) {
      if (seen.has(key)) continue;
      seen.add(key);
      setStick(true);
    }
    const scroller = scrollerOf(rootRef.current);
    if (scroller && stickRef.current) scrollToBottom(scroller);
  }, [props.items, working]);

  useEffect(() => {
    const root = rootRef.current;
    const scroller = scrollerOf(root);
    if (!root || !scroller) return;
    let lastTop = scroller.scrollTop;
    let dragging = false;
    const distanceOf = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    const release = () => {
      setStick(false);
      setShowJump(distanceOf() > STICK_THRESHOLD);
    };
    const follow = () => {
      if (!stickRef.current) return;
      scrollToBottom(scroller);
      setShowJump(false);
    };
    const onScroll = () => {
      const top = scroller.scrollTop;
      const distance = distanceOf();
      if (distance <= BOTTOM_EPSILON || (top > lastTop && distance < STICK_THRESHOLD)) setStick(true);
      else if (dragging && top < lastTop - 1) setStick(false);
      lastTop = top;
      setShowJump(!stickRef.current && distance > STICK_THRESHOLD);
    };
    // 已经在顶上（或者内容还没超过一屏）时往上滚不会动，不能算翻走了，否则之后内容变长也不跟。
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0 && scroller.scrollTop > 0) release();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('textarea, input, select, [contenteditable="true"]')) return;
      if (UP_KEYS.has(event.key) && scroller.scrollTop > 0) release();
    };
    // 按在滚动条上（事件落在滚动容器本身，不在内容上）才算拖滚动条。
    const onPointerDown = (event: PointerEvent) => {
      if (event.target === scroller) dragging = true;
    };
    const onPointerUp = () => {
      dragging = false;
    };
    // 点开 / 收起步骤详情是在看内容，保持当前位置；收起后回到了底部会由 onScroll 重新接上。
    const onClick = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('summary')) release();
    };
    // 内容变高（流式回复、图片解码、展开）或可视区变矮（输入框变高、窗口缩小、从设置页切回来）时补滚；
    // 不跟随时更新「回到底部」按钮。
    const observer = new ResizeObserver(() => {
      if (stickRef.current) follow();
      else setShowJump(distanceOf() > STICK_THRESHOLD);
    });
    // 窗口切回前台时再对一次：后台时可能错过了绘制。
    const onVisible = () => {
      if (document.visibilityState === 'visible') follow();
    };
    observer.observe(root);
    observer.observe(scroller);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('wheel', onWheel, { passive: true });
    scroller.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    root.addEventListener('click', onClick, true);
    return () => {
      observer.disconnect();
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('wheel', onWheel);
      scroller.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
      root.removeEventListener('click', onClick, true);
    };
  }, [showList]);

  function jumpToBottom() {
    const scroller = scrollerOf(rootRef.current);
    if (!scroller) return;
    setStick(true);
    scrollToBottom(scroller);
    setShowJump(false);
  }

  if (!showList) return <EmptyStage hero={props.hero} />;
  return (
    <FileLinkContext.Provider value={fileLinks}>
      <div className="conversation" aria-live="polite" ref={rootRef}>
        {blocks.map((block) =>
          block.kind === 'rail' ? (
            <ToolRail block={block} key={block.id} root={props.root} following={following} onApproval={props.onApproval} />
          ) : (
            <TimelineEntry
              item={block.item}
              summary={block.summary}
              key={block.item.id}
              sessionId={props.sessionId ?? ''}
              browserZoom={props.browserZoom}
              onBrowserZoom={props.onBrowserZoom}
              onBrowserReopen={props.onBrowserReopen}
              onBrowserClose={props.onBrowserClose}
              onUndoMemory={props.onUndoMemory}
              onContinue={props.onContinue}
              onDismissInterrupted={props.onDismissInterrupted}
              onFork={props.onFork}
              onOpenFork={props.onOpenFork}
              onEdit={props.onEdit}
              human={human}
              tasks={props.tasks}
              running={props.running}
            />
          ),
        )}
        {liveGroups.map((group) => (
          <TaskGroupCard key={`live-${group.batchId}`} tasks={group.tasks} />
        ))}
        {working ? <WorkingRow status={props.status} human={human} /> : null}
        {showJump ? (
          <div className="jump-anchor">
            <button type="button" className="jump-button" onClick={jumpToBottom}>
              <Icon name="chevron" />
              {props.running ? '查看最新进展' : '回到底部'}
            </button>
          </div>
        ) : null}
      </div>
    </FileLinkContext.Provider>
  );
});

/** 滚动的是外层的 .conversation-stage。 */
function scrollerOf(root: HTMLElement | null): HTMLElement | null {
  const scroller = root?.closest('.conversation-stage');
  return scroller instanceof HTMLElement ? scroller : null;
}

function scrollToBottom(scroller: HTMLElement) {
  scroller.scrollTop = scroller.scrollHeight;
}

/** 刚发出的提问和新出现的确认：出现时要把人带回底部。 */
function attentionKeys(items: TimelineItem[]): string[] {
  const keys: string[] = [];
  const last = items.at(-1);
  if (last?.kind === 'user' && last.id.startsWith('local-')) keys.push(last.id);
  for (const item of items) {
    if (item.kind === 'tool' && item.approval?.state === 'pending') keys.push(item.approval.id);
  }
  return keys;
}

/**
 * 步骤自己已经在表示进度：工具在跑（节点转圈）或者在等用户确认。
 * 回复出字时不算：出完字常常接着生成工具参数，那段时间画面不动，所以末尾照样挂着等待提示。
 */
function hasVisibleProgress(items: TimelineItem[]): boolean {
  return items.some((item) => item.kind === 'tool' && (item.state === 'running' || item.approval?.state === 'pending'));
}

/**
 * 没有步骤在动、也还没出字时的等待提示：模型在思考、工具跑完到下一步之间。
 * 秒数让人知道还活着；高档位思考常常要几十秒。
 * 指挥官对话（human）不露思考过程和秒数，只说「正在回复」，像真人在输入。
 */
function WorkingRow({ status, human }: { status: string; human?: boolean }) {
  const [startedAt] = useState(() => Date.now());
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.floor((now - startedAt) / 1000);
  return (
    <div className="message-row assistant-row working-row" role="status">
      <img className="message-avatar" src={human ? commanderLogo : logoUrl} alt={human ? '指挥官' : '小黑'} />
      <div className="working-body">
        <StreamingMark />
        <span className="working-text">{human ? '正在回复' : status || '正在思考'}</span>
        {!human && seconds >= 3 ? <span className="working-time">{seconds} 秒</span> : null}
      </div>
    </div>
  );
}

/**
 * 后台整理记忆写下的改动：一行说明 + 撤销。撤销过的保留这一行，标上「已撤销」。
 * 说明常常是一长串：收起时只占一行、超出省略，「撤销」钉在末尾不跟着文字换行；点一下展开看全文。
 */
function MemoryRow({ item, onUndo }: { item: Extract<EntryItem, { kind: 'memory' }>; onUndo(memoryId: string): Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);
  const undone = item.state === 'undone';
  // 只有被拦下的、没有任何改动时，没有可撤销的东西。
  const undoable = item.changes.length > 0;
  const scopes = memoryScopes(item.changes);
  const text = memoryNoticeText(item);
  const paths = [...item.changes, ...(item.blocked ?? [])].map((change) => change.path).join('\n');

  // 只在收起时量：展开后内容不再溢出，再量会把「能点开」这个状态丢掉，就收不回去了。
  useEffect(() => {
    if (open) return;
    const element = textRef.current;
    if (!element) return;
    const measure = () => setClipped(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, text]);

  return (
    <div
      className={`notice-row memory-row${undone ? ' is-undone' : ''}${open ? ' is-open' : ''}${undoable ? '' : ' is-blocked'}`}
      role="status"
    >
      <div className="memory-pill" title={paths}>
        {scopes.map((scope) => (
          <span key={scope} className={`memory-scope is-${scope}`} title={MEMORY_SCOPE_LABELS[scope].title}>
            {MEMORY_SCOPE_LABELS[scope].text}
          </span>
        ))}
        <div
          ref={textRef}
          className={`memory-text${clipped ? ' is-clipped' : ''}`}
          role={clipped ? 'button' : undefined}
          tabIndex={clipped ? 0 : undefined}
          aria-expanded={clipped ? open : undefined}
          onClick={clipped ? () => setOpen(!open) : undefined}
          onKeyDown={
            clipped
              ? (event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return;
                  event.preventDefault();
                  setOpen(!open);
                }
              : undefined
          }
        >
          {undone ? `已撤销 · ${memoryChangesText(item.changes)}` : text}
        </div>
        {undone || !undoable ? null : (
          <button
            type="button"
            className="memory-undo"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onUndo(item.id);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? '正在撤销' : '撤销'}
          </button>
        )}
      </div>
    </div>
  );
}

function TimelineEntry({
  item,
  summary,
  sessionId,
  browserZoom,
  onBrowserZoom,
  onBrowserReopen,
  onBrowserClose,
  onUndoMemory,
  onContinue,
  onDismissInterrupted,
  onFork,
  onOpenFork,
  onEdit,
  human,
  tasks,
  running,
}: {
  item: EntryItem;
  summary?: TurnSummary;
  sessionId: string;
  browserZoom: number;
  onBrowserZoom(zoom: number): void;
  onBrowserReopen(cardId: string): void;
  onBrowserClose(cardId: string): void;
  onUndoMemory(memoryId: string): Promise<void>;
  onContinue(): void;
  onDismissInterrupted(): void;
  onFork(item: Extract<TimelineItem, { kind: 'assistant' }>): void;
  onOpenFork(sessionId: string): void;
  onEdit(item: Extract<TimelineItem, { kind: 'user' }>): void;
  /** 指挥官对话只留人话：用量统计和分叉入口也不画。 */
  human: boolean;
  /** 任务列表：并行派单的结果通知能按批次画成一张卡。 */
  tasks?: CommanderTaskView[];
  /** 会话正在跑：这一轮已经在做了，「继续」不用能。 */
  running: boolean;
}) {
  if (item.kind === 'browser') {
    return (
      <BrowserCard
        item={item}
        sessionId={sessionId}
        browserZoom={browserZoom}
        onBrowserZoom={onBrowserZoom}
        onReopen={onBrowserReopen}
        onClose={onBrowserClose}
      />
    );
  }
  if (item.kind === 'memory') return <MemoryRow item={item} onUndo={onUndoMemory} />;
  if (item.kind === 'user') {
    // 任务跑完系统自动发回的结果通知：不当成用户气泡。
    // 同一轮派出的多个任务（[并行任务]）画成一张汇总卡；单个任务还是原来的小卡片。
    if (isTaskReport(item.text)) {
      const group = taskGroupOfReport(item.text, tasks ?? []);
      if (group) return <TaskGroupCard tasks={group.tasks} />;
      return <TaskReportRow item={item} />;
    }
    return <UserEntry item={item} sessionId={sessionId} onOpenFork={onOpenFork} onEdit={onEdit} />;
  }
  if (item.kind === 'notice') {
    return (
      <div className={`notice-row${item.tone === 'error' ? ' is-error' : ''}`} role="status">
        <span>
          {item.text}
          {item.continuePrompt ? (
            <>
              <button type="button" className="notice-continue" disabled={running} onClick={onContinue}>
                继续
              </button>
              <button type="button" className="notice-dismiss" onClick={onDismissInterrupted}>
                忽略
              </button>
            </>
          ) : null}
        </span>
      </div>
    );
  }
  // 还没出字的回复不单独画：等待提示（WorkingRow）会在列表末尾显示。
  if (item.state === 'streaming' && !item.text && !item.error) return null;
  const forks = item.forks ?? [];
  return (
    <article className={`message-row assistant-row is-${item.state}`}>
      <img className="message-avatar" src={human ? commanderLogo : logoUrl} alt={human ? '指挥官' : '小黑'} />
      <div className="assistant-content">
        {item.text ? <MarkdownText text={item.text} /> : null}
        {item.error ? <p className="message-error">{item.error}</p> : null}
        {summary && !human ? (
          <div className="message-meta">
            <UsageLine summary={summary} />
            {item.entryId ? (
              <button
                type="button"
                className="message-fork"
                title="从这里分叉：把到这一轮结束为止的对话另开一条线"
                aria-label="从这里分叉"
                onClick={() => onFork(item)}
              >
                <Icon name="gitBranch" />
              </button>
            ) : null}
            {forks.length > 0 ? (
              <button
                type="button"
                className="message-fork-mark"
                title={`已从这条回复分叉：${forks.map((fork) => `《${fork.title}》`).join('、')}`}
                onClick={() => onOpenFork(forks[0]!.sessionId)}
              >
                已分叉 {forks.length} 次
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </article>
  );
}

/**
 * 一轮的用量：多少圈模型响应、几次工具调用、花了多久，以及新输入 / 缓存 / 输出三类 token。
 * 没有的项不占位：纯聊天的轮看不到「0 次工具」，旧记录的耗时和用量缺失时也只剩能显示的。
 * token 动辄几万几十万，显示时折成 K / M，完整数字放悬停提示里。
 */
function UsageLine({ summary }: { summary: TurnSummary }) {
  const segments: { key: string; text: string; node: ReactNode }[] = [
    { key: 'turns', text: '模型响应次数', node: <><b>{summary.turns}</b> 轮</> },
  ];
  if (summary.tools > 0) {
    segments.push({ key: 'tools', text: '工具调用次数', node: <><b>{summary.tools}</b> 次工具</> });
  }
  if (summary.durationMs !== undefined) {
    segments.push({ key: 'duration', text: '从提问到最后一条回复结束', node: <>用时 <b>{formatDuration(summary.durationMs)}</b></> });
  }
  if (summary.input > 0) {
    segments.push({
      key: 'input',
      text: `新输入 token：没命中缓存、要重新处理的输入，含新写进缓存的部分，按请求累加（${summary.input.toLocaleString()}）。缓存过期后整段上下文重发，这里就会很大`,
      node: <>新输入 <b>{compactNumber(summary.input)}</b></>,
    });
  }
  if (summary.cacheRead > 0) {
    segments.push({
      key: 'cache',
      text: `命中缓存的输入 token，含在请求里但不重复计费（${summary.cacheRead.toLocaleString()}）`,
      node: <>缓存 <b>{compactNumber(summary.cacheRead)}</b></>,
    });
  }
  segments.push({
    key: 'output',
    text: `输出 token（${summary.output.toLocaleString()}）`,
    node: <>输出 <b>{compactNumber(summary.output)}</b></>,
  });
  return (
    <span className="usage-line">
      {segments.map((segment, index) => (
        <span key={segment.key} title={segment.text}>
          {index > 0 ? ' · ' : null}
          {segment.node}
        </span>
      ))}
    </span>
  );
}

/** 一轮的用时：一分钟内只说秒，再长按分秒、时分说。 */
function formatDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

/** 链接和行内代码里的本机路径点了在预览页打开；网址默认在内置浏览器打开，按住 ⌘ / Ctrl 用系统默认浏览器（见 FileLink.tsx 和 App 的点击拦截）。 */
const markdownComponents: Components = {
  a: MessageLink,
  code: MessageCode,
  img: MessageImage,
  pre: CodeBlock,
};

/**
 * 提问气泡里的文字。划词「引用」写进输入框的 `> ` 块在这里画成引用样式，其余照原样显示。
 * 文字段用 span：这样 /skill 标签和第一段话还在同一行。
 */
/**
 * 一条提问：气泡下方悬停出「复制」「编辑」；被分叉过的提问在气泡里留一行小字，点开跳到那个会话。
 */
/**
 * 任务跑完后系统自动发回发起派单会话的结果通知（以 `[任务完成]` / `[任务失败]` / `[并行任务]` 开头的用户消息）。
 * 不当成用户气泡：单个任务画成一张可展开的小卡片，点「看结果」看 worker 的完整结果；
 * 并行批次在 Conversation 里按任务 id 找回整批，画成汇总卡（这一张是拿不到任务列表时的兼容展示）。
 */
function TaskReportRow({ item }: { item: Extract<TimelineItem, { kind: 'user' }> }) {
  const [open, setOpen] = useState(false);
  const failed = item.text.startsWith('[任务失败]');
  const parallel = item.text.startsWith('[并行任务]');
  const lines = item.text.split('\n');
  const head = lines[0].replace(/^\[(?:任务(?:完成|失败)|并行任务)\]\s*/, '');
  const body = lines
    .slice(1)
    .filter((line) => !line.startsWith('这是系统自动发出的任务结果通知'))
    .join('\n')
    .replace(/^(?:结果|原因)：\n?/, '')
    .trim();
  return (
    <div className={`task-report${failed ? ' is-failed' : ''}`} role="status">
      <button type="button" className="task-report-head" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        <span className="task-report-tag">{parallel ? '并行任务' : failed ? '任务失败' : '任务完成'}</span>
        <span className="task-report-title">{head}</span>
        <span className="task-report-toggle">{open ? '收起' : '看结果'}</span>
      </button>
      {open ? <div className="task-report-body">{body || '（没有文字结果）'}</div> : null}
    </div>
  );
}

function UserEntry({
  item,
  sessionId,
  onOpenFork,
  onEdit,
}: {
  item: Extract<TimelineItem, { kind: 'user' }>;
  sessionId: string;
  onOpenFork(sessionId: string): void;
  onEdit(item: Extract<TimelineItem, { kind: 'user' }>): void;
}) {
  const [copied, setCopied] = useState(false);
  // 点开预览的那张图，存下标；图片数组是随消息一起下来的，不会变。
  const [preview, setPreview] = useState<number | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    // 没复制成功就不显示「已复制」，免得让人以为已经带走（copyText 里有 HTTP 下的降级）。
    if (!(await copyText(item.text))) return;
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1200);
  }

  const forks = item.forks ?? [];
  const images = item.images ?? [];
  const refs = item.imageRefs ?? [];
  // 历史里只带引用（imageRefs），点开看原图时才去取大图；刚发出的本地消息还带着完整内容（images）。
  const previewImage = preview === null ? undefined : images[preview];
  const previewRef = preview === null || images.length > 0 ? undefined : refs[preview];
  return (
    <article className={`message-row user-row${item.id.startsWith('local-') ? ' is-pending' : ''}`}>
      {previewImage ? (
        <ImageLightbox
          src={`data:${previewImage.mimeType};base64,${previewImage.data}`}
          alt={previewImage.name ?? '图片'}
          onClose={() => setPreview(null)}
        />
      ) : preview !== null && previewRef ? (
        <ImageLightbox
          src={sessionImageUrl(sessionId, item.id, preview, 'full')}
          alt={previewRef.name ?? '图片'}
          onClose={() => setPreview(null)}
        />
      ) : null}
      <div className="user-entry">
        <div className="user-message">
          {images.length ? (
            <div className="user-images">
              {images.map((image, index) => (
                <button
                  key={index}
                  type="button"
                  className="user-image-open"
                  title="点开看大图"
                  aria-label={image.name ? `查看图片：${image.name}` : '查看图片'}
                  onClick={() => setPreview(index)}
                >
                  <img
                    src={`data:${image.mimeType};base64,${image.data}`}
                    alt={image.name ? `图片：${image.name}` : '图片'}
                  />
                </button>
              ))}
            </div>
          ) : refs.length ? (
            <div className="user-images">
              {refs.map((ref, index) => (
                <button
                  key={index}
                  type="button"
                  className="user-image-open"
                  title="点开看大图"
                  aria-label={ref.name ? `查看图片：${ref.name}` : '查看图片'}
                  onClick={() => setPreview(index)}
                >
                  <img
                    src={sessionImageUrl(sessionId, item.id, index, 'thumb')}
                    alt={ref.name ? `图片：${ref.name}` : '图片'}
                    loading="lazy"
                    decoding="async"
                  />
                </button>
              ))}
            </div>
          ) : null}
          {item.skill ? (
            <span className="user-skill" title={`调用了 skill：${item.skill}`}>
              /{item.skill}
            </span>
          ) : null}
          <UserText text={item.text} />
          {forks.length > 0 ? (
            <button
              type="button"
              className="user-fork-mark"
              title={`已从这条提问分叉：${forks.map((fork) => `《${fork.title}》`).join('、')}`}
              onClick={() => onOpenFork(forks[0]!.sessionId)}
            >
              <Icon name="gitBranch" />
              {forks.length === 1 ? '已分叉 1 次' : `已分叉 ${forks.length} 次`}
            </button>
          ) : null}
        </div>
        <div className="message-actions">
          <button type="button" className="message-action" onClick={() => void copy()}>
            <Icon name={copied ? 'check' : 'copy'} />
            {copied ? '已复制' : '复制'}
          </button>
          <button
            type="button"
            className="message-action"
            title="放回输入框，修改后重新发送"
            onClick={() => onEdit(item)}
          >
            <Icon name="pencil" />
            编辑
          </button>
        </div>
      </div>
    </article>
  );
}

function UserText({ text }: { text: string }) {
  const segments = splitQuotes(text);
  if (segments.length === 0) return <>{text}</>;
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === 'quote' ? (
          <blockquote className="user-quote" key={index}>
            {segment.text}
          </blockquote>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </>
  );
}

/** 回复正文。流式时每个 delta 都会重渲染，memo 保证别的条目不跟着重新解析。 */
const MarkdownText = memo(function MarkdownText({ text }: { text: string }) {
  return (
    <div className="assistant-message markdown">
      <Markdown remarkPlugins={[remarkGfm, remarkAutolinkBoundary]} components={markdownComponents}>
        {text}
      </Markdown>
    </div>
  );
});

/**
 * 工序轨：一段连续的工具调用和思考。轨心和头像中心对齐，每步是轨上的一个节点；
 * 等确认的那步横在轨上当闸门，之后的轨画成虚线。不是最新的轨折成一行步数。
 * 展开着的时候点开过某一步，就一直展开：后面来了新的轨也不把正在看的内容收走。
 * 展开过的轨只在贴底跟随时收起；用户往上翻着看的时候先不收，等回到底部再收。
 */
function ToolRail({
  block,
  root,
  following,
  onApproval,
}: {
  block: Extract<TimelineBlock, { kind: 'rail' }>;
  root?: string;
  following: boolean;
  onApproval: OnApproval;
}) {
  const [pinned, setPinned] = useState(false);
  const [folded, setFolded] = useState(block.folded);
  // 折叠时点开的那一行；收起来时重置，下次再折起来还是从收起的一行开始。
  const [foldOpen, setFoldOpen] = useState(false);
  if (folded !== block.folded && (following || !block.folded)) {
    setFolded(block.folded);
    if (block.folded) setFoldOpen(false);
  }
  const waiting = block.items.some((item) => item.kind !== 'thought' && item.approval?.state === 'pending');
  // 折叠时连里面的步骤元素都不建：老会话的工序轨里上千个工具和思考，建了 DOM 就是几万个节点。
  const renderList = () => (
    <ol
      className="rail"
      onClickCapture={(event) => {
        if (!pinned && event.target instanceof Element && event.target.closest('summary')) setPinned(true);
      }}
    >
      {block.items.map((item) =>
        item.kind === 'thought' ? (
          <ThoughtStep step={item} key={item.id} />
        ) : (
          <ToolStep item={item} key={item.id} root={root} onApproval={onApproval} />
        ),
      )}
      {waiting ? (
        <li className="step is-pending" aria-hidden="true">
          <i className="node" />
          <div className="step-main">
            <span className="step-name">确认后继续</span>
          </div>
        </li>
      ) : null}
    </ol>
  );
  if (!folded || pinned) return renderList();
  return (
    <ol className="rail">
      <li className="step is-fold">
        <details className="fold" open={foldOpen} onToggle={(event) => setFoldOpen(event.currentTarget.open)}>
          <summary>
            <span>{foldLabel(block.items)}</span>
            <Icon name="chevron" className="step-caret" />
          </summary>
          {foldOpen ? renderList() : null}
        </details>
      </li>
    </ol>
  );
}

/** 折起来的轨上那一行：几次工具调用、几段思考。 */
function foldLabel(items: Extract<TimelineBlock, { kind: 'rail' }>['items']): string {
  const thoughts = items.filter((item) => item.kind === 'thought').length;
  const tools = items.length - thoughts;
  // 折起来了也要看得出里面有过停下的命令（超时、自动停下、中止）。
  const stopped = items.filter((item) => item.kind === 'tool' && toolStopped(item.output)).length;
  if (tools === 0) return `思考 ${thoughts} 段`;
  const parts = [`${tools} 次工具`];
  if (stopped > 0) parts.push(`含 ${stopped} 次停下`);
  if (thoughts > 0) parts.push(`思考 ${thoughts} 段`);
  return parts.join(' · ');
}

/** 思考预览只取一行，不带 Markdown 的标题、列表、加粗记号。 */
const THOUGHT_PREVIEW_LIMIT = 80;

function plainThoughtLine(raw: string): string {
  return raw.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s*)/, '').replaceAll('**', '').trim();
}

/**
 * 思考预览的候选文字：从开头往后攒，最多攒到一行放得下的量。
 * 早先是跟着最新一行走的，模型一换行整行就换掉，看着一直在闪；现在只从开头往后加，头部定住。
 */
function thoughtPreview(text: string): string {
  const parts: string[] = [];
  let length = 0;
  for (const raw of text.split('\n')) {
    const line = plainThoughtLine(raw);
    if (!line) continue;
    parts.push(line);
    length += line.length + 1;
    if (length >= THOUGHT_PREVIEW_LIMIT) break;
  }
  const flat = parts.join(' ');
  return flat.length > THOUGHT_PREVIEW_LIMIT ? `${flat.slice(0, THOUGHT_PREVIEW_LIMIT)}…` : flat;
}

/**
 * 轨上的一段思考：一行预览，点开看全文。还在想时图标闪烁，「正在思考 N 秒」由末尾的等待提示给。
 * 预览边攒边量宽，第一次撑满这一行就把当时的内容定住，后面的字不再挤进这行，也就不会再闪；
 * 想完了沿用同一份，收尾时不会再跳一下。
 */
function ThoughtStep({ step }: { step: ThoughtStepItem }) {
  const [frozen, setFrozen] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const previewRef = useRef<HTMLSpanElement>(null);
  // frozen 了就不再算预览，长思考每来一个字都要扫一遍全文。
  const preview = frozen ?? thoughtPreview(step.text);
  useLayoutEffect(() => {
    if (frozen !== null) return;
    const node = previewRef.current;
    if (node && node.clientWidth > 0 && node.scrollWidth > node.clientWidth) setFrozen(preview);
  }, [frozen, preview]);
  return (
    <li className={`step is-thought${step.live ? ' is-live' : ''}`}>
      <i className="node" aria-hidden="true">
        <Icon name="thinking" />
      </i>
      <details className="step-card" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>
          <div className="step-main">
            <span className="step-name">思考</span>
            <span className="step-detail thought-preview" ref={previewRef}>{preview}</span>
            <span className="step-end">
              <Icon name="chevron" className="step-caret" />
            </span>
          </div>
        </summary>
        {open ? <pre className="thought-text">{step.text}</pre> : null}
      </details>
    </li>
  );
}

function ToolStep({ item, root, onApproval }: { item: ToolItem; root?: string; onApproval: OnApproval }) {
  const [open, setOpen] = useState(false);
  const approval = item.approval;
  const pending = approval?.state === 'pending';
  if (approval && pending) {
    return (
      <li className="step is-gate">
        <i className="node gate-node" aria-hidden="true" />
        <GatePanel approval={approval} onDecide={(decision, rule) => onApproval(item.toolCallId, approval.id, decision, rule)} />
      </li>
    );
  }
  const path = toolPath(item.args, root);
  const detail = path ? undefined : toolDetail(item.args, root);
  const note = toolNote(item);
  // 退出码非 0 但命令没输出（grep 没搜到这类）不算失败：节点照常对钩，右边灰字标一下退出码。
  const failed = toolFailed(item);
  const error = failed ? toolError(item, root) : undefined;
  const exitNote = toolExitNote(item);
  const viewState = item.state === 'error' && !failed ? 'complete' : item.state;
  const hasBody = Boolean(item.args) || Boolean(item.output) || Boolean(item.diff);
  const main = (
    <div className="step-main">
      <span className="step-name">{toolLabel(item.name)}</span>
      {path ? (
        <code className="step-detail">
          <span className="path-base">{path.base}</span>
          {path.dir ? <span className="path-dir">{path.dir}</span> : null}
        </code>
      ) : detail ? (
        <code className="step-detail">{detail}</code>
      ) : null}
      {approval ? <span className="step-decision">{decisionText(approval.state)}</span> : null}
      <span className="sr-only">{toolState(item, failed)}</span>
      <span className="step-end">
        {item.state === 'running' ? <RunningNote startedAt={item.timestamp} /> : null}
        {note ? <span className="step-note">{note}</span> : null}
        {exitNote ? <span className="step-note">{exitNote}</span> : null}
        {error ? (
          <span className="step-note is-error" title={error}>
            {error}
          </span>
        ) : null}
        {hasBody ? <Icon name="chevron" className="step-caret" /> : null}
      </span>
    </div>
  );
  return (
    <li className={`step is-${viewState}`}>
      <i className="node" aria-hidden="true">
        <Icon name={viewState === 'running' ? 'loader' : viewState === 'error' ? 'alert' : 'check'} />
      </i>
      {hasBody ? (
        <details className="step-card" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
          <summary>{main}</summary>
          {open ? (
            <>
              {item.diff ? <DiffBlock text={item.diff} /> : null}
              {item.args && !item.diff ? <pre className="tool-args">{JSON.stringify(item.args, null, 2)}</pre> : null}
              {item.output && !item.diff ? <pre className="tool-output">{stripFailedCommand(item.output)}</pre> : null}
            </>
          ) : null}
        </details>
      ) : (
        main
      )}
    </li>
  );
}

/** 跑着的步骤行尾显示已经跑了多久（3 秒起）：长命令在跑时能看出还活着，不是在等一个无声的黑洞。 */
function RunningNote({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.floor((now - startedAt) / 1000);
  return seconds >= 3 ? <span className="step-note">{seconds} 秒</span> : null;
}

/** 闸门：等用户点的确认。横在工序轨上，始终展开。 */
function GatePanel({
  approval,
  onDecide,
}: {
  approval: ApprovalView;
  onDecide(decision: ApprovalDecision, rule?: string): Promise<boolean>;
}) {
  const [busy, setBusy] = useState(false);
  const [ruling, setRuling] = useState(false);
  const decide = (decision: ApprovalDecision, rule?: string) => {
    if (busy) return;
    setBusy(true);
    // 请求没批成就把按钮放开：确认还挂着，人得能改了再试。
    void onDecide(decision, rule).then((sent) => {
      if (!sent) setBusy(false);
    });
  };
  return (
    <div className={`gate${approval.risk ? ' is-risky' : ''}`} role="group" aria-label={`需要确认：${approval.title}`}>
      <div className="gate-head">
        <strong>{approval.title}</strong>
      </div>
      {approval.risk ? <p className="gate-why">{approval.risk}</p> : null}
      {approval.detail ? <DiffBlock text={approval.detail} /> : null}
      {ruling && approval.rule ? (
        <ApprovalRuleForm
          command={approval.detail}
          suggested={approval.rule}
          busy={busy}
          onSave={(rule) => decide('allow-always', rule)}
          onCancel={() => setRuling(false)}
        />
      ) : (
        <div className="gate-actions">
          <button type="button" className="approval-button is-primary" disabled={busy} autoFocus onClick={() => decide('allow')}>
            允许
          </button>
          {approval.grantLabel ? (
            <button type="button" className="approval-button" disabled={busy} onClick={() => decide('allow-session')}>
              {approval.grantLabel}
            </button>
          ) : null}
          {approval.rule ? (
            <button
              type="button"
              className="approval-button"
              disabled={busy}
              title="把这类命令存进白名单，所有会话以后都不再问"
              onClick={() => setRuling(true)}
            >
              以后都允许
            </button>
          ) : null}
          <button type="button" className="approval-button" disabled={busy} onClick={() => decide('deny')}>
            拒绝
          </button>
          <span className="gate-wait">拒绝不会中断，小黑会换办法</span>
        </div>
      )}
    </div>
  );
}

/** 以 + / - 开头的行标成新增和删除；命令原文没有这些前缀，原样显示。 */
function DiffBlock({ text }: { text: string }) {
  const lines = text.split('\n');
  const isDiff = lines.some((line) => /^[+-]/.test(line));
  if (!isDiff) return <pre className="tool-args">{text}</pre>;
  return (
    <pre className="tool-diff">
      {lines.map((line, index) => (
        // span 是块级的，自己占一行；空行补一个空格撑开高度。
        <span key={index} className={line.startsWith('+') ? 'is-add' : line.startsWith('-') ? 'is-del' : undefined}>
          {line || ' '}
        </span>
      ))}
    </pre>
  );
}

function StreamingMark() {
  return (
    <span className="streaming-mark" aria-label="小黑正在思考">
      <i />
      <i />
      <i />
    </span>
  );
}

function EmptyStage({ hero }: { hero: ReactNode }) {
  return (
    <div className="empty-stage">
      <div className={`empty-face${hero ? ' has-hero' : ''}`}>{hero ?? <img src={logoUrl} alt="" />}</div>
      <h1 className="empty-greeting">
        <span className="empty-line">
          嗨，你好<span className="empty-emoji is-wave">👋</span>
        </span>
        <span className="empty-line">
          我是<span className="empty-name">小黑</span>，很高兴为您服务<span className="empty-emoji">🐾</span>
        </span>
      </h1>
    </div>
  );
}

function decisionText(state: ApprovalView['state']): string {
  if (state === 'deny') return '已拒绝';
  if (state === 'allow-session') return '已允许（本会话）';
  if (state === 'allow-always') return '已允许（加入白名单）';
  return '已允许';
}

function toolState(item: ToolItem, failed: boolean): string {
  if (item.approval?.state === 'pending') return '等待确认';
  if (item.state === 'running') return '进行中';
  if (failed) return '失败';
  return '完成';
}
