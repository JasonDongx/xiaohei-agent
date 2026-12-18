import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { followRunEvents, RunHttpError, type RunEventMeta } from '../../desktop/renderer/src/run-events.ts';
import type { HostEvent } from './protocol.ts';

const encoder = new TextEncoder();

const started: HostEvent = { type: 'run.started', runId: 'r1', sessionId: 's1' };
const status = (text: string): HostEvent => ({ type: 'run.status', text });
const completed: HostEvent = { type: 'run.completed', runId: 'r1' };

/** 一帧 SSE，和服务端 writeEvent 的格式一致。 */
function frame(seq: number, event: HostEvent, name?: string): string {
  return `${name ? `event: ${name}\n` : ''}id: ${seq}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * 造一个流式响应。how 决定它怎么收场：
 * close 正常结束，error 收完这些帧后中途断开（像手机切网络），hang 收完这些帧后一直不再有数据（像连接悄悄死了）。
 * 帧一定先送到再出状况：在 start 里入队后立刻 error 会把已入队的数据丢掉，所以用 pull。
 */
function sse(frames: string[], how: 'close' | 'error' | 'hang' = 'close'): Response {
  let pulled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!pulled) {
        pulled = true;
        for (const text of frames) controller.enqueue(encoder.encode(text));
        if (how === 'close') controller.close();
        return undefined;
      }
      if (how === 'error') {
        controller.error(new Error('network changed'));
        return undefined;
      }
      return new Promise<void>(() => undefined);
    },
  });
  return new Response(stream, { status: 200 });
}

type Seen = { event: HostEvent; meta: RunEventMeta };

function recorder() {
  const seen: Seen[] = [];
  return { seen, onEvent: (event: HostEvent, meta: RunEventMeta) => seen.push({ event, meta }) };
}

const fast = { backoffMs: () => 0 };

describe('followRunEvents', () => {
  it('一条连接就跑到结局：按顺序交出事件，返回 finished，不重连', async () => {
    const { seen, onEvent } = recorder();
    let resumed = 0;
    const result = await followRunEvents(
      async () => sse([frame(1, started), frame(2, status('a')), frame(3, completed)]),
      async () => {
        resumed++;
        return sse([]);
      },
      onEvent,
      fast,
    );

    assert.equal(result, 'finished');
    assert.equal(resumed, 0);
    assert.deepEqual(seen.map((item) => item.event.type), ['run.started', 'run.status', 'run.completed']);
    assert.ok(seen.every((item) => !item.meta.backlog));
  });

  it('心跳注释帧被忽略', async () => {
    const { seen, onEvent } = recorder();
    await followRunEvents(
      async () => sse([': ping\n\n', frame(1, started), ': ping\n\n', frame(2, completed)]),
      async () => sse([]),
      onEvent,
      fast,
    );
    assert.equal(seen.length, 2);
  });

  it('连接中途断了：带着 runId 和已看到的最大序号接回，事件不重复不丢', async () => {
    const { seen, onEvent } = recorder();
    const calls: [string, number][] = [];
    const result = await followRunEvents(
      async () => sse([frame(1, started), frame(2, status('a'))], 'error'),
      async (runId, after) => {
        calls.push([runId, after]);
        // 服务端按游标只补 2 之后的。
        return sse([frame(3, status('b'), 'backlog'), frame(4, completed)]);
      },
      onEvent,
      fast,
    );

    assert.equal(result, 'finished');
    assert.deepEqual(calls, [['r1', 2]]);
    assert.deepEqual(
      seen.map((item) => item.event.type === 'run.status' ? item.event.text : item.event.type),
      ['run.started', 'a', 'b', 'run.completed'],
    );
  });

  it('服务端重复发过的序号只处理一次', async () => {
    const { seen, onEvent } = recorder();
    await followRunEvents(
      async () => sse([frame(1, started), frame(2, status('a'))], 'error'),
      async () => sse([frame(2, status('a')), frame(3, completed)]),
      onEvent,
      fast,
    );
    assert.deepEqual(seen.map((item) => item.event.type), ['run.started', 'run.status', 'run.completed']);
  });

  it('连接被对端正常关掉但还没看到结局，也接回去', async () => {
    const { seen, onEvent } = recorder();
    let resumed = 0;
    const result = await followRunEvents(
      async () => sse([frame(1, started)]),
      async () => {
        resumed++;
        return sse([frame(2, completed)]);
      },
      onEvent,
      fast,
    );
    assert.equal(result, 'finished');
    assert.equal(resumed, 1);
    assert.equal(seen.length, 2);
  });

  it('重连时网络还没恢复：一直试到连上', async () => {
    const { seen, onEvent } = recorder();
    let attempts = 0;
    const result = await followRunEvents(
      async () => sse([frame(1, started)], 'error'),
      async () => {
        attempts++;
        if (attempts < 3) throw new TypeError('fetch failed');
        return sse([frame(2, completed)]);
      },
      onEvent,
      fast,
    );
    assert.equal(result, 'finished');
    assert.equal(attempts, 3);
    assert.equal(seen.length, 2);
  });

  it('反向代理暂时 502/503：当作断网重试', async () => {
    let attempts = 0;
    const result = await followRunEvents(
      async () => sse([frame(1, started)], 'error'),
      async () => {
        attempts++;
        if (attempts === 1) throw new RunHttpError(502, 'Bad Gateway');
        if (attempts === 2) throw new RunHttpError(503, 'Service Unavailable');
        return sse([frame(2, completed)]);
      },
      recorder().onEvent,
      fast,
    );
    assert.equal(result, 'finished');
    assert.equal(attempts, 3);
  });

  it('一直连不上：超过重连时限就报错，不会一直转', async () => {
    await assert.rejects(
      followRunEvents(
        async () => sse([frame(1, started)], 'error'),
        async () => {
          throw new TypeError('fetch failed');
        },
        recorder().onEvent,
        { backoffMs: () => 5, reconnectWithinMs: 30 },
      ),
      /连接断了/,
    );
  });

  it('接回时 Host 里已经没有这个运行（404）：返回 lost，让调用方去读落盘的会话', async () => {
    const result = await followRunEvents(
      async () => sse([frame(1, started)], 'error'),
      async () => {
        throw new RunHttpError(404, '任务已经结束');
      },
      recorder().onEvent,
      fast,
    );
    assert.equal(result, 'lost');
  });

  it('接回时遇到别的 4xx（比如登录失效）：直接报错，不重试', async () => {
    let attempts = 0;
    await assert.rejects(
      followRunEvents(
        async () => sse([frame(1, started)], 'error'),
        async () => {
          attempts++;
          throw new RunHttpError(401, '桌面连接已失效，请重启应用');
        },
        recorder().onEvent,
        fast,
      ),
      /已失效/,
    );
    assert.equal(attempts, 1);
  });

  it('第一条连接就失败（比如 409 已有任务在跑）：原样抛出，不重连也不替调用方重发提问', async () => {
    let resumed = 0;
    await assert.rejects(
      followRunEvents(
        async () => {
          throw new RunHttpError(409, '这个会话已有任务正在运行');
        },
        async () => {
          resumed++;
          return sse([]);
        },
        recorder().onEvent,
        fast,
      ),
      /已有任务/,
    );
    assert.equal(resumed, 0);
  });

  it('连 run.started 都没收到就断了：不知道接哪个运行，报错', async () => {
    await assert.rejects(
      followRunEvents(async () => sse([], 'error'), async () => sse([]), recorder().onEvent, fast),
      /连接断开/,
    );
  });

  it('接管已在跑的任务：第一次连上补发的积压带 backlog；断线重连补的不带', async () => {
    const { seen, onEvent } = recorder();
    await followRunEvents(
      async () => sse([frame(1, started, 'backlog'), frame(2, status('a'), 'backlog'), frame(3, status('b'))], 'error'),
      async () => sse([frame(4, status('c'), 'backlog'), frame(5, completed)]),
      onEvent,
      { ...fast, quiet: true },
    );

    assert.deepEqual(
      seen.map((item) => item.meta.backlog),
      [true, true, false, false, false],
    );
  });

  it('不是接管时，积压标记一律不带（提问那条连接断线重连，补回来的是用户没看过的）', async () => {
    const { seen, onEvent } = recorder();
    await followRunEvents(
      async () => sse([frame(1, started)], 'error'),
      async () => sse([frame(2, status('a'), 'backlog'), frame(3, completed)]),
      onEvent,
      fast,
    );
    assert.ok(seen.every((item) => !item.meta.backlog));
  });

  it('连接悄悄死了（一直没有数据，连心跳也没有）：超过空闲时限主动断开并接回', async () => {
    const { seen, onEvent } = recorder();
    let resumed = 0;
    const result = await followRunEvents(
      async () => sse([frame(1, started)], 'hang'),
      async () => {
        resumed++;
        return sse([frame(2, completed)]);
      },
      onEvent,
      { ...fast, idleTimeoutMs: 30 },
    );
    assert.equal(result, 'finished');
    assert.equal(resumed, 1);
    assert.equal(seen.length, 2);
  });

  it('调用方的处理函数抛错：原样抛出，不当成断线重连', async () => {
    let resumed = 0;
    await assert.rejects(
      followRunEvents(
        async () => sse([frame(1, started), frame(2, completed)]),
        async () => {
          resumed++;
          return sse([]);
        },
        () => {
          throw new Error('render failed');
        },
        fast,
      ),
      /render failed/,
    );
    assert.equal(resumed, 0);
  });

  it('取消：不再重连，直接抛出', async () => {
    const abort = new AbortController();
    let resumed = 0;
    await assert.rejects(
      followRunEvents(
        async () => sse([frame(1, started)], 'error'),
        async () => {
          resumed++;
          return sse([]);
        },
        (event) => {
          if (event.type === 'run.started') abort.abort();
        },
        { ...fast, signal: abort.signal },
      ),
    );
    assert.equal(resumed, 0);
  });
});
