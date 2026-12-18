import type { HostEvent } from '../desktop/protocol.ts';

export type Frame = { id: number | undefined; name: string; event: HostEvent };

/** 把一个 SSE 响应读成一帧一帧的事件；心跳注释帧跳过。响应结束时迭代结束。 */
export async function* frames(response: Response): AsyncGenerator<Frame> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        const lines = part.split('\n');
        const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart());
        if (data.length === 0) continue;
        const id = lines.find((line) => line.startsWith('id:'));
        const name = lines.find((line) => line.startsWith('event:'));
        yield {
          id: id ? Number(id.slice(3)) : undefined,
          name: name ? name.slice(6).trim() : '',
          event: JSON.parse(data.join('\n')) as HostEvent,
        };
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
