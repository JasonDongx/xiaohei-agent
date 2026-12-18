// 右侧栏「上下文」的分项：每一问都要带上的系统提示词、工具定义、skill 清单、记忆各占多少 token。
// 数据全从会话记录里来：pi 把系统提示词（分段）和工具定义作为 system 消息写进 JSONL，Host 重启后也算得出。
// 对话消息不在这里算：界面拿最后一次回复的实际用量减去这几项。
// 「上下文详情」看原文时用的是同一个切法（systemParts），不然点开看到的和分项数字对不上。
import { contentText, getCurrentSystemMessage, type Message, type Tool } from '@earendil-works/pi-ai';
import { memoryBlock } from '../agent.ts';
import { MCP_TOOL_PREFIX } from '../mcp-config.ts';
import { readFrozenMemoryContext } from '../memory.ts';
import type { ContextBreakdownView, ContextPartKey, ContextSourceView } from './protocol.ts';

/** SessionManager.getBranch() 的条目，只用到这几个字段。 */
type BranchEntry = { type: string; customType?: string; data?: unknown; message?: { role?: string } };

/** 和 pi 的 estimateTokens 一样，一张图按 4800 字符算。 */
const IMAGE_TOKENS = 1200;
/** 校准系数超出这个范围，多半是第一问的结构不寻常（比如导入的旧记录），不如不校准。 */
const RATIO_RANGE = [0.5, 2] as const;
/** 中日韩文字和全角标点：一个字大约一个 token。其余字符按 4 个一个算。 */
const WIDE_CHARS = /[\u3000-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;
/** 详情最多给这么多字符：老会话的工具结果堆起来能有几十兆，别一次全传回界面。 */
const SOURCE_LIMIT = 4 * 1024 * 1024;

/**
 * 估 token 数。pi 自带的 chars/4 是给英文定的，中文提示词会少算三四成；
 * 拿现有会话对过：这个估法比第一次回复的实际输入多一成左右，剩下的差距靠校准补。
 */
export function estimateTextTokens(text: string): number {
  const wide = text.match(WIDE_CHARS)?.length ?? 0;
  return wide + Math.ceil((text.length - wide) / 4);
}

/** 会话里每一条消息，按记录顺序。 */
function messagesOf(branch: readonly BranchEntry[]): Message[] {
  return branch.flatMap((entry) => (entry.type === 'message' && entry.message ? [entry.message as Message] : []));
}

/** 这一问固定发出去的内容，拆成能单独展示的几块。 */
type SystemParts = { prompt: string; skills: string; memory: string; tools: readonly Tool[] };

/**
 * 这个会话当前发给模型的固定部分。还没发过请求（记录里没有 system 消息）时为 null。
 * hasWorkspace 决定记忆段里有没有仓库记忆那条规则，要和 runChat 拼提示词时一致才认得出来。
 */
function systemParts(branch: readonly BranchEntry[], hasWorkspace: boolean): SystemParts | null {
  const system = getCurrentSystemMessage(messagesOf(branch));
  if (!system) return null;

  const { skills, ...others } = system.sections ?? {};
  let prompt = [contentText(system.content), ...Object.values(others)].filter((text) => typeof text === 'string' && text).join('\n\n');
  // 记忆段是 systemPromptFor 拼在 preamble 末尾的，原样找得到才单独拆出来；老会话没有记忆就整段算系统提示词。
  let memory = '';
  const frozen = readFrozenMemoryContext(branch);
  const block = frozen === undefined ? '' : memoryBlock(hasWorkspace, frozen);
  const at = block ? prompt.indexOf(block) : -1;
  if (at >= 0) {
    memory = block;
    prompt = prompt.slice(0, at) + prompt.slice(at + block.length);
  }
  return { prompt, skills: skills ?? '', memory, tools: system.toolsAdded ?? [] };
}

/**
 * 这个会话当前发给模型的固定部分各占多少 token。还没发过请求时为 null。
 */
export function contextBreakdown(branch: readonly BranchEntry[], hasWorkspace: boolean): ContextBreakdownView | null {
  const parts = systemParts(branch, hasWorkspace);
  if (!parts) return null;

  // 工具定义分两堆：MCP 服务带来的（`mcp__` 开头的工具，加上按需加载用的 tool_search）和小黑自带的。
  let tools = 0;
  let mcp = 0;
  for (const tool of parts.tools) {
    const tokens = estimateTextTokens(toolText(tool));
    if (isMcpTool(tool.name)) mcp += tokens;
    else tools += tokens;
  }

  const raw: ContextBreakdownView = {
    systemPrompt: estimateTextTokens(parts.prompt),
    tools,
    mcp,
    skills: estimateTextTokens(parts.skills),
    memory: estimateTextTokens(parts.memory),
  };
  const ratio = firstReplyRatio(messagesOf(branch), raw.systemPrompt + raw.tools + raw.mcp + raw.skills + raw.memory);
  return {
    systemPrompt: Math.round(raw.systemPrompt * ratio),
    tools: Math.round(raw.tools * ratio),
    mcp: Math.round(raw.mcp * ratio),
    skills: Math.round(raw.skills * ratio),
    memory: Math.round(raw.memory * ratio),
  };
}

/** 「上下文详情」每个分项是什么、用哪个文件名给 CodeMirror 选语言。 */
const SOURCE_META: Record<ContextPartKey, { note: string; filename: string }> = {
  systemPrompt: {
    note: '每一问固定发的工作说明、回答风格和工作目录，以及项目里的 AGENTS.md。这里就是右栏分项估算的原文。',
    filename: 'system-prompt.md',
  },
  tools: {
    note: '小黑自带工具的名字、说明和参数定义，模型看到的就是这份 JSON。',
    filename: 'tools.json',
  },
  mcp: {
    note: 'MCP 服务带来的工具定义，加上按需加载用的 tool_search。设成按需搜索的服务，工具加载前不在这里。',
    filename: 'mcp-tools.json',
  },
  skills: {
    note: '每个 skill 的名字、说明和路径清单。正文要用到时才读，那部分算在对话消息里。',
    filename: 'skills.md',
  },
  memory: {
    note: '会话开始时冻结的性格心情、全局记忆、仓库记忆摘要和使用规则。会话中途改记忆、夜里更新都不影响这一份。',
    filename: 'memory.md',
  },
  messages: {
    note: '提问、回复、思考和工具结果的原文；压缩过的会话是摘要加最近的原文。这些不是每一问固定的那几项，但都占上下文。',
    filename: 'messages.md',
  },
};

/**
 * 点开右栏一个分项时给它看的原文。还没发过请求（没有 system 消息）时为 null。
 * 和 contextBreakdown 用同一个 systemParts，保证看到的和数字是同一份东西。
 */
export function contextSource(
  branch: readonly BranchEntry[],
  hasWorkspace: boolean,
  part: ContextPartKey,
): ContextSourceView | null {
  const parts = systemParts(branch, hasWorkspace);
  if (!parts) return null;
  const text = sourceText(parts, messagesOf(branch), part);
  const meta = SOURCE_META[part];
  return {
    part,
    note: meta.note,
    filename: meta.filename,
    text: text.length > SOURCE_LIMIT ? text.slice(0, SOURCE_LIMIT) : text,
    truncated: text.length > SOURCE_LIMIT,
  };
}

function sourceText(parts: SystemParts, messages: readonly Message[], part: ContextPartKey): string {
  switch (part) {
    case 'systemPrompt':
      return parts.prompt;
    case 'skills':
      return parts.skills;
    case 'memory':
      return parts.memory;
    case 'tools':
    case 'mcp': {
      const mcp = part === 'mcp';
      return JSON.stringify(parts.tools.filter((tool) => isMcpTool(tool.name) === mcp).map(toolDefinition), null, 2);
    }
    case 'messages':
      return messagesSource(messages);
  }
}

function toolDefinition(tool: Tool): { name: string; description: string; parameters: unknown } {
  return { name: tool.name, description: tool.description, parameters: tool.parameters };
}

function toolText(tool: Tool): string {
  return JSON.stringify(toolDefinition(tool));
}

const ROLE_LABELS: Record<string, string> = { user: '用户', assistant: '助手', toolResult: '工具结果' };

/**
 * 对话消息的原文：一条一段，思考、工具调用也写出来（它们都占上下文）。
 * 记录里还可能有 pi 自己的角色（bashExecution、compactionSummary 等），content 形状不一样，按原样吐文本。
 */
function messagesSource(messages: readonly Message[]): string {
  const blocks: string[] = [];
  let index = 0;
  for (const message of messages) {
    if (message.role === 'system') continue;
    index += 1;
    const role = (message as { role?: string }).role ?? 'other';
    const status = (message as { isError?: unknown }).isError === true ? '，出错' : '';
    const tool = role === 'toolResult' ? `（${(message as { toolName?: unknown }).toolName ?? '工具'}${status}）` : '';
    blocks.push(`## ${index} · ${ROLE_LABELS[role] ?? role}${tool}\n\n${renderContent((message as { content?: unknown }).content)}`);
  }
  return blocks.join('\n\n');
}

/** 消息内容是字符串或内容块数组；图片没有文字，标一下占位。 */
function renderContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as ({ type: string; text?: string; thinking?: string; mimeType?: string; name?: string; arguments?: unknown })[])
    .map((block) => {
      if (block.type === 'text') return block.text ?? '';
      if (block.type === 'thinking') return `<思考>\n${block.thinking ?? ''}\n</思考>`;
      if (block.type === 'image') return `[图片 ${block.mimeType ?? ''}]`;
      if (block.type === 'toolCall') return `调用工具 ${block.name ?? ''}：\n${JSON.stringify(block.arguments ?? {}, null, 2)}`;
      return '';
    })
    .filter((text) => text.length > 0)
    .join('\n\n');
}

/** tool_search 只在有按需加载的 MCP 服务时才会出现（mcp-runtime.ts），算在 MCP 头上。 */
function isMcpTool(name: string): boolean {
  return name.startsWith(MCP_TOOL_PREFIX) || name === 'tool_search';
}

/**
 * 第一次有效回复的实际输入 ÷ 估算的输入（固定部分 + 它之前的消息）。
 * 第一问时消息只有一句提问，实际输入几乎全是固定部分，用它把估算拉回真实的分词器口径。
 * 找不到能用的回复就不校准。
 */
function firstReplyRatio(messages: readonly Message[], fixed: number): number {
  let before = 0;
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'assistant') {
      if (message.stopReason === 'error' || message.stopReason === 'aborted' || !message.usage) continue;
      const actual = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
      if (actual <= 0) continue;
      const ratio = actual / (fixed + before);
      return ratio >= RATIO_RANGE[0] && ratio <= RATIO_RANGE[1] ? ratio : 1;
    }
    // 记录里还可能有 pi 自己的角色（bashExecution、compactionSummary 等），没有 content 数组，第一问之前也很少见，不计。
    if (message.role === 'user' || message.role === 'toolResult') before += estimateMessage(message);
  }
  return 1;
}

function estimateMessage(message: Extract<Message, { role: 'user' | 'toolResult' }>): number {
  if (typeof message.content === 'string') return estimateTextTokens(message.content);
  return message.content.reduce((sum, block) => sum + (block.type === 'text' ? estimateTextTokens(block.text) : IMAGE_TOKENS), 0);
}
