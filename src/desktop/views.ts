// pi 会话记录 → 界面时间线。实时事件（server.ts）和历史加载用同一套 id，刷新后条目对得上。
import type { AssistantMessage, ImageContent, Message, ToolResultMessage, Usage, UserMessage } from '@earendil-works/pi-ai';
import { calculateContextTokens } from '@earendil-works/pi-coding-agent';
import type { ImageAttachment, TimelineItem, UsageView } from './protocol.ts';
import { skillInvocation } from '../skill-command.ts';

/** SessionManager.getBranch() 的条目，只用到这几个字段。 */
export type SessionEntryLike = {
  type: string;
  id: string;
  timestamp?: string;
  message?: { role?: string };
  tokensBefore?: number;
};

const TOOL_OUTPUT_LIMIT = 12_000;
const THINKING_LIMIT = 12_000;

/**
 * pi 发现回复撞上输出上限、工具参数可能被截断时补的 toolResult 文案。
 * 那次调用没有执行，模型收到这句话后会重发完整参数。
 */
const TRUNCATED_TOOL_RESULT = 'was not executed: the response hit the output token limit';

/** 这条工具结果是不是「参数被截断、没有执行、等模型重发」的那条。 */
export function isTruncatedToolResult(text: string): boolean {
  return text.includes(TRUNCATED_TOOL_RESULT);
}

/** 这种没执行的截断调用在界面上要说的话（不按失败标红）。 */
export const TRUNCATED_TOOL_TEXT = '这次调用的参数超过单次回复长度上限，被截断了，没有执行；模型随后会重新发起一次完整调用。';

export function entriesToTimeline(entries: readonly SessionEntryLike[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  const toolArgs = new Map<string, unknown>();
  const seen = new Set<string>();
  // 上一条被长度上限截断的回复在 items 里的位置：后面紧跟着续写出来的回复时并进它。
  // 中间出现提问、工具结果或压缩提示就断开（用户手动回「继续」也算新的一轮）。
  let continuation: number | undefined;
  const push = (item: TimelineItem) => {
    // 同一毫秒的两条消息 id 会重复，补上序号。
    let id = item.id;
    for (let n = 2; seen.has(id); n++) id = `${item.id}-${n}`;
    seen.add(id);
    items.push({ ...item, id });
  };

  for (const entry of entries) {
    if (entry.type === 'compaction') {
      push(compactionNotice(entry.id, Date.parse(entry.timestamp ?? '') || 0, entry.tokensBefore));
      continuation = undefined;
      continue;
    }
    if (entry.type !== 'message' || !entry.message) continue;
    const message = entry.message as Message;
    if (message.role === 'user') {
      continuation = undefined;
      const text = userText(message);
      // 只贴了一张图、没写字的提问也要留着。entryId 是这条消息在会话记录里的条目 id，分叉时指回它。
      if (text.trim() || userImages(message).length > 0) push({ ...userItem(message), entryId: entry.id });
    } else if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'toolCall') toolArgs.set(block.id, block.arguments);
      }
      if (continuation !== undefined) {
        const previous = items[continuation];
        if (previous?.kind === 'assistant') {
          items[continuation] = mergeContinued(previous, message, entry.id);
          if (message.stopReason !== 'length') continuation = undefined;
          continue;
        }
      }
      push({ ...assistantToTimeline(message), entryId: entry.id });
      continuation = message.stopReason === 'length' ? items.length - 1 : undefined;
    } else if (message.role === 'toolResult') {
      continuation = undefined;
      push(toolToTimeline(message, toolArgs.get(message.toolCallId)));
    }
  }
  return items;
}

export function userItem(message: UserMessage): Extract<TimelineItem, { kind: 'user' }> {
  const images = userImages(message);
  const text = userText(message);
  const invocation = skillInvocation(text);
  return {
    id: `user-${message.timestamp}`,
    kind: 'user',
    text: invocation ? invocation.text : text,
    timestamp: message.timestamp,
    ...(images.length > 0 ? { images } : {}),
    ...(invocation ? { skill: invocation.skill } : {}),
  };
}

/** 消息里随文本一起的图片块。只认带 data 的，和界面约定一致。 */
export function userImages(message: UserMessage): ImageAttachment[] {
  if (typeof message.content === 'string') return [];
  return message.content
    .filter((block): block is ImageContent => block.type === 'image')
    .filter((block) => Boolean(block.data))
    .map((block) => ({ data: block.data, mimeType: block.mimeType }));
}

export function assistantToTimeline(message: AssistantMessage): Extract<TimelineItem, { kind: 'assistant' }> {
  const error = assistantError(message);
  const thinking = assistantThinking(message);
  return {
    id: assistantId(message),
    kind: 'assistant',
    text: assistantText(message),
    ...(thinking ? { thinking } : {}),
    timestamp: message.timestamp,
    ...(message.durationMs === undefined ? {} : { durationMs: message.durationMs }),
    state: error ? 'error' : 'complete',
    stopReason: message.stopReason,
    usage: usageView(message.usage),
    ...(error ? { error } : {}),
  };
}

/** 回复下方的用量行和右侧栏的上下文用量共用。上下文按 pi 判断要不要压缩的同一个算法。 */
export function usageView(usage: Usage): UsageView {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    contextTokens: calculateContextTokens(usage),
  };
}

export function toolToTimeline(message: ToolResultMessage, args?: unknown): Extract<TimelineItem, { kind: 'tool' }> {
  const raw = toolText(message);
  // 参数被截断、没有执行的调用不算失败：模型马上会重新发一次完整的，这里用中文说明代替报错原文。
  const truncated = Boolean(message.isError) && isTruncatedToolResult(raw);
  const diff = truncated ? undefined : toolDiff(message.details);
  return {
    id: toolItemId(message.toolCallId),
    kind: 'tool',
    toolCallId: message.toolCallId,
    name: message.toolName,
    timestamp: message.timestamp,
    state: message.isError && !truncated ? 'error' : 'complete',
    ...(!truncated && args !== undefined ? { args } : {}),
    output: clip(truncated ? TRUNCATED_TOOL_TEXT : raw),
    ...(diff ? { diff } : {}),
  };
}

export function compactionNotice(id: string, timestamp: number, tokensBefore?: number): Extract<TimelineItem, { kind: 'notice' }> {
  const size = typeof tokensBefore === 'number' && tokensBefore > 0 ? `（约 ${Math.round(tokensBefore / 1000)}k token）` : '';
  return {
    id: `notice-${id}`,
    kind: 'notice',
    // 自动和手动压缩共用这句：pi 的压缩记录里没记是哪种，回放历史时分不出来。
    text: `之前的对话${size}已整理成摘要，后面基于摘要继续。`,
    timestamp,
  };
}

/**
 * 上一轮没跑完就停了（应用被关掉、Host 崩了，或被防打转、轮数上限自动停下）：打开会话时在末尾说一句，并给一个「继续」。
 * reason 是自动停下时那句说明；没有就是应用退出造成的。
 * 那一轮的工具调用和回复都是半截的，光看对话看不出发生了什么。
 */
export function interruptedNotice(interruptedAt: string, reason?: string): Extract<TimelineItem, { kind: 'notice' }> {
  const started = Date.parse(interruptedAt);
  return {
    id: `notice-interrupted-${interruptedAt}`,
    kind: 'notice',
    text: reason || '上次的任务在小黑退出时中断了，这一轮没有跑完。',
    timestamp: Number.isFinite(started) ? started : Date.now(),
    continuePrompt: true,
  };
}

/** 停止、出错算出错状态，界面上要说清楚。被长度上限截断的不算：自动续写会把它接上（见上面的合并），
 * 续不上的由对话末尾带「继续」的提示条说。 */
export function assistantError(message: AssistantMessage): string | undefined {
  if (message.stopReason === 'aborted') return '已停止';
  if (message.stopReason === 'error') return message.errorMessage || '模型请求失败';
  return undefined;
}

export function assistantId(message: { timestamp: number }): string {
  return `assistant-${message.timestamp}`;
}

export function toolItemId(toolCallId: string): string {
  return `tool-${toolCallId}`;
}

export function assistantText(message: AssistantMessage): string {
  return message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

/** 思考内容。被安全过滤隐去的块只有密文，不显示。太长的截掉：历史加载时每条回复都要带上。 */
export function assistantThinking(message: AssistantMessage): string {
  const text = message.content
    .filter((block) => block.type === 'thinking' && !block.redacted)
    .map((block) => (block.type === 'thinking' ? block.thinking.trim() : ''))
    .filter(Boolean)
    .join('\n\n');
  return clipThinking(text);
}

function clipThinking(text: string): string {
  return text.length > THINKING_LIMIT ? `${text.slice(0, THINKING_LIMIT)}\n…后面的思考内容太长，已省略` : text;
}

/** 自动续写前后两段思考拼起来，仍然按上限截断。 */
export function joinThinking(a: string | undefined, b: string | undefined): string {
  return clipThinking([a, b].filter(Boolean).join('\n\n'));
}

/** 续写前后两段回复的用量合计：输入、缓存、输出相加，上下文大小取后一段的。 */
export function mergeUsage(a: UsageView | undefined, b: UsageView | undefined): UsageView | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    ...(a.cacheWrite !== undefined || b.cacheWrite !== undefined
      ? { cacheWrite: (a.cacheWrite ?? 0) + (b.cacheWrite ?? 0) }
      : {}),
    ...(b.contextTokens !== undefined ? { contextTokens: b.contextTokens } : {}),
  };
}

/** 续写前后两段耗时相加；两边都没有时不算。 */
export function mergeDuration(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  return (a ?? 0) + (b ?? 0);
}

/** 续写接上来的那条回复并进前一条：图文、思考、耗时和用量都算同一条回复的。 */
function mergeContinued(
  previous: Extract<TimelineItem, { kind: 'assistant' }>,
  message: AssistantMessage,
  entryId: string,
): Extract<TimelineItem, { kind: 'assistant' }> {
  const next = assistantToTimeline(message);
  const { error: _previousError, ...rest } = previous;
  const thinking = joinThinking(previous.thinking, next.thinking);
  const usage = mergeUsage(previous.usage, next.usage);
  const durationMs = mergeDuration(previous.durationMs, next.durationMs);
  return {
    ...rest,
    text: previous.text + next.text,
    ...(thinking ? { thinking } : {}),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(usage ? { usage } : {}),
    state: next.state,
    stopReason: next.stopReason,
    ...(next.error ? { error: next.error } : {}),
    entryId,
  };
}

export function userText(message: UserMessage): string {
  return typeof message.content === 'string'
    ? message.content
    : message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
}

export function toolText(message: { content: readonly { type: string; text?: string }[] }): string {
  return message.content.map((block) => (block.type === 'text' ? (block.text ?? '') : `[${block.type}]`)).join('\n');
}

/** edit 工具的 details 是 { diff, patch }。 */
export function toolDiff(details: unknown): string | undefined {
  if (!details || typeof details !== 'object') return undefined;
  const diff = (details as { diff?: unknown }).diff;
  return typeof diff === 'string' && diff.trim() ? clip(diff) : undefined;
}

export function clip(text: string, max = TOOL_OUTPUT_LIMIT): string {
  return text.length > max ? `${text.slice(0, max)}\n…结果已截断` : text;
}
