import type { HostEvent, ImageAttachment, TimelineItem } from '../../../src/desktop/protocol.ts';
import { sameUserText } from './skill-menu.ts';

/** 发出去还没被 Host 确认的提问，id 用这个前缀，收到 message.user 后替换掉。 */
export const LOCAL_USER_PREFIX = 'local-';
/** 同一毫秒里发两条（提问后马上插话）也不重名：插话没送到时要按 id 把它从时间线里拿掉。 */
let localSeq = 0;

export function localUserItem(text: string, images?: ImageAttachment[]): TimelineItem {
  return {
    id: `${LOCAL_USER_PREFIX}${Date.now()}-${++localSeq}`,
    kind: 'user',
    text,
    timestamp: Date.now(),
    ...(images && images.length > 0 ? { images } : {}),
  };
}

/** 提问没开起来（比如 409 已有任务在跑）时撤掉这条先画上去的本地占位；Host 已确认的条目不动。 */
export function dropLocalUserItem(items: TimelineItem[], localId: string): TimelineItem[] {
  if (!localId.startsWith(LOCAL_USER_PREFIX)) return items;
  if (!items.some((item) => item.id === localId)) return items;
  return items.filter((item) => item.id !== localId);
}

export function applyHostEvent(items: TimelineItem[], event: HostEvent): TimelineItem[] {
  switch (event.type) {
    case 'message.user': {
      // 去掉同样文字的本地占位，换成 Host 的正式条目。skill 调用在 Host 那边拆成了名字和参数，按「/名字 参数」比。
      const rest = items.filter(
        (item) => !(item.id.startsWith(LOCAL_USER_PREFIX) && item.kind === 'user' && sameUserText(item.text, event.item)),
      );
      return upsert(rest, event.item);
    }
    case 'message.started':
    case 'notice':
      return upsert(items, event.item);
    case 'tool.started': {
      const withTool = upsert(items, event.item);
      const action = browserActionFor(event.item.name, event.item.args);
      return action ? upsertBrowserCard(withTool, event.item, action) : withTool;
    }
    case 'message.delta':
      // 切回正在跑的会话时可能错过了 message.started，补一条。
      if (!items.some((item) => item.id === event.messageId)) {
        return [...items, { id: event.messageId, kind: 'assistant', text: event.delta, timestamp: Date.now(), state: 'streaming' }];
      }
      return items.map((item) =>
        item.kind === 'assistant' && item.id === event.messageId
          ? { ...item, text: item.text + event.delta, state: 'streaming' }
          : item,
      );
    case 'message.thinking':
      if (!items.some((item) => item.id === event.messageId)) {
        return [
          ...items,
          { id: event.messageId, kind: 'assistant', text: '', thinking: event.delta, timestamp: Date.now(), state: 'streaming' },
        ];
      }
      return items.map((item) =>
        item.kind === 'assistant' && item.id === event.messageId ? { ...item, thinking: (item.thinking ?? '') + event.delta } : item,
      );
    case 'message.completed': {
      const completed = {
        text: event.text,
        // 以结束时的为准：隐去的、截断的都按 Host 给的来，没有就清掉流式拼出来的。
        thinking: event.thinking,
        durationMs: event.durationMs,
        state: event.error ? ('error' as const) : ('complete' as const),
        stopReason: event.stopReason,
        usage: event.usage,
        ...(event.error ? { error: event.error } : {}),
        ...(event.entryId ? { entryId: event.entryId } : {}),
      };
      if (!items.some((item) => item.id === event.messageId)) {
        return [...items, { id: event.messageId, kind: 'assistant', timestamp: Date.now(), ...completed }];
      }
      return items.map((item) => {
        if (item.kind !== 'assistant' || item.id !== event.messageId) return item;
        const next = { ...item, ...completed };
        // 这次没有错就清掉上一次留下来的，不然自动续写接上后还会挂着旧的报错。
        if (!event.error) delete next.error;
        return next;
      });
    }
    case 'message.entry':
      // 回复落盘后才有条目 id，补到已有的那条上；找不到（比如还没收到这条）就不动。
      return items.map((item) =>
        item.kind === 'assistant' && item.id === event.messageId ? { ...item, entryId: event.entryId } : item,
      );
    case 'tool.completed': {
      const updated = items.map((item) =>
        item.kind === 'tool' && item.toolCallId === event.toolCallId
          ? {
              ...item,
              state: event.isError ? ('error' as const) : ('complete' as const),
              output: event.output,
              ...(event.diff ? { diff: event.diff } : {}),
            }
          : item,
      );
      if (!event.isError) return updated;
      // 浏览器操作失败了：卡片上那一步也标红，不用点开工具结果才知道。
      const tool = items.find((item) => item.kind === 'tool' && item.toolCallId === event.toolCallId);
      if (!tool || tool.kind !== 'tool' || !tool.name.startsWith('browser_')) return updated;
      return updated.map((item) => {
        if (item.kind !== 'browser' || item.state !== 'live' || item.actions.length === 0) return item;
        const actions = item.actions.slice();
        const last = actions[actions.length - 1]!;
        actions[actions.length - 1] = { ...last, error: true };
        return { ...item, actions };
      });
    }
    case 'approval.requested': {
      // pi 的 tool_call 钩子跑在工具执行之前，确认常常比 tool.started 先到。
      // 这时先补一张占位卡片，否则这次确认会因为找不到宿主条目被丢掉，界面上就只剩「等你确认」。
      if (!items.some((item) => item.kind === 'tool' && item.toolCallId === event.toolCallId)) {
        return [
          ...items,
          {
            id: `tool-${event.toolCallId}`,
            kind: 'tool',
            toolCallId: event.toolCallId,
            name: event.approval.toolName ?? event.approval.title,
            timestamp: Date.now(),
            state: 'running',
            approval: event.approval,
          },
        ];
      }
      return items.map((item) =>
        item.kind === 'tool' && item.toolCallId === event.toolCallId ? { ...item, approval: event.approval } : item,
      );
    }
    case 'approval.resolved':
      return items.map((item) =>
        item.kind === 'tool' && item.toolCallId === event.toolCallId && item.approval?.id === event.approvalId
          ? { ...item, approval: { ...item.approval, state: event.decision } }
          : item,
      );
    case 'run.failed':
      return settle(items, event.error);
    case 'run.cancelled':
      return settle(items, '已停止');
    case 'run.completed':
      return settle(items);
    default:
      return items;
  }
}

/**
 * 历史加载回来时会话已经开跑（刚切过来就发了问）：历史在前，已经画上的条目里历史没有的接在后面。
 * 事件里的 id 和历史加载一致（见 server.ts 的 forwardEvent），按 id 去重。
 */
export function mergeLoaded(loaded: TimelineItem[], live: TimelineItem[] | undefined): TimelineItem[] {
  if (!live || live.length === 0) return loaded;
  const ids = new Set(loaded.map((item) => item.id));
  return [...loaded, ...live.filter((item) => !ids.has(item.id))];
}

/** 界面上真正要画出来的条目：去掉没有文字、没有思考、也没在生成的空助手消息（通常是只发起了工具调用的那一轮）。 */
export function visibleTimeline(items: TimelineItem[]): TimelineItem[] {
  return items.filter(
    (item) =>
      item.kind !== 'assistant' || item.state === 'streaming' || Boolean(item.text) || Boolean(item.thinking) || Boolean(item.error),
  );
}

type ToolItem = Extract<TimelineItem, { kind: 'tool' }>;
type AssistantItem = Extract<TimelineItem, { kind: 'assistant' }>;

/** 一段思考，挂在工序轨上当一步。id 跟着它所在的回复走，正文出来以后也不变。 */
export type ThoughtStep = {
  kind: 'thought';
  id: string;
  text: string;
  /** 还在往外出字：这条回复在生成、还没出正文，后面也还没有别的步骤。 */
  live: boolean;
};

export type RailStep = ToolItem | ThoughtStep;

/** 一轮（一次提问到下一次提问）跑完后的汇总，显示在这一轮最后一条回复下面。 */
export type TurnSummary = {
  /** 模型响应次数：一次响应就是 agent loop 的一圈，一条回复里并发几个工具调用也只算一圈。 */
  turns: number;
  /** 工具调用次数，不算思考；并发调用各算一次，所以不会少于 turns。 */
  tools: number;
  /**
   * 这一轮的新输入 token 合计：每次请求里没命中缓存、要重新处理的部分，即 input_tokens + 写进缓存的。
   * 缓存过期后整段上下文重发，这里就是那一大段；缓存一直命中时只有新增的消息和工具结果。
   */
  input: number;
  /** 这一轮所有回复里命中缓存的输入 token 合计，含在请求里但不重复计费。 */
  cacheRead: number;
  /** 这一轮所有回复的输出 token 合计。 */
  output: number;
  /** 从提问到最后一条回复结束；旧记录没有回复耗时，算不准时没有。 */
  durationMs?: number;
};

export type TimelineBlock =
  | {
      kind: 'entry';
      item: Exclude<TimelineItem, { kind: 'tool' }>;
      /** 这一轮最后一条回复带上本轮汇总；没跑完的那一轮没有。 */
      summary?: TurnSummary;
    }
  | {
      kind: 'rail';
      id: string;
      items: RailStep[];
      /** 折起来只显示步数。有还在跑、等确认、还在思考的步骤时不折。 */
      folded: boolean;
    };

/** 少于这么多步的轨不折：折起来也省不了地方。 */
const FOLD_MIN_STEPS = 2;

/**
 * 把时间线切成「条目」和「工序轨」：连续的工具调用和思考合成一条轨，回复正文、提问、提示是条目。
 * 一条回复的思考排在它的正文前面。
 * 折叠：旧轮次的轨都折起来；正在看的这一轮只展开最后一条轨，前面的折起来，步骤多了也能一眼看到在做什么。
 * running 表示最后一轮还没跑完，这一轮不出汇总。
 */
export function groupTimeline(items: TimelineItem[], running = false): TimelineBlock[] {
  const summaries = turnSummaries(items, running);
  const blocks: TimelineBlock[] = [];
  let steps: RailStep[] = [];
  const flush = () => {
    if (steps.length === 0) return;
    blocks.push({ kind: 'rail', id: steps[0].id, items: steps, folded: false });
    steps = [];
  };

  items.forEach((item, index) => {
    if (item.kind === 'tool') {
      steps.push(item);
      return;
    }
    if (item.kind === 'assistant') {
      if (item.thinking) {
        steps.push({ kind: 'thought', id: `${item.id}-thinking`, text: item.thinking, live: isThinkingLive(items, index) });
      }
      // 没正文的回复（只发起了工具调用、还在想）不单独成条，前后的步骤接成一条轨。
      if (!item.text && !item.error) return;
    }
    flush();
    const summary = item.kind === 'assistant' ? summaries.get(item.id) : undefined;
    blocks.push(summary ? { kind: 'entry', item, summary } : { kind: 'entry', item });
  });
  flush();

  markFolded(blocks);
  return blocks;
}

function isThinkingLive(items: TimelineItem[], index: number): boolean {
  const item = items[index] as AssistantItem;
  if (item.state !== 'streaming' || item.text) return false;
  return !items.slice(index + 1).some((next) => next.kind === 'tool' || next.kind === 'assistant');
}

function markFolded(blocks: TimelineBlock[]): void {
  let lastUser = -1;
  let lastRail = -1;
  blocks.forEach((block, index) => {
    if (block.kind === 'entry' && block.item.kind === 'user') lastUser = index;
    if (block.kind === 'rail') lastRail = index;
  });
  // 只有最后一轮自己的最后一条轨展开；最后一轮没调工具时，上一轮的轨照样折。
  const expanded = lastRail > lastUser ? lastRail : -1;
  blocks.forEach((block, index) => {
    if (block.kind !== 'rail' || index === expanded || block.items.length < FOLD_MIN_STEPS) return;
    const live = block.items.some((step) =>
      step.kind === 'thought' ? step.live : step.state === 'running' || step.approval?.state === 'pending',
    );
    block.folded = !live;
  });
}

/**
 * 指挥官对话只留人话：把思考、工具步骤和每轮用量统计都去掉，只留回复正文、提问、提示，
 * 以及要用户拍板的确认（待确认的闸门不能丢，不然确认没地方点）。
 */
export function quietBlocks(blocks: TimelineBlock[]): TimelineBlock[] {
  const out: TimelineBlock[] = [];
  for (const block of blocks) {
    if (block.kind === 'rail') {
      const gates = block.items.filter((item) => item.kind === 'tool' && item.approval?.state === 'pending');
      if (gates.length > 0) out.push({ ...block, items: gates, folded: false });
      continue;
    }
    // 一轮的用量汇总（轮次 / token / 费用）不进对话。
    out.push(block.summary ? { kind: 'entry', item: block.item } : block);
  }
  return out;
}

/** 按提问切成轮，每一轮跑完后把汇总记在这一轮最后一条有正文的回复上。 */
function turnSummaries(items: TimelineItem[], running: boolean): Map<string, TurnSummary> {
  const turns: TimelineItem[][] = [];
  let current: TimelineItem[] = [];
  for (const item of items) {
    if (item.kind === 'user' && current.length > 0) {
      turns.push(current);
      current = [];
    }
    current.push(item);
  }
  if (current.length > 0) turns.push(current);
  if (running) turns.pop();

  const result = new Map<string, TurnSummary>();
  for (const turn of turns) {
    const assistants = turn.filter((item): item is AssistantItem => item.kind === 'assistant');
    const anchor = assistants.findLast((item) => Boolean(item.text) || Boolean(item.error));
    if (!anchor) continue;
    const tools = turn.filter((item) => item.kind === 'tool').length;
    let input = 0;
    let cacheRead = 0;
    let output = 0;
    for (const item of assistants) {
      input += (item.usage?.input ?? 0) + (item.usage?.cacheWrite ?? 0);
      cacheRead += item.usage?.cacheRead ?? 0;
      output += item.usage?.output ?? 0;
    }
    const question = turn[0].kind === 'user' ? turn[0] : undefined;
    const last = assistants.at(-1);
    // 结束时刻：回复自带耗时就是开始时刻加耗时。pi 在运行被中止时自己造的那条中止回复没有耗时，
    // 它的时间戳就是停下的时刻。别的旧记录算不准，就不显示。
    const endedAt =
      last?.durationMs !== undefined ? last.timestamp + last.durationMs : last?.stopReason === 'aborted' ? last.timestamp : undefined;
    const durationMs = question && endedAt !== undefined ? endedAt - question.timestamp : undefined;
    result.set(anchor.id, {
      turns: assistants.length,
      tools,
      input,
      cacheRead,
      output,
      ...(durationMs !== undefined && durationMs > 0 ? { durationMs } : {}),
    });
  }
  return result;
}

/** 一轮跑完后取回的记忆改动接在时间线末尾。打开会话时历史里已经带上了的，不重复加。 */
export function addMemoryItem(items: TimelineItem[], memory: Extract<TimelineItem, { kind: 'memory' }>): TimelineItem[] {
  return items.some((item) => item.id === memory.id) ? items : [...items, memory];
}

/** 有没有正在等用户点的确认。 */
export function pendingApprovals(items: TimelineItem[]): number {
  return items.filter((item) => item.kind === 'tool' && item.approval?.state === 'pending').length;
}

function upsert(items: TimelineItem[], next: TimelineItem): TimelineItem[] {  const existing = items.find((item) => item.id === next.id);
  if (!existing) return [...items, next];
  // 占位卡片等到了正式条目（tool.started）：换成带参数的版本，但挂在身上的确认要留住。
  if (existing.kind === 'tool' && existing.approval && next.kind === 'tool') {
    return items.map((item) => (item.id === next.id ? { ...next, approval: existing.approval } : item));
  }
  return items;
}

type BrowserItem = Extract<TimelineItem, { kind: 'browser' }>;

/** 浏览器工具在卡片上写的那一行；返回 null 表示不记（读页面这种太碎，只留动作）。 */
function browserActionFor(name: string, args: unknown): { text: string; url?: string } | null {
  const record = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  const url = typeof record.url === 'string' ? record.url : undefined;
  switch (name) {
    case 'browser_open':
      return url ? { text: `打开 ${shortUrl(url)}`, url } : { text: '打开浏览器' };
    case 'browser_navigate':
      return url ? { text: `导航到 ${shortUrl(url)}`, url } : { text: '导航' };
    case 'browser_click':
      return { text: typeof record.selector === 'string' ? `点击 ${clipText(record.selector, 40)}` : '点击元素' };
    case 'browser_type':
      return { text: typeof record.text === 'string' ? `输入「${clipText(record.text, 30)}」` : '输入文字' };
    case 'browser_wait_for':
      return { text: typeof record.text === 'string' ? `等待「${clipText(record.text, 20)}」出现` : '等待页面' };
    default:
      return null;
  }
}

/** 一张卡片跟着这一轮变：已有正在显示的卡片就接在后面，没有再开一张。 */
function upsertBrowserCard(
  items: TimelineItem[],
  tool: ToolItem,
  action: { text: string; url?: string },
): TimelineItem[] {
  const index = items.findLastIndex((item) => item.kind === 'browser' && item.state === 'live');
  const step = { text: action.text, timestamp: tool.timestamp };
  if (index < 0) {
    const card: BrowserItem = {
      id: `browser-${tool.toolCallId}`,
      kind: 'browser',
      timestamp: tool.timestamp,
      url: action.url ?? '',
      actions: [step],
      state: 'live',
    };
    return [...items, card];
  }
  return items.map((item, position) =>
    position === index && item.kind === 'browser'
      ? {
          ...item,
          ...(action.url ? { url: action.url } : {}),
          actions: [...item.actions, step],
        }
      : item,
  );
}

/** 卡片上的网页自己报上来的地址、标题。 */
export function patchBrowserCard(
  items: TimelineItem[],
  id: string,
  patch: { url?: string; title?: string },
): TimelineItem[] {
  return items.map((item) => (item.kind === 'browser' && item.id === id ? { ...item, ...patch } : item));
}

/** 点开一张收起来的卡片：重新显示网页。 */
export function reopenBrowserCard(items: TimelineItem[], id: string): TimelineItem[] {
  return items.map((item) => (item.kind === 'browser' && item.id === id ? { ...item, state: 'live' as const } : item));
}

/** 关掉卡片上的网页：留下记录，网页不再显示。 */
export function closeBrowserCard(items: TimelineItem[], id: string): TimelineItem[] {
  return items.map((item) => (item.kind === 'browser' && item.id === id ? { ...item, state: 'done' as const } : item));
}

function shortUrl(url: string): string {
  const text = url.replace(/^https?:\/\//, '').replace(/\/$/, '');
  return text.length > 48 ? `${text.slice(0, 48)}…` : text;
}

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 一次运行结束：还在转圈的回复和工具停下，没点的确认作废，浏览器卡片收成摘要。 */
function settle(items: TimelineItem[], error?: string): TimelineItem[] {
  return items.map((item) => {
    if (item.kind === 'assistant' && item.state === 'streaming') {
      // 流式中被收尾的回复没等到 message.completed，耗时记成从开始到现在，这一轮的用时才算得出来。
      const durationMs = item.durationMs ?? Math.max(0, Date.now() - item.timestamp);
      return error ? { ...item, durationMs, state: 'error' as const, error } : { ...item, durationMs, state: 'complete' as const };
    }
    if (item.kind === 'tool' && item.state === 'running') {
      return { ...item, state: 'error' as const, ...(item.approval?.state === 'pending' ? { approval: { ...item.approval, state: 'deny' as const } } : {}) };
    }
    if (item.kind === 'browser' && item.state === 'live') {
      return { ...item, state: 'done' as const };
    }
    return item;
  });
}
