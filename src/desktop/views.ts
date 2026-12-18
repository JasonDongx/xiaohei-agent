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

export function entriesToTimeline(entries: readonly SessionEntryLike[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  const toolArgs = new Map<string, unknown>();
  const seen = new Set<string>();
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
      continue;
    }
    if (entry.type !== 'message' || !entry.message) continue;
    const message = entry.message as Message;
    if (message.role === 'user') {
      const text = userText(message);
      // 只贴了一张图、没写字的提问也要留着。entryId 是这条消息在会话记录里的条目 id，分叉时指回它。
      if (text.trim() || userImages(message).length > 0) push({ ...userItem(message), entryId: entry.id });
    } else if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'toolCall') toolArgs.set(block.id, block.arguments);
      }
      push({ ...assistantToTimeline(message), entryId: entry.id });
    } else if (message.role === 'toolResult') {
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
  const diff = toolDiff(message.details);
  return {
    id: toolItemId(message.toolCallId),
    kind: 'tool',
    toolCallId: message.toolCallId,
    name: message.toolName,
    timestamp: message.timestamp,
    state: message.isError ? 'error' : 'complete',
    ...(args === undefined ? {} : { args }),
    output: clip(toolText(message)),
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

/** 停止、出错、被截断都算出错状态，界面上要说清楚。 */
export function assistantError(message: AssistantMessage): string | undefined {
  if (message.stopReason === 'aborted') return '已停止';
  if (message.stopReason === 'error') return message.errorMessage || '模型请求失败';
  if (message.stopReason === 'length') return '回复达到长度上限，被截断了';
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
  return text.length > THINKING_LIMIT ? `${text.slice(0, THINKING_LIMIT)}\n…后面的思考内容太长，已省略` : text;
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
