import type { QuickEvent, QuickRequest } from '../../../src/desktop/protocol.ts';

export async function streamQuick(
  request: QuickRequest,
  onEvent: (event: QuickEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch('/api/quick', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  });
  if (!response.ok) throw new Error(await responseError(response));
  if (!response.body) throw new Error('没有收到流式响应');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() ?? '';
    for (const frame of frames) {
      const data = frame
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (data) onEvent(JSON.parse(data) as QuickEvent);
    }
  }
}

async function responseError(response: Response): Promise<string> {
  try {
    const value = (await response.json()) as { error?: unknown };
    if (typeof value.error === 'string') return value.error;
  } catch {
    // 非 JSON 错误继续使用状态文本。
  }
  return response.statusText || `请求失败（${response.status}）`;
}
