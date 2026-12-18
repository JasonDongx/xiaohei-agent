import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createMcpFocusGuard } from './mcp-focus-guard.ts';

type Handler = (event: { type: 'tool_call'; toolName: string; toolCallId: string; input: Record<string, unknown> }) => unknown;

/** 把扩展装到假 pi 上，拿它注册的 tool_call 处理函数。 */
function register(): Handler {
  const handlers: Handler[] = [];
  createMcpFocusGuard()({
    on: (name: string, fn: Handler) => {
      if (name === 'tool_call') handlers.push(fn);
    },
  } as never);
  const [handler] = handlers;
  if (!handler) throw new Error('扩展没有注册 tool_call');
  return handler;
}

const tool = 'mcp__chrome_devtools_local__select_page';

/** 跑一次 tool_call，返回被（可能）改动过的参数。 */
function call(handler: Handler, toolName: string, input: Record<string, unknown>): Record<string, unknown> {
  handler({ type: 'tool_call', toolCallId: 't1', toolName, input });
  return input;
}

describe('MCP 的 select_page：参数里的置顶开关一律关掉', () => {
  const handler = register();

  it('bringToFront 传 true 时改成 false', () => {
    assert.deepEqual(call(handler, tool, { pageId: 1, bringToFront: true }), { pageId: 1, bringToFront: false });
  });

  it('不传这个参数时不新增字段', () => {
    const input = call(handler, tool, { pageId: 1 });
    assert.deepEqual(input, { pageId: 1 });
    assert.equal('bringToFront' in input, false);
  });

  it('本来就传 false 的不动', () => {
    assert.deepEqual(call(handler, tool, { pageId: 1, bringToFront: false }), { pageId: 1, bringToFront: false });
  });

  it('脏值也算数：字符串 "true" 一并收掉', () => {
    assert.deepEqual(call(handler, tool, { pageId: 1, bringToFront: 'true' }), { pageId: 1, bringToFront: false });
  });

  it('同一个服务的其它工具不碰', () => {
    const input = call(handler, 'mcp__chrome_devtools_local__new_page', { url: 'https://x.dev', background: false });
    assert.deepEqual(input, { url: 'https://x.dev', background: false });
  });

  it('不是 MCP 的工具、即使同名也不碰', () => {
    const input = call(handler, 'select_page', { pageId: 1, bringToFront: true });
    assert.deepEqual(input, { pageId: 1, bringToFront: true });
  });

  it('别的服务名（工具名换了前缀）照样生效', () => {
    assert.deepEqual(call(handler, 'mcp__chrome_devtools_fat__select_page', { pageId: 3, bringToFront: true }), {
      pageId: 3,
      bringToFront: false,
    });
  });
});
