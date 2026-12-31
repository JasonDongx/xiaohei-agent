import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowUp, ImagePlus, LoaderCircle, SlidersHorizontal, Square, X } from 'lucide-react';
import type { ApprovalView, HostEvent, ImageAttachment, SessionView, TimelineItem, WorkspaceView } from '../../../../src/desktop/protocol.ts';
import { imageFilesFrom, MAX_IMAGES, PHONE_IMAGE, prepareImage, toAttachment, type PendingImage } from '../paste-image.ts';
import type { RunEventMeta, RunFollow } from '../run-events.ts';
import { applyHostEvent, LOCAL_USER_PREFIX, localUserItem } from '../timeline.ts';
import { toolProgress } from '../tool-labels.ts';
import { ApprovalSheet, type PhoneDecision } from './ApprovalSheet.tsx';
import {
  attachRun,
  cancelRun,
  clearSessionFinished,
  clearSessionInterrupted,
  decideApproval,
  listPhoneSessions,
  loadPhoneTimeline,
  steerRun,
  streamChat,
  type MeView,
} from './api.ts';
import { canSend, isNetworkError, mergeLatest, scopeName, type OlderState, type TimelinePage } from './logic.ts';
import { modelLabel } from './models.ts';
import { SessionSettingsSheet } from './SettingsSheet.tsx';
import { Timeline } from './Timeline.tsx';

type LiveRun = {
  /** 提问刚发出、Host 还没回 run.started 时是 null：这时还不能插话、停止、确认。 */
  runId: string | null;
  startedAt: number;
  status: string;
};

type SessionScreenProps = {
  sessionId: string;
  /** 首页那份列表里的这个会话。别处（电脑上）在这个会话里开了新任务，靠它的 activeRun 变化发现。 */
  session: SessionView | undefined;
  workspaces: WorkspaceView[];
  me: MeView | null;
  onBack(): void;
  /** 标题变了、一轮跑完了：让首页重新拉列表。 */
  onChanged(): void;
  /** 确认码的状态可能变了（输错被锁定、电脑上刚设了码）：重新读一遍这台设备的状态。 */
  onMeChanged(): void;
  /** 电脑上的默认模型和勾选的模型。 */
  models: { defaultModel: string; enabled: string[] };
  /** 打开设置抽屉时让上层重新读一遍（电脑上刚改了勾选）。 */
  onModelsNeeded(): void;
  /** 给这个会话换模型；没换成返回原因。 */
  onPickModel(sessionId: string, ref: string): Promise<string | null>;
};

/** 回到前台时，离开超过这么久才重新对一遍状态：切个通知看一眼就回来，不用折腾。 */
const RESYNC_AFTER_HIDDEN_MS = 2000;
/** 离底部这么近算「贴着底」，新内容来了自动跟到最新。 */
const STICK_PX = 96;

export function SessionScreen({
  sessionId,
  session,
  workspaces,
  me,
  onBack,
  onChanged,
  onMeChanged,
  models,
  onModelsNeeded,
  onPickModel,
}: SessionScreenProps) {
  const [items, setItems] = useState<TimelineItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  /** 读到的最早一条之前，还有没有更早的对话、还有几轮。 */
  const [older, setOlder] = useState<OlderState>({ hasMore: false, turns: 0 });
  const [loadingOlder, setLoadingOlder] = useState(false);
  // 异步回调里要读「此刻」的内容，不能用闭包里捕获的旧值。
  const itemsRef = useRef<TimelineItem[]>([]);
  itemsRef.current = items;
  const olderRef = useRef(older);
  olderRef.current = older;
  /** 往前插入更早的对话时记下离底部的距离，插完补回滚动位置，人正在看的那段不动。 */
  const keepFromBottom = useRef<number | null>(null);
  const [run, setRun] = useState<LiveRun | null>(null);
  const runRef = useRef<LiveRun | null>(null);
  const [error, setError] = useState('');
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** 提问没发出去（比如这个会话已经有任务在跑）时，把写的话还给输入框。 */
  const [restore, setRestore] = useState<{ text: string; nonce: number } | null>(null);
  const lastSent = useRef('');
  const follower = useRef<AbortController | null>(null);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  const workspace = workspaces.find((item) => item.id === session?.workspaceId);
  const root = workspace?.path;
  const pending = useMemo(() => firstPending(items), [items]);

  /**
   * 人正看着这个会话：它的「做完没看」标记该清了（和桌面端点开会话是同一件事，标记记在电脑上）。
   * 页面在后台时不清：那一轮是人没看到的时候跑完的，回到前台再清（见 restart）。
   * 清不掉只是首页多留一个标记，下次打开再清，不打扰人。
   */
  const acknowledge = useCallback(() => {
    if (document.visibilityState !== 'visible') return;
    void clearSessionFinished(sessionId).then(
      () => onChangedRef.current(),
      () => undefined,
    );
  }, [sessionId]);

  /** 收到最近几轮：已经往上翻出来的更早的对话留着（见 mergeLatest）。 */
  const applyLatest = useCallback((page: TimelinePage) => {
    const merged = mergeLatest(itemsRef.current, olderRef.current, page);
    setItems(merged.items);
    setOlder(merged.older);
  }, []);

  const setLive = useCallback((next: LiveRun | null) => {
    runRef.current = next;
    setRun(next);
  }, []);
  const patch = useCallback(
    (change: Partial<LiveRun>) => {
      const current = runRef.current;
      if (current) setLive({ ...current, ...change });
    },
    [setLive],
  );

  const handleEvent = useCallback(
    (event: HostEvent, _meta?: RunEventMeta) => {
      setItems((current) => applyHostEvent(current, event));
      switch (event.type) {
        case 'run.started':
          patch({ runId: event.runId, status: '正在理解任务' });
          break;
        case 'run.status':
          patch({ status: event.text });
          break;
        case 'message.delta':
          if (runRef.current?.status !== '正在回复') patch({ status: '正在回复' });
          break;
        case 'tool.started':
          patch({ status: toolProgress(event.item.name) });
          break;
        case 'tool.completed':
          patch({ status: '正在思考下一步' });
          break;
        case 'approval.requested':
          patch({ status: `等你确认：${event.approval.title}` });
          break;
        case 'approval.resolved':
          patch({ status: event.decision === 'deny' ? '已拒绝，小黑在换办法' : '已允许，继续执行' });
          break;
        case 'session.title':
          onChangedRef.current();
          break;
        case 'run.failed':
          setError(event.error);
          break;
        default:
          break;
      }
    },
    [patch],
  );

  /** 跟一个运行到结束。follow 打开事件流并把事件送进来；被我们自己取消（切走、重新对状态）时不收尾。 */
  const followRun = useCallback(
    async (controller: AbortController, follow: () => Promise<RunFollow>) => {
      try {
        const outcome = await follow();
        if (controller.signal.aborted) return;
        // 事件流接不回去、没看到结局：以电脑上落盘的会话为准。
        if (outcome === 'lost') {
          applyLatest(await loadPhoneTimeline(sessionId));
          setError('和小黑的连接断了，没能看到这一轮怎么结束的，已按电脑上保存的内容刷新');
        }
      } catch (caught) {
        if (controller.signal.aborted) return;
        // 提问根本没发出去：撤掉那条没发出去的气泡，把话还给输入框，别让人重写。
        if (runRef.current && runRef.current.runId === null) {
          setItems((current) => current.filter((item) => !item.id.startsWith(LOCAL_USER_PREFIX)));
          setRestore({ text: lastSent.current, nonce: Date.now() });
        }
        setError(isNetworkError(caught) ? '连不上电脑上的小黑了' : (caught as Error).message);
      } finally {
        if (!controller.signal.aborted) {
          setLive(null);
          onChangedRef.current();
          // 看着它跑完的：这一轮已经看到了，不留「做完没看」。
          acknowledge();
        }
      }
    },
    [sessionId, setLive, acknowledge, applyLatest],
  );

  /** 读一遍电脑上的会话，并按它此刻有没有运行决定要不要接上事件流。进页面和从后台回来都走这里。 */
  const restart = useCallback(async () => {
    follower.current?.abort();
    const controller = new AbortController();
    follower.current = controller;
    try {
      const [page, sessions] = await Promise.all([loadPhoneTimeline(sessionId), listPhoneSessions(sessionId)]);
      if (controller.signal.aborted) return;
      applyLatest(page);
      setLoaded(true);
      setError('');
      const fresh = sessions.find((item) => item.id === sessionId);
      // 点开一个做完没看的会话：看到了，把标记清掉。
      if (fresh?.finishedAt) acknowledge();
      const active = fresh?.activeRun;
      if (!active) {
        setLive(null);
        return;
      }
      setLive({ runId: active.runId, startedAt: Date.parse(active.startedAt) || Date.now(), status: '正在接回这一轮' });
      await followRun(controller, () => attachRun(active.runId, handleEvent, controller.signal));
    } catch (caught) {
      if (controller.signal.aborted) return;
      setLoaded(true);
      setError(isNetworkError(caught) ? '连不上电脑上的小黑' : (caught as Error).message);
    }
  }, [sessionId, followRun, handleEvent, setLive, acknowledge, applyLatest]);

  useEffect(() => {
    void restart();
    return () => follower.current?.abort();
  }, [restart]);

  // 在电脑上、或者别处在这个会话里开了新的一轮：首页的列表会带上 activeRun，接上去看。
  const listedRunId = session?.activeRun?.runId;
  useEffect(() => {
    if (loaded && listedRunId && !runRef.current) void restart();
    // 只在列表里出现了新的运行时触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listedRunId, loaded]);

  // 锁屏、切 App 回来：事件流多半已经断了，重新对一遍。
  useEffect(() => {
    let hiddenAt = 0;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        return;
      }
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;
      // 刚发出提问、还没拿到运行 id 时别重来：会把这一轮的事件流掐掉。
      const starting = runRef.current !== null && runRef.current.runId === null;
      if (away > RESYNC_AFTER_HIDDEN_MS && !starting) void restart();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [restart]);

  // ---- 滚动：贴着底就跟到最新，往上翻着看就别拽回去 ----
  const scroller = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const [away, setAway] = useState(false);
  const onScroll = () => {
    const element = scroller.current;
    if (!element) return;
    const near = element.scrollHeight - element.scrollTop - element.clientHeight < STICK_PX;
    stuck.current = near;
    setAway(!near);
  };
  // 往前插入了更早的对话：把离底部的距离补回去，人正在看的那段留在原处。要排在「跟到最新」前面。
  useLayoutEffect(() => {
    const element = scroller.current;
    const keep = keepFromBottom.current;
    if (!element || keep === null) return;
    element.scrollTop = element.scrollHeight - keep;
    keepFromBottom.current = null;
  }, [items]);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && stuck.current) element.scrollTop = element.scrollHeight;
  }, [items, run, pending?.approval.id]);

  /** 点「更早的对话」：往前再读几轮，接在现有内容前面。 */
  const loadOlder = useCallback(async () => {
    const first = itemsRef.current[0]?.id;
    if (!first || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await loadPhoneTimeline(sessionId, first);
      // 等的这会儿内容被整个换过（重新对状态、读到了很新的一段）：这一页接不上了，丢掉，人再点一次。
      if (itemsRef.current[0]?.id !== first) return;
      const element = scroller.current;
      keepFromBottom.current = element ? element.scrollHeight - element.scrollTop : null;
      // 人是来往上看的，别让「贴着底就跟到最新」把他拽回去。
      stuck.current = false;
      setItems((current) => [...page.items, ...current]);
      setOlder({ hasMore: page.hasMore, turns: page.olderTurns });
    } catch (caught) {
      setError(isNetworkError(caught) ? '连不上电脑上的小黑，稍后再点一次' : (caught as Error).message);
    } finally {
      setLoadingOlder(false);
    }
  }, [sessionId, loadingOlder]);
  const toBottom = () => {
    const element = scroller.current;
    if (!element) return;
    stuck.current = true;
    element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
  };

  // ---- 发送 ----
  async function send(text: string, images: ImageAttachment[]): Promise<boolean> {
    setError('');
    const live = runRef.current;
    if (live) {
      // 小黑还在做：补充一句，它在当前这步结束后看到。
      if (!live.runId) return false;
      try {
        if ((await steerRun(live.runId, text, images)) === 'ended') {
          setError('这一轮刚好做完了，补充的话没送到。再发一次就是新的一问');
          return false;
        }
        return true;
      } catch (caught) {
        setError((caught as Error).message);
        return false;
      }
    }
    lastSent.current = text;
    setLive({ runId: null, startedAt: Date.now(), status: '小黑正在查看任务' });
    // 这一轮开跑了，上一次中断留下的「继续 / 忽略」提示不再有意义（Host 开跑时也清了标记）。
    setItems((current) => [...current.filter((item) => !(item.kind === 'notice' && item.continuePrompt)), localUserItem(text, images)]);
    stuck.current = true;
    follower.current?.abort();
    const controller = new AbortController();
    follower.current = controller;
    void followRun(controller, () => streamChat(sessionId, text, handleEvent, controller.signal, images));
    return true;
  }

  /** 上次的任务被中断了，点「继续」：发一条「继续」，模型看着半截的上下文往下做（和桌面端一样）。 */
  function continueInterrupted() {
    void send('继续', []);
  }

  /** 点「忽略」：只清掉中断标记和提示，不开新的一轮。 */
  async function ignoreInterrupted() {
    try {
      await clearSessionInterrupted(sessionId);
      setItems((current) => current.filter((item) => !(item.kind === 'notice' && item.continuePrompt)));
      onChangedRef.current();
    } catch (caught) {
      setError(isNetworkError(caught) ? '连不上电脑上的小黑，稍后再试' : (caught as Error).message);
    }
  }

  async function stop() {
    const runId = runRef.current?.runId;
    if (!runId) return;
    try {
      await cancelRun(runId);
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  /** 批确认。没批成返回原因，让抽屉显示出来、确认继续挂着。 */
  async function decide(
    approval: ApprovalView,
    decision: PhoneDecision,
    options: { confirmCode?: string; rule?: string } = {},
  ): Promise<string | null> {
    const runId = runRef.current?.runId;
    if (!runId) return '这一轮已经结束了';
    try {
      await decideApproval(runId, approval.id, decision, options.confirmCode, options.rule);
      return null;
    } catch (caught) {
      // 确认码输错会累计，可能刚好被锁定：把状态刷新一下，抽屉里的提示才对得上。
      onMeChanged();
      return isNetworkError(caught) ? '连不上电脑上的小黑，稍后再试' : (caught as Error).message;
    }
  }

  const running = run !== null;
  const currentModel = session?.modelId ?? models.defaultModel;
  const showSheet = pending !== undefined && dismissed !== pending.approval.id;

  return (
    <div className="m-screen">
      <header className="m-header">
        <button type="button" className="m-icon-button" aria-label="返回" onClick={onBack}>
          <ArrowLeft size={22} />
        </button>
        <div className="m-header-text">
          <h1 className="m-title">{session?.title ?? '会话'}</h1>
          <p className={`m-status${pending ? ' is-waiting' : ''}`}>
            {run ? <span className={`m-dot ${pending ? 'is-waiting' : 'is-running'}`} aria-hidden /> : null}
            {run ? run.status : session ? `${scopeName(session, workspaces)} · ${modelLabel(currentModel)}` : ''}
          </p>
        </div>
        <button
          type="button"
          className="m-icon-button"
          aria-label="会话设置"
          onClick={() => {
            onModelsNeeded();
            setSettingsOpen(true);
          }}
        >
          <SlidersHorizontal size={20} />
        </button>
      </header>

      {error ? (
        <p className="m-banner is-error" role="alert">
          <span>{error}</span>
          <button type="button" className="m-icon-button is-small" aria-label="关闭提示" onClick={() => setError('')}>
            <X size={16} />
          </button>
        </p>
      ) : null}

      <div className="m-scroll m-conversation" ref={scroller} onScroll={onScroll}>
        {!loaded ? <p className="m-loading">正在读取…</p> : null}
        {loaded && older.hasMore ? (
          <button type="button" className="m-load-older" disabled={loadingOlder} onClick={() => void loadOlder()}>
            {loadingOlder ? '正在读取…' : `更早的对话（还有 ${older.turns} 轮）`}
          </button>
        ) : null}
        {loaded && items.length === 0 ? <p className="m-loading">还没有内容。在下面写点什么，让小黑开始。</p> : null}
        <Timeline
          sessionId={sessionId}
          items={items}
          running={running}
          root={root}
          onOpenApproval={() => setDismissed(null)}
          onContinue={continueInterrupted}
          onIgnoreInterrupted={() => void ignoreInterrupted()}
        />
      </div>

      {away ? (
        <button type="button" className="m-to-bottom" aria-label="回到最新" onClick={toBottom}>
          <ArrowDown size={18} />
        </button>
      ) : null}

      {pending && !showSheet ? (
        <button type="button" className="m-pending-bar" onClick={() => setDismissed(null)}>
          等你确认：{pending.approval.title}
        </button>
      ) : null}

      <MobileComposer
        running={running}
        starting={run !== null && run.runId === null}
        restore={restore}
        onSend={send}
        onStop={() => void stop()}
      />

      {settingsOpen ? (
        <SessionSettingsSheet
          model={currentModel}
          enabled={models.enabled}
          onPickModel={(ref) => onPickModel(sessionId, ref)}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}

      {showSheet && pending ? (
        <ApprovalSheet
          key={pending.approval.id}
          approval={pending.approval}
          me={me}
          onDecide={(decision, options) => decide(pending.approval, decision, options)}
          onClose={() => setDismissed(pending.approval.id)}
        />
      ) : null}
    </div>
  );
}

/** 时间线里第一条还在等人批的确认。 */
function firstPending(items: TimelineItem[]): { approval: ApprovalView } | undefined {
  for (const item of items) {
    if (item.kind === 'tool' && item.approval?.state === 'pending') return { approval: item.approval };
  }
  return undefined;
}

type MobileComposerProps = {
  running: boolean;
  /** 提问刚发出、还没拿到运行 id：这时不能再发。 */
  starting: boolean;
  /** 上一次没发出去的话。输入框是空的时候放回去。 */
  restore: { text: string; nonce: number } | null;
  onSend(text: string, images: ImageAttachment[]): Promise<boolean>;
  onStop(): void;
};

/** 输入框里的一张图：选中就先显示缩略图，压好了才有能发出去的内容。 */
type DraftImage = {
  id: string;
  /** 文件名：图解不开时用它说清楚是哪一张。 */
  name?: string;
  /** 缩略图地址。先指向刚选中的原文件，压好后换成压出来的那张。 */
  url: string;
  /** 还在压。这期间不让发送，免得漏掉没压完的图。 */
  reading: boolean;
  /** 压好的内容，reading 为 false 之后才有。 */
  image?: PendingImage;
};

/** 同时压几张：相册原图一次全解开会把手机内存顶满，两张一轮已经够快。 */
const PREPARE_PARALLEL = 2;
/** 输入框最多长到多高，再多在里面滚。和 mobile.css 里 .m-input 的 max-height 保持一致。 */
const INPUT_MAX_HEIGHT = 200;

function MobileComposer({ running, starting, restore, onSend, onStop }: MobileComposerProps) {
  const [text, setText] = useState('');
  const [drafts, setDraftsState] = useState<DraftImage[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  /*
   * 压缩是异步的：图片列表的真身放在 ref 里，state 只负责渲染。
   * 这样连点两次选图时能马上算出还剩几个位置，组件卸载后也不会再往回塞。
   */
  const draftsRef = useRef<DraftImage[]>([]);
  const alive = useRef(true);
  const commitDrafts = (change: (current: readonly DraftImage[]) => DraftImage[]) => {
    draftsRef.current = change(draftsRef.current);
    setDraftsState(draftsRef.current);
  };

  // 走的时候把还没发出去的预览地址放掉；发送、单张移除时已经放过，重复放是空操作。
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      for (const draft of draftsRef.current) URL.revokeObjectURL(draft.url);
      draftsRef.current = [];
    };
  }, []);

  useEffect(() => {
    if (restore) setText((current) => (current === '' ? restore.text : current));
  }, [restore]);

  // 随内容长高，最多到 INPUT_MAX_HEIGHT，再多在里面滚。placeholder 切换时也算一次，免得高度停在旧状态。
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, INPUT_MAX_HEIGHT)}px`;
  }, [text, running]);

  /**
   * 选好（或粘贴）的图：先把缩略图摆出来，再在后台压。
   * 手机上大图都要压一会儿，等压完才出现会让人以为没选上，再点一次。
   */
  async function attach(files: readonly File[]) {
    if (files.length === 0) return;
    setProblem('');
    const room = Math.max(0, MAX_IMAGES - draftsRef.current.length);
    const chosen = files.slice(0, room);
    if (chosen.length === 0) {
      setProblem(`最多 ${MAX_IMAGES} 张图，先去掉一张再选`);
      return;
    }
    if (chosen.length < files.length) setProblem(`最多 ${MAX_IMAGES} 张图，多的没加`);
    // 不按 file.type 过滤：手机相册 / 文件选择器给的图，类型可能是空的、HEIC 之类，按类型筛会把它们静默丢掉。
    // 真不是图片的，prepareImage 解不开，压完再把它去掉并说一声。
    const added: DraftImage[] = chosen.map((file) => ({
      id: `draft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ...(file.name ? { name: file.name } : {}),
      url: URL.createObjectURL(file),
      reading: true,
    }));
    commitDrafts((current) => [...current, ...added]);

    const failed: string[] = [];
    let next = 0;
    const worker = async () => {
      while (next < chosen.length) {
        const index = next++;
        const file = chosen[index]!;
        const draft = added[index]!;
        let image: PendingImage;
        try {
          image = await prepareImage(file, PHONE_IMAGE);
        } catch (caught) {
          URL.revokeObjectURL(draft.url);
          if (!alive.current) continue;
          commitDrafts((current) => current.filter((item) => item.id !== draft.id));
          failed.push((caught as Error).message);
          setProblem(failed.length === 1 ? failed[0]! : `${failed.length} 张图没读出来，换一张试试`);
          continue;
        }
        URL.revokeObjectURL(draft.url);
        // 压完时人可能已经把这个会话关了，或者把这张图删了：预览地址不能留着。
        if (!alive.current || !draftsRef.current.some((item) => item.id === draft.id)) {
          URL.revokeObjectURL(image.url);
          continue;
        }
        commitDrafts((current) => current.map((item) => (item.id === draft.id ? { ...item, url: image.url, reading: false, image } : item)));
      }
    };
    await Promise.all(Array.from({ length: Math.min(PREPARE_PARALLEL, chosen.length) }, worker));
  }

  function remove(id: string) {
    const draft = draftsRef.current.find((item) => item.id === id);
    if (draft) URL.revokeObjectURL(draft.url);
    commitDrafts((current) => current.filter((item) => item.id !== id));
  }

  async function submit() {
    if (!ready) return;
    setBusy(true);
    const sent = await onSend(text.trim(), images.map(toAttachment));
    setBusy(false);
    if (!sent) return;
    // 发出去了：预览地址连同图片一起清掉。
    for (const draft of drafts) URL.revokeObjectURL(draft.url);
    commitDrafts(() => []);
    setText('');
  }

  const images = drafts.flatMap((draft) => (draft.image ? [draft.image] : []));
  // 还有图在压就先不让发：现在发出去会漏掉没压完的那几张。
  const ready = canSend(text, images.length) && images.length === drafts.length && !starting && !busy;
  return (
    <div className="m-composer">
      {problem ? <p className="m-error m-composer-problem">{problem}</p> : null}
      {drafts.length > 0 ? (
        <ul className="m-attachments">
          {drafts.map((draft) => (
            <li key={draft.id}>
              <img src={draft.url} alt={draft.name ?? '图片'} />
              {draft.reading ? <span className="m-attachment-veil" aria-hidden /> : null}
              <button type="button" aria-label={draft.name ? `移除图片：${draft.name}` : '移除图片'} onClick={() => remove(draft.id)}>
                <X size={13} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="m-composer-row">
        <input
          ref={picker}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            // 清空：连着选同一张图也要能触发 change。
            event.target.value = '';
            void attach(files);
          }}
        />
        <button
          type="button"
          className="m-icon-button"
          aria-label="添加图片"
          disabled={drafts.length >= MAX_IMAGES}
          onClick={() => picker.current?.click()}
        >
          <ImagePlus size={22} />
        </button>
        <textarea
          ref={field}
          className="m-input"
          rows={1}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onPaste={(event) => {
            const files = imageFilesFrom(event.clipboardData);
            if (files.length === 0) return;
            event.preventDefault();
            void attach(files);
          }}
          placeholder={running ? '补充一句，小黑会看到' : '告诉小黑你想做什么'}
          enterKeyHint="send"
          autoComplete="off"
        />
        {running && !ready ? (
          <button type="button" className="m-send is-stop" aria-label="停止" disabled={starting} onClick={onStop}>
            <Square size={16} fill="currentColor" />
          </button>
        ) : (
          <button type="button" className="m-send" aria-label={running ? '补充' : '发送'} disabled={!ready} onClick={() => void submit()}>
            {busy ? <LoaderCircle size={20} className="m-spin" /> : <ArrowUp size={20} />}
          </button>
        )}
      </div>
    </div>
  );
}
