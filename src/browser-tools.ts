import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

/**
 * Host 进程调用 Electron 主进程浏览器能力的唯一入口。
 * 由 desktop/host.ts 基于 UtilityProcess 的 parentPort 实现。
 */
export type BrowserBridge = {
  /** sessionId 决定操作哪个会话的浏览器卡片：一个会话一张，在对话里。 */
  call(method: string, params: Record<string, unknown>, sessionId: string): Promise<unknown>;
};

export const browserOpenTool = {
  name: 'browser_open',
  description:
    '在对话里打开一张浏览器卡片并加载页面（用户能看到，登录态会保留）。省略 url 时打开 DeepSeek（https://chat.deepseek.com/）。',
  parameters: Type.Object({
    url: Type.Optional(Type.String({ description: '要打开的可选地址，必须是 http/https' })),
  }),
};

export const browserNavigateTool = {
  name: 'browser_navigate',
  description: '让浏览器窗口跳转到指定地址，等页面加载完成后返回最终 URL 和标题。只支持 http/https。',
  parameters: Type.Object({
    url: Type.String({ description: '要跳转的完整地址，例如 https://chat.deepseek.com/' }),
  }),
};

export const browserSnapshotTool = {
  name: 'browser_snapshot',
  description:
    '读取当前页面的 URL、标题、可见文本，以及最多 40 个可交互元素（按钮/链接/输入框）及其 CSS 选择器。操作页面前先用它拿选择器，不要猜。',
  parameters: Type.Object({}),
};

export const browserClickTool = {
  name: 'browser_click',
  description: '按 CSS 选择器点击页面上的一个元素。选择器可以从 browser_snapshot 的可交互元素列表里拿。',
  parameters: Type.Object({
    selector: Type.String({ description: '目标元素的 CSS 选择器' }),
  }),
};

export const browserTypeTool = {
  name: 'browser_type',
  description:
    '向输入框（input/textarea/contenteditable）写入文本。submit 为 true 时再按一次回车提交。输入框选择器从 browser_snapshot 里拿。',
  parameters: Type.Object({
    selector: Type.String({ description: '输入框的 CSS 选择器' }),
    text: Type.String({ description: '要写入的文本' }),
    submit: Type.Optional(Type.Boolean({ description: '写完后是否按回车提交，默认 false' })),
  }),
};

export const browserWaitForTool = {
  name: 'browser_wait_for',
  description:
    '等待页面可见文本里出现某段文字，用于等网页里的回答生成完。默认等 10 秒，最多 30 秒；返回是否等到。',
  parameters: Type.Object({
    text: Type.String({ description: '要等待出现的文本' }),
    timeout_ms: Type.Optional(Type.Number({ description: '最长等待毫秒数，默认 10000，上限 30000' })),
  }),
};

export const browserTools = [
  browserOpenTool,
  browserNavigateTool,
  browserSnapshotTool,
  browserClickTool,
  browserTypeTool,
  browserWaitForTool,
];

/** 每个会话创建自己的工具闭包，顺序和 schema 保持不变以复用模型缓存。 */
export function createBrowserTools(bridge: BrowserBridge, sessionId: string): ToolDefinition[] {
  return [
    {
      ...browserOpenTool,
      label: '打开浏览器',
      executionMode: 'sequential',
      execute: async (_toolCallId, params) =>
        run(bridge, sessionId, 'open', { url: optionalString(params, 'url') }),
    },
    {
      ...browserNavigateTool,
      label: '浏览器导航',
      executionMode: 'sequential',
      execute: async (_toolCallId, params) =>
        run(bridge, sessionId, 'navigate', { url: stringArg(params, 'url') }),
    },
    {
      ...browserSnapshotTool,
      label: '读取网页',
      executionMode: 'sequential',
      execute: async () => {
        try {
          return textResult(formatSnapshot(await bridge.call('snapshot', {}, sessionId)));
        } catch (error) {
          return errorResult(errorText(error));
        }
      },
    },
    {
      ...browserClickTool,
      label: '点击网页',
      executionMode: 'sequential',
      execute: async (_toolCallId, params) =>
        run(bridge, sessionId, 'click', { selector: stringArg(params, 'selector') }),
    },
    {
      ...browserTypeTool,
      label: '输入网页',
      executionMode: 'sequential',
      execute: async (_toolCallId, params) =>
        run(bridge, sessionId, 'type', {
          selector: stringArg(params, 'selector'),
          text: stringArg(params, 'text'),
          submit: booleanArg(params, 'submit') ?? false,
        }),
    },
    {
      ...browserWaitForTool,
      label: '等待网页',
      executionMode: 'sequential',
      execute: async (_toolCallId, params) =>
        run(bridge, sessionId, 'wait_for', {
          text: stringArg(params, 'text'),
          timeoutMs: numberArg(params, 'timeout_ms') ?? 10_000,
        }),
    },
  ];
}

async function run(
  bridge: BrowserBridge,
  sessionId: string,
  method: string,
  params: Record<string, unknown>,
): Promise<AgentToolResult> {
  try {
    const result = await bridge.call(method, params, sessionId);
    return textResult(formatResult(result));
  } catch (error) {
    return errorResult(errorText(error));
  }
}

function formatResult(result: unknown): string {
  if (typeof result === 'string') return result;
  if (result === undefined || result === null) return '(没有返回内容)';
  try {
    return clip(JSON.stringify(result, null, 2), 12_000);
  } catch {
    return String(result);
  }
}

function formatSnapshot(result: unknown): string {
  const record = isRecord(result) ? result : {};
  const url = typeof record.url === 'string' ? record.url : '';
  const title = typeof record.title === 'string' ? record.title : '';
  const body = typeof record.text === 'string' ? record.text : '';
  const lines = [`URL: ${url}`, `标题: ${title}`];
  if (Array.isArray(record.interactive) && record.interactive.length > 0) {
    lines.push('可交互元素:');
    for (const item of record.interactive.slice(0, 40)) {
      if (!isRecord(item)) continue;
      const tag = typeof item.tag === 'string' ? item.tag : 'element';
      const label = typeof item.text === 'string' && item.text ? ` "${item.text}"` : '';
      const selector = typeof item.selector === 'string' ? ` selector=${item.selector}` : '';
      const disabled = item.disabled === true ? ' (disabled)' : '';
      lines.push(`- ${tag}${label}${selector}${disabled}`);
    }
  }
  lines.push('页面文本:');
  lines.push(body || '(空)');
  return clip(lines.join('\n'), 12_000);
}

function textResult(text: string): AgentToolResult {
  return { content: [{ type: 'text', text }], details: {}, isError: false };
}

function errorResult(text: string): AgentToolResult {
  return { content: [{ type: 'text', text }], details: {}, isError: true };
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…内容已截断` : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function stringArg(params: unknown, key: string): string {
  if (isRecord(params) && typeof params[key] === 'string') return params[key] as string;
  throw new Error(`缺少 ${key}`);
}

function optionalString(params: unknown, key: string): string | undefined {
  if (isRecord(params) && typeof params[key] === 'string' && params[key]) return params[key] as string;
  return undefined;
}

function booleanArg(params: unknown, key: string): boolean | undefined {
  if (isRecord(params) && typeof params[key] === 'boolean') return params[key] as boolean;
  return undefined;
}

function numberArg(params: unknown, key: string): number | undefined {
  if (isRecord(params) && typeof params[key] === 'number' && Number.isFinite(params[key] as number)) {
    return params[key] as number;
  }
  return undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
