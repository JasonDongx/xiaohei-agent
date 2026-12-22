// 本机假的 OpenAI 兼容接口，给端到端测试用：
// 每个 /v1/chat/completions 请求按顺序取一条脚本（调工具或回文字）；/v1/models 回空列表。
// 收到的请求整理成和以前一样的形状（system 单独拎出来、tools 只留名字），测试里按这个读。
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export type GatewayBody = { model?: string; system?: unknown; tools?: { name: string }[]; messages: { role: string; content: unknown }[] };

/** 假接口：每个 /v1/chat/completions 请求按顺序取一条脚本；/v1/models 回空列表。 */
export function fakeGateway() {
  const requests: GatewayBody[] = [];
  type Step = { tool: string; input: unknown; length?: true } | { text: string; length?: true } | { fail: string };
  let script: Step[] = [];
  let server: Server;

  const sse = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
  const chunk = (model: string, delta: unknown, finish: string | null, usage?: unknown) => {
    const body: Record<string, unknown> = {
      id: `chatcmpl-${requests.length}`,
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    };
    if (usage) body.usage = usage;
    return sse(body);
  };
  const done = 'data: [DONE]\n\n';

  function respond(step: Exclude<Step, { fail: string }>, model: string): string {
    if ('tool' in step) {
      return [
        chunk(model, { role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name: step.tool, arguments: '' } }] }, null),
        chunk(model, { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(step.input) } }] }, null),
        chunk(model, {}, step.length ? 'length' : 'tool_calls', { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }),
        done,
      ].join('');
    }
    return [
      chunk(model, { role: 'assistant', content: '' }, null),
      chunk(model, { content: step.text }, null),
      chunk(model, {}, step.length ? 'length' : 'stop', { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }),
      done,
    ].join('');
  }

  return {
    requests,
    /** 一问里模型依次要做的事；最后一步给文字收尾。 */
    steps(next: Step[]) {
      requests.length = 0;
      script = next;
    },
    async listen(): Promise<string> {
      server = createServer(async (req: IncomingMessage, res) => {
        const chunks: Buffer[] = [];
        for await (const piece of req) chunks.push(piece as Buffer);
        if (req.url?.includes('/v1/models')) {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        const raw = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          model?: string;
          messages?: { role?: string; content?: unknown }[];
          tools?: { name?: string; function?: { name?: string } }[];
        };
        const system = (raw.messages ?? []).filter((message) => message.role === 'system').map((message) => message.content);
        const body: GatewayBody = {
          model: raw.model,
          system: system.length === 1 ? system[0] : system,
          tools: (raw.tools ?? []).map((tool) => ({ name: tool.function?.name ?? tool.name ?? '' })),
          messages: (raw.messages ?? []).filter((message) => message.role !== 'system') as GatewayBody['messages'],
        };
        const step = script[requests.length] ?? { text: '（脚本用完了）' };
        requests.push(body);
        if ('fail' in step) {
          // 模型接口出错：上游 500。pi 会按重试设置再试几次，脚本里要给够 fail 步骤。
          res.statusCode = 500;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ error: { type: 'api_error', message: step.fail } }));
          return;
        }
        res.setHeader('content-type', 'text/event-stream');
        res.end(respond(step, raw.model ?? 'fake-model'));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      // 和真实接口一样带 /v1：OpenAI SDK 的 baseURL 拼 /chat/completions，模型列表拼 /models。
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
