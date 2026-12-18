import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, afterEach, before, describe, it } from 'node:test';
import { applyHostEvent } from '../../desktop/renderer/src/timeline.ts';
import type { HostEvent, TimelineItem } from './protocol.ts';
import { pipeStream, RunStream, type StampedEvent } from './run-stream.ts';

const USAGE = { input: 1, output: 2, cacheRead: 0 };

const started = (messageId: string): HostEvent => ({
  type: 'message.started',
  item: { id: messageId, kind: 'assistant', text: '', timestamp: 1, state: 'streaming' },
});
const delta = (messageId: string, text: string): HostEvent => ({ type: 'message.delta', messageId, delta: text });
const thinking = (messageId: string, text: string): HostEvent => ({ type: 'message.thinking', messageId, delta: text });
const completed = (messageId: string, text: string, thinkingText?: string): HostEvent => ({
  type: 'message.completed',
  messageId,
  text,
  ...(thinkingText ? { thinking: thinkingText } : {}),
  stopReason: 'stop',
  usage: USAGE,
});

/** 从游标之后接入一个流，收下全部事件；返回收到的东西、退订函数和「有没有收到结束」。 */
function collect(stream: RunStream, cursor = 0) {
  const entries: { entry: StampedEvent; replayed: boolean }[] = [];
  let ended = false;
  const unsubscribe = stream.subscribe(cursor, {
    event: (entry, replayed) => entries.push({ entry, replayed }),
    end: () => {
      ended = true;
    },
  });
  return {
    entries,
    unsubscribe,
    ended: () => ended,
    types: () => entries.map((item) => item.entry.event.type),
    seqs: () => entries.map((item) => item.entry.seq),
    events: () => entries.map((item) => item.entry.event),
  };
}

describe('RunStream', () => {
  it('序号从 1 起递增，晚接入的先补发积压再收新事件', () => {
    const stream = new RunStream();
    stream.emit({ type: 'run.status', text: 'a' });
    stream.emit({ type: 'run.status', text: 'b' });
    const late = collect(stream);
    stream.emit({ type: 'run.status', text: 'c' });

    assert.deepEqual(
      late.entries.map((item) => [item.entry.seq, item.replayed]),
      [
        [1, true],
        [2, true],
        [3, false],
      ],
    );
  });

  it('只补发游标之后的事件', () => {
    const stream = new RunStream();
    for (const text of ['a', 'b', 'c', 'd']) stream.emit({ type: 'run.status', text });
    assert.deepEqual(collect(stream, 2).seqs(), [3, 4]);
  });

  it('游标比最新的序号还大时什么也不补，只收新的', () => {
    const stream = new RunStream();
    stream.emit({ type: 'run.status', text: 'a' });
    const late = collect(stream, 99);
    stream.emit({ type: 'run.status', text: 'b' });
    assert.deepEqual(late.seqs(), [2]);
  });

  it('退订后不再收到事件，也不影响别的连接', () => {
    const stream = new RunStream();
    const first = collect(stream);
    const second = collect(stream);
    stream.emit({ type: 'run.status', text: 'a' });
    first.unsubscribe();
    stream.emit({ type: 'run.status', text: 'b' });

    assert.equal(first.entries.length, 1);
    assert.equal(second.entries.length, 2);
    assert.equal(stream.subscribers, 1);
  });

  it('一个连接写不出去（抛错）不影响运行和别的连接，并被摘掉', () => {
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      const stream = new RunStream();
      stream.subscribe(0, {
        event: () => {
          throw new Error('socket closed');
        },
        end: () => undefined,
      });
      const healthy = collect(stream);
      assert.equal(stream.subscribers, 2);
      stream.emit({ type: 'run.status', text: 'a' });
      stream.emit({ type: 'run.status', text: 'b' });

      assert.equal(healthy.entries.length, 2);
      assert.equal(stream.subscribers, 1);
    } finally {
      console.warn = warn;
    }
  });

  it('收尾时通知所有连接结束；收尾后接入的连接补发完积压立刻结束', () => {
    const stream = new RunStream();
    const live = collect(stream);
    stream.emit({ type: 'run.completed', runId: 'r1' });
    stream.close();

    assert.equal(live.ended(), true);
    assert.equal(stream.closed, true);
    assert.equal(stream.subscribers, 0);

    const late = collect(stream);
    assert.deepEqual(late.types(), ['run.completed']);
    assert.equal(late.ended(), true);
  });

  it('收尾之后再发的事件直接丢掉，close 可以重复调', () => {
    const stream = new RunStream();
    stream.emit({ type: 'run.status', text: 'a' });
    stream.close();
    stream.close();
    stream.emit({ type: 'run.status', text: 'b' });

    assert.equal(collect(stream).entries.length, 1);
  });
});

describe('RunStream 日志压缩', () => {
  it('消息收尾后丢掉它的逐字增量，别的消息的增量和其它事件都留着', () => {
    const stream = new RunStream();
    stream.emit(started('m1'));
    stream.emit(thinking('m1', '想'));
    stream.emit(delta('m1', '你'));
    stream.emit(started('m2'));
    stream.emit(delta('m2', 'x'));
    stream.emit(delta('m1', '好'));
    stream.emit(completed('m1', '你好', '想'));

    // m1 的 3 条增量没了；m2 还在流式，它的增量留着。
    assert.deepEqual(collect(stream).types(), ['message.started', 'message.started', 'message.delta', 'message.completed']);
  });

  it('已经在线的连接照样收到全部逐字增量，压缩只影响日志', () => {
    const stream = new RunStream();
    const live = collect(stream);
    stream.emit(started('m1'));
    stream.emit(delta('m1', '你'));
    stream.emit(delta('m1', '好'));
    stream.emit(completed('m1', '你好'));

    assert.deepEqual(live.types(), ['message.started', 'message.delta', 'message.delta', 'message.completed']);
  });

  it('序号保持原样，压缩留下的空洞不影响游标', () => {
    const stream = new RunStream();
    stream.emit(started('m1')); // 1
    stream.emit(delta('m1', 'a')); // 2
    stream.emit(delta('m1', 'b')); // 3
    stream.emit(completed('m1', 'ab')); // 4
    stream.emit({ type: 'run.completed', runId: 'r1' }); // 5

    assert.deepEqual(collect(stream).seqs(), [1, 4, 5]);
    // 游标停在被压缩掉的 3：补发 4、5，不会重复也不会漏。
    assert.deepEqual(collect(stream, 3).seqs(), [4, 5]);
  });

  it('补发出来的时间线和一路看下来的一致，不管游标落在哪', () => {
    const script: HostEvent[] = [
      { type: 'run.started', runId: 'r1', sessionId: 's1' },
      started('m1'),
      thinking('m1', '先想'),
      thinking('m1', '一下'),
      delta('m1', '我来'),
      delta('m1', '读文件'),
      completed('m1', '我来读文件', '先想一下'),
      {
        type: 'tool.started',
        item: { id: 'tool-t1', kind: 'tool', toolCallId: 't1', name: 'read', timestamp: 2, state: 'running' },
      },
      { type: 'tool.completed', toolCallId: 't1', output: 'ok', isError: false },
      started('m2'),
      delta('m2', '读完'),
      delta('m2', '了'),
    ];
    const finish: HostEvent[] = [completed('m2', '读完了'), { type: 'run.completed', runId: 'r1' }];
    const fold = (events: HostEvent[], from: TimelineItem[] = []) =>
      events.reduce<TimelineItem[]>((items, event) => applyHostEvent(items, event), from);
    // 没有 message.started 就收到增量时界面会补一条，补的那条的时间戳取当前时间；比较时抹平。
    const settle = (items: TimelineItem[]) => items.map((item) => ({ ...item, timestamp: 0 }));

    const stream = new RunStream();
    const live = collect(stream);
    for (const event of script) stream.emit(event);
    // 此时 m1 已收尾（它的增量被压缩掉了），m2 还在流式。
    const midway = collect(stream);
    for (const event of finish) stream.emit(event);
    stream.close();

    const watched = settle(fold(live.events()));
    assert.deepEqual(settle(fold(collect(stream).events())), watched);

    // 中途接入的连接：先收到压缩后的积压，再收到后面的新事件，结果同样一致。
    assert.deepEqual(settle(fold([...midway.events(), ...finish])), watched);

    // 看到一半断开的客户端（已处理到序号 6，第二条正文增量）按游标接回，补上的事件接在它自己的时间线后面。
    const before = settle(fold(script.slice(0, 6)));
    assert.deepEqual(settle(fold(collect(stream, 6).events(), before)), watched);
  });
});

describe('pipeStream', () => {
  let server: Server;
  let origin = '';
  let current: RunStream;
  let heartbeatMs = 15_000;

  before(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      pipeStream(res, current, Number(url.searchParams.get('after') ?? 0), heartbeatMs);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(() => {
    heartbeatMs = 15_000;
  });

  /** 读响应直到结束，按空行拆成帧。 */
  async function frames(response: Response): Promise<string[]> {
    return (await response.text()).split('\n\n').filter((frame) => frame !== '');
  }

  it('每帧带 id；补发的积压带 event: backlog，新事件不带', async () => {
    current = new RunStream();
    current.emit({ type: 'run.status', text: 'a' });
    const response = await fetch(`${origin}/?after=0`);
    assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    current.emit({ type: 'run.status', text: 'b' });
    current.emit({ type: 'run.completed', runId: 'r1' });
    current.close();

    assert.deepEqual(await frames(response), [
      'event: backlog\nid: 1\ndata: {"type":"run.status","text":"a"}',
      'id: 2\ndata: {"type":"run.status","text":"b"}',
      'id: 3\ndata: {"type":"run.completed","runId":"r1"}',
    ]);
  });

  it('after 之后才补发', async () => {
    current = new RunStream();
    for (const text of ['a', 'b', 'c']) current.emit({ type: 'run.status', text });
    current.close();

    const got = await frames(await fetch(`${origin}/?after=2`));
    assert.equal(got.length, 1);
    assert.match(got[0]!, /^event: backlog\nid: 3\n/);
  });

  it('已经收尾的运行：补发完积压就结束响应', async () => {
    current = new RunStream();
    current.emit({ type: 'run.completed', runId: 'r1' });
    current.close();

    assert.equal((await frames(await fetch(`${origin}/`))).length, 1);
  });

  it('没有事件时也会定时发心跳注释帧，保活', async () => {
    heartbeatMs = 20;
    current = new RunStream();
    const response = await fetch(`${origin}/`);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes(': ping\n\n')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      text += decoder.decode(value, { stream: true });
    }
    await reader.cancel();
    assert.match(text, /: ping\n\n/);
  });

  it('客户端断开只是退订，运行的事件流不受影响', async () => {
    current = new RunStream();
    const response = await fetch(`${origin}/`);
    const reader = response.body!.getReader();
    current.emit({ type: 'run.status', text: 'a' });
    await reader.read();
    assert.equal(current.subscribers, 1);

    await reader.cancel();
    for (let tries = 0; tries < 50 && current.subscribers > 0; tries++) await new Promise((r) => setTimeout(r, 10));

    assert.equal(current.subscribers, 0);
    assert.equal(current.closed, false);
    current.emit({ type: 'run.status', text: 'b' });
    assert.equal(collect(current).entries.length, 2);
  });
});
