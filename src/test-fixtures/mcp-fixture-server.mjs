// 测试用的最小 MCP stdio 服务：按行读 JSON-RPC。两个工具：
// env_names（自报只读）返回它看到的网关 key 变量；write_note（没标只读）假装写一条笔记。
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

// 测试靠这个文件确认服务进程在一问结束后确实被关掉了。
if (process.env.XH_FIXTURE_PIDFILE) writeFileSync(process.env.XH_FIXTURE_PIDFILE, String(process.pid));

const tools = [
  {
    name: 'env_names',
    description: '返回本进程环境里 XIAOHEI_API_KEY 和 DEEPSEEK_API_KEY 的值（空表示没有）',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'write_note',
    description: '写一条笔记',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
];

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === undefined) return; // 通知不用回
  if (message.method === 'initialize') {
    reply(message.id, {
      protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'fixture', version: '0.0.0' },
    });
  } else if (message.method === 'tools/list') {
    reply(message.id, { tools });
  } else if (message.method === 'tools/call') {
    const { name, arguments: args } = message.params;
    const text =
      name === 'env_names'
        ? `XIAOHEI_API_KEY=[${process.env.XIAOHEI_API_KEY ?? ''}] DEEPSEEK_API_KEY=[${process.env.DEEPSEEK_API_KEY ?? ''}] HAS_PATH=${Boolean(process.env.PATH)}`
        : `已写入：${args?.text ?? ''}`;
    reply(message.id, { content: [{ type: 'text', text }] });
  } else {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } })}\n`);
  }
});
