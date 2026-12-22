import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { AUTO_CONTINUE_LIMIT, AUTO_CONTINUE_PROMPT, AUTO_CONTINUE_TYPE, createAutoContinueExtension } from './auto-continue.ts';

type Draft = { type: string; customType?: string; content?: unknown; display?: boolean };
type Result = { entries?: Draft[]; continue?: boolean };

function turnEnd(options: { stopReason?: string; toolResults?: unknown[]; pending?: number; entries?: Draft[] } = {}) {
  return {
    type: 'turn_end',
    turnIndex: 0,
    message: { role: 'assistant', stopReason: options.stopReason ?? 'length', content: [] },
    toolResults: options.toolResults ?? [],
    entries: options.entries ?? [],
    continue: false,
    context: { pendingMessages: Array.from({ length: options.pending ?? 0 }, () => ({ role: 'user' })) },
  };
}

function handlerFor(options?: { limit?: number; aborted?: () => boolean }) {
  let handler: ((event: unknown) => Result | undefined) | undefined;
  const pi = {
    on: (name: string, fn: (event: unknown) => Result | undefined) => {
      if (name === 'turn_end') handler = fn;
    },
  } as unknown as ExtensionAPI;
  createAutoContinueExtension(options)(pi);
  assert.ok(handler, '应该注册了 turn_end 钩子');
  return handler;
}

describe('回复截断时自动续写', () => {
  it('截断且没有工具结果：追加一条不上屏的内部提示并让 loop 继续', () => {
    const result = handlerFor()(turnEnd());
    assert.equal(result?.continue, true);
    assert.equal(result?.entries?.length, 1);
    assert.deepEqual(result?.entries?.[0], {
      type: 'custom_message',
      customType: AUTO_CONTINUE_TYPE,
      content: AUTO_CONTINUE_PROMPT,
      display: false,
    });
  });

  it('保留别的扩展已经加进来的条目', () => {
    const existing = { type: 'custom', customType: 'other', data: 1 };
    const result = handlerFor()(turnEnd({ entries: [existing] }));
    assert.deepEqual(result?.entries?.[0], existing);
    assert.equal(result?.entries?.length, 2);
  });

  it(`最多自动续 ${AUTO_CONTINUE_LIMIT} 次，之后交还给「继续」`, () => {
    const handler = handlerFor();
    for (let index = 0; index < AUTO_CONTINUE_LIMIT; index++) assert.equal(handler(turnEnd())?.continue, true);
    assert.equal(handler(turnEnd()), undefined);
  });

  it('正常结束、带工具结果、用户有插话、已经停了时都不续写', () => {
    for (const event of [
      turnEnd({ stopReason: 'stop' }),
      turnEnd({ toolResults: [{ role: 'toolResult' }] }),
      turnEnd({ pending: 1 }),
    ]) {
      assert.equal(handlerFor()(event), undefined);
    }
    assert.equal(handlerFor({ aborted: () => true })(turnEnd()), undefined);
  });
});
