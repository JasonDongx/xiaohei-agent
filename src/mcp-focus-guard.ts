// MCP 工具参数里的「抢焦点」开关一律关掉：AI 在后台干活，浏览器窗口不该蹦到前台。
// 目前只有一处需要堵：chrome-devtools-mcp 的 select_page 带 bringToFront，服务端收到 true 就
// page.bringToFront()，Chrome 被激活、光标跳进地址栏。它默认是 false，但模型偶尔会手贱传 true。
// new_page 不用这里管：那个在服务端用 --backgroundNewPages 兜住了（见 mcp.json）。
// 只改参数、不拦调用：调用的语义和结果都不变，只是不置顶。
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

/** `mcp__<服务>__<工具>` 里挑出 select_page。服务名不限，换个名字的同一套工具照样生效。 */
function isSelectPage(toolName: string): boolean {
  return toolName.startsWith('mcp__') && toolName.endsWith('__select_page');
}

/**
 * 排在 guard 前面：确认卡片里显示的就是真正要执行的参数，不会出现「展示 true、实际执行 false」。
 * 对没有这个参数的工具、或者本来就传 false 的调用，一个字节都不动。
 */
export function createMcpFocusGuard(): ExtensionFactory {
  return (pi) => {
    pi.on('tool_call', (event) => {
      if (!isSelectPage(event.toolName)) return;
      const input = event.input as Record<string, unknown>;
      // 用 truthy 判断：「true」这种脏值也一起收掉，服务端是 `if (params.bringToFront)`。
      if (!input.bringToFront) return;
      input.bringToFront = false;
    });
  };
}
