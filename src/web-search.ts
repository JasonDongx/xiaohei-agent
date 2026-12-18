// search_web：本地函数工具。执行时抓 Bing 的 RSS 搜索结果（标题、摘要、链接），整理成文本当工具结果返回，
// 由模型自己判断哪些有用、要不要再补充。
//
// 通用 API 接入（OpenAI 兼容接口）没有服务端搜索，所以不依赖模型网关，直接抓搜索结果页。
// RSS 格式（format=rss）不需要 key、不在页面里塞广告，也不挑客户端是不是浏览器。
import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

const SEARCH_URL = 'https://www.bing.com/search';
const SEARCH_TIMEOUT_MS = 25_000;
const RESULT_LIMIT = 8;
const RESULT_MAX_CHARS = 12_000;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export function createWebSearchTool(): ToolDefinition {
  return defineTool({
    name: 'search_web',
    label: '联网搜索',
    description:
      '联网搜索，返回搜索结果的标题、摘要和来源链接。用于训练数据之后的信息：新模型、软件版本、新闻、价格、近期事件等。query 写成完整的问题或关键词组合。',
    parameters: Type.Object({
      query: Type.String({ description: '要搜索的问题或关键词，例如 "Claude Opus 5.5 发布时间和价格"' }),
    }),
    executionMode: 'parallel',
    execute: async (_toolCallId, params, signal) => {
      try {
        return textResult(await searchWeb(queryArg(params), signal));
      } catch (error) {
        if (error instanceof SearchAbortedError) return errorResult(`搜索没完成：${error.message}`);
        return errorResult(`搜索失败，联网搜索暂时不可用。${errorText(error)}`);
      }
    },
  });
}

class SearchAbortedError extends Error {}

/** 抓 Bing 的 RSS 搜索结果，按「标题 / 摘要 / 链接」一条条拼成文本。 */
async function searchWeb(query: string, signal?: AbortSignal): Promise<string> {
  const url = new URL(SEARCH_URL);
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'rss');
  url.searchParams.set('count', String(RESULT_LIMIT));


  const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { 'user-agent': USER_AGENT, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    if (signal?.aborted) throw new SearchAbortedError('已取消');
    if (timeout.aborted) throw new Error(`超过 ${SEARCH_TIMEOUT_MS / 1000} 秒没有返回`);
    throw error;
  }
  if (!response.ok) throw new Error(`搜索服务返回 HTTP ${response.status}`);

  const items = parseRssItems(await response.text()).slice(0, RESULT_LIMIT);
  if (items.length === 0) throw new Error('没有搜到结果');

  const today = new Date().toISOString().slice(0, 10);
  const body = items
    .map((item, index) => `${index + 1}. ${item.title}\n${item.description ? `${item.description}\n` : ''}${item.link}`)
    .join('\n\n');
  return clip(`搜索日期：${today}，来源：Bing\n\n${body}`, RESULT_MAX_CHARS);
}

export type SearchItem = { title: string; link: string; description: string };

/** 解析 RSS 的 <item>。只认标题、链接和摘要，标签里的 HTML 实体还原成字符。 */
export function parseRssItems(xml: string): SearchItem[] {
  const items: SearchItem[] = [];
  for (const chunk of xml.match(/<item>[\s\S]*?<\/item>/g) ?? []) {
    const title = tagText(chunk, 'title');
    const link = tagText(chunk, 'link');
    if (!title || !link) continue;
    items.push({ title, link, description: tagText(chunk, 'description') });
  }
  return items;
}

function tagText(chunk: string, tag: string): string {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(chunk);
  return match ? decodeEntities(match[1].trim()) : '';
}

function decodeEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function queryArg(params: unknown): string {
  if (typeof params === 'object' && params && 'query' in params && typeof params.query === 'string') {
    const query = params.query.trim();
    if (query) return query;
  }
  throw new Error('缺少 query');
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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
