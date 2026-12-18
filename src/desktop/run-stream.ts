import type { ServerResponse } from 'node:http';
import { openEventStream, writeEvent } from './http-utils.ts';
import type { HostEvent } from './protocol.ts';

/** 一条带序号的事件。序号从 1 起只增不减；日志压缩后序号会有空洞，客户端只拿它当「看到哪了」的游标。 */
export type StampedEvent = { seq: number; event: HostEvent };

export type StreamSink = {
  /** replayed 为 true 表示这条是接上时补发的积压，不是刚发生的。 */
  event(entry: StampedEvent, replayed: boolean): void;
  /** 这个运行收尾了，不会再有事件。 */
  end(): void;
};

/** 空闲连接的保活间隔：手机网络和中间代理会掐掉长时间没有数据的连接，等确认时可能几分钟没有事件。 */
export const HEARTBEAT_MS = 15_000;

/**
 * 一个运行的事件流：运行往里发，界面按游标接入。
 *
 * 运行和连接分开：界面断了（刷新、锁屏、换网络）运行照跑，回来用上次看到的序号接上，
 * 积压的事件补发一遍，再接着收新的。事件留在 Host 内存里，运行结束后保留一阵再丢（见 server.ts）。
 *
 * 日志里不留已经收尾的消息的逐字增量：`message.completed` 带着完整的正文和思考，界面以它为准，
 * 增量是日志里最占地方的部分，丢掉它们补发的结果不变。还没收尾的消息的增量一条不丢。
 */
export class RunStream {
  readonly #log: StampedEvent[] = [];
  readonly #sinks = new Set<StreamSink>();
  #next = 1;
  #closed = false;

  get closed(): boolean {
    return this.#closed;
  }

  /** 现在有几个连接在收。 */
  get subscribers(): number {
    return this.#sinks.size;
  }

  /** 发一条事件：记进日志，推给所有连接。收尾之后再发的事件直接丢掉。 */
  emit(event: HostEvent): void {
    if (this.#closed) return;
    const entry: StampedEvent = { seq: this.#next++, event };
    this.#log.push(entry);
    if (event.type === 'message.completed') this.#dropIncrements(event.messageId);
    for (const sink of [...this.#sinks]) {
      // 一个连接写不出去不能连累运行和别的连接。
      try {
        sink.event(entry, false);
      } catch (error) {
        this.#sinks.delete(sink);
        console.warn(`[run-stream] 推送失败，断开这个连接：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** 运行收尾：通知所有连接结束。日志还在，之后接上的连接补发完积压就会收到结束。 */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const sinks = [...this.#sinks];
    this.#sinks.clear();
    for (const sink of sinks) sink.end();
  }

  /**
   * 从游标之后接上：先补发序号大于 after 的积压，再收新事件。返回退订函数。
   * 补发和接入在同一个同步段里完成，中间不会漏掉也不会重复。
   */
  subscribe(after: number, sink: StreamSink): () => void {
    for (const entry of this.#log) {
      if (entry.seq > after) sink.event(entry, true);
    }
    if (this.#closed) {
      sink.end();
      return () => undefined;
    }
    this.#sinks.add(sink);
    return () => {
      this.#sinks.delete(sink);
    };
  }

  #dropIncrements(messageId: string): void {
    let write = 0;
    for (const entry of this.#log) {
      const { event } = entry;
      const increment =
        (event.type === 'message.delta' || event.type === 'message.thinking') && event.messageId === messageId;
      if (!increment) this.#log[write++] = entry;
    }
    this.#log.length = write;
  }
}

/**
 * 把一个运行的事件流接到一个 SSE 响应上：补发 after 之后的积压，再往后推新事件，运行收尾时结束响应。
 * 连接断了只是退订，运行不受影响。每条事件带 `id:`（序号），补发的积压带 `event: backlog`。
 */
export function pipeStream(res: ServerResponse, stream: RunStream, after: number, heartbeatMs = HEARTBEAT_MS): void {
  openEventStream(res);
  // 没有积压可补时也要让客户端马上拿到响应头，知道已经接上了。
  res.flushHeaders();
  const beat = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, heartbeatMs);
  beat.unref();
  const unsubscribe = stream.subscribe(after, {
    event: (entry, replayed) =>
      writeEvent(res, entry.event, replayed ? { id: entry.seq, name: 'backlog' } : { id: entry.seq }),
    end: () => {
      clearInterval(beat);
      res.end();
    },
  });
  res.on('close', () => {
    clearInterval(beat);
    unsubscribe();
  });
}
