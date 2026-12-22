import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { recordView } from './board.ts';
import { entriesToTimeline, interruptedNotice, TRUNCATED_TOOL_TEXT, usageView, type SessionEntryLike } from './views.ts';

const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 };

function message(id: string, value: Record<string, unknown>): SessionEntryLike {
  return { type: 'message', id, message: value as SessionEntryLike['message'] };
}

describe('entriesToTimeline', () => {
  it('工具结果带上助手消息里的参数，edit 带上 diff', () => {
    const items = entriesToTimeline([
      { type: 'session', id: 'h' },
      message('s', { role: 'system', content: '', timestamp: 1 }),
      message('u', { role: 'user', content: '改一下', timestamp: 2 }),
      message('a', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call1', name: 'edit', arguments: { path: 'a.ts' } }],
        stopReason: 'toolUse',
        usage,
        timestamp: 3,
      }),
      message('t', {
        role: 'toolResult',
        toolCallId: 'call1',
        toolName: 'edit',
        content: [{ type: 'text', text: 'ok' }],
        details: { diff: '-a\n+b', patch: '' },
        isError: false,
        timestamp: 4,
      }),
    ]);
    assert.deepEqual(items.map((item) => item.kind), ['user', 'assistant', 'tool']);
    const tool = items[2];
    assert.equal(tool.kind, 'tool');
    if (tool.kind === 'tool') {
      assert.deepEqual(tool.args, { path: 'a.ts' });
      assert.equal(tool.diff, '-a\n+b');
      assert.equal(tool.id, 'tool-call1');
    }
  });

  it('思考内容和耗时带进时间线，隐去的思考块不显示', () => {
    const items = entriesToTimeline([
      message('a', {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: ' 先看 server.ts ' },
          { type: 'thinking', thinking: '', thinkingSignature: 'x', redacted: true },
          { type: 'thinking', thinking: '再改界面' },
          { type: 'text', text: '改好了' },
        ],
        stopReason: 'stop',
        usage,
        timestamp: 20,
        durationMs: 1500,
      }),
      message('b', { role: 'assistant', content: [{ type: 'text', text: '没思考' }], stopReason: 'stop', usage, timestamp: 21 }),
    ]);
    const [thought, plain] = items;
    assert.equal(thought.kind === 'assistant' && thought.thinking, '先看 server.ts\n\n再改界面');
    assert.equal(thought.kind === 'assistant' && thought.durationMs, 1500);
    assert.equal(thought.kind === 'assistant' && thought.text, '改好了');
    assert.equal(plain.kind === 'assistant' && 'thinking' in plain, false);
    assert.equal(plain.kind === 'assistant' && 'durationMs' in plain, false);
  });

  it('停止和出错的回复标成错误', () => {
    const items = entriesToTimeline([
      message('a', { role: 'assistant', content: [{ type: 'text', text: '写到一半' }], stopReason: 'aborted', usage, timestamp: 5 }),
      message('b', { role: 'assistant', content: [], stopReason: 'error', errorMessage: '402 额度用完', usage, timestamp: 6 }),
    ]);
    assert.equal(items[0].kind === 'assistant' && items[0].error, '已停止');
    assert.equal(items[1].kind === 'assistant' && items[1].error, '402 额度用完');
  });

  it('压缩条目显示成提示，同一毫秒的消息 id 不重复', () => {
    const items = entriesToTimeline([
      message('u1', { role: 'user', content: 'a', timestamp: 7 }),
      message('u2', { role: 'user', content: 'b', timestamp: 7 }),
      { type: 'compaction', id: 'c1', timestamp: '2026-11-30T00:00:00.000Z', tokensBefore: 52_000 },
    ]);
    assert.deepEqual(items.map((item) => item.id), ['user-7', 'user-7-2', 'notice-c1']);
    assert.match(items[2].kind === 'notice' ? items[2].text : '', /52k/);
  });

  it('提问和回复都带上会话条目 id，分叉时指回它', () => {
    const items = entriesToTimeline([
      message('u1', { role: 'user', content: '改一下', timestamp: 8 }),
      message('a1', { role: 'assistant', content: [{ type: 'text', text: '好了' }], stopReason: 'stop', usage, timestamp: 9 }),
    ]);
    assert.deepEqual(
      items.map((item) => (item.kind === 'user' || item.kind === 'assistant' ? item.entryId : undefined)),
      ['u1', 'a1'],
    );
  });
});

describe('interruptedNotice', () => {
  it('应用退出造成的中断用默认说法，带「继续」', () => {
    const notice = interruptedNotice('2026-12-10T06:00:00.000Z');
    assert.equal(notice.continuePrompt, true);
    assert.match(notice.text, /退出时中断了/);
    assert.equal(notice.timestamp, Date.parse('2026-12-10T06:00:00.000Z'));
  });

  it('被自动停下的中断用那句说明当正文，同样带「继续」', () => {
    const notice = interruptedNotice('2026-12-10T06:00:00.000Z', 'take_snapshot 用同样的参数调了 3 次，先停下。');
    assert.equal(notice.text, 'take_snapshot 用同样的参数调了 3 次，先停下。');
    assert.equal(notice.continuePrompt, true);
  });
});

describe('图片', () => {
  it('user 消息里的图片带进时间线，只贴图不写字也留', () => {
    const items = entriesToTimeline([
      message('u1', {
        role: 'user',
        content: [{ type: 'image', data: 'QUJD', mimeType: 'image/png' }],
        timestamp: 10,
      }),
      message('u2', {
        role: 'user',
        content: [
          { type: 'text', text: '看这张图' },
          { type: 'image', data: 'REVG', mimeType: 'image/jpeg' },
        ],
        timestamp: 11,
      }),
      message('u3', { role: 'user', content: '只是文字', timestamp: 12 }),
    ]);
    assert.equal(items.length, 3);
    const [onlyImage, withText] = items;
    assert.equal(onlyImage.kind, 'user');
    if (onlyImage.kind === 'user') {
      assert.equal(onlyImage.text, '');
      assert.deepEqual(onlyImage.images, [{ data: 'QUJD', mimeType: 'image/png' }]);
    }
    assert.equal(withText.kind, 'user');
    if (withText.kind === 'user') {
      assert.equal(withText.text, '看这张图');
      assert.deepEqual(withText.images, [{ data: 'REVG', mimeType: 'image/jpeg' }]);
    }
  });
});

describe('回复被长度上限截断', () => {
  it('不再标成错误；自动续写紧接在后面的那一段并成同一条回复', () => {
    const items = entriesToTimeline([
      message('u', { role: 'user', content: '写', timestamp: 60 }),
      message('a1', {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '先想' },
          { type: 'text', text: '前半段' },
        ],
        stopReason: 'length',
        usage: { ...usage, output: 10 },
        timestamp: 61,
        durationMs: 100,
      }),
      // 自动续写的提示是 custom_message，不在时间线上出现。
      { type: 'custom_message', id: 'cm', timestamp: '2026-12-22T00:00:00.000Z' },
      message('a2', {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '再想' },
          { type: 'text', text: '后半段' },
        ],
        stopReason: 'stop',
        usage: { ...usage, output: 7 },
        timestamp: 62,
        durationMs: 50,
      }),
    ]);
    assert.equal(items.length, 2);
    const reply = items[1];
    assert.equal(reply.kind, 'assistant');
    if (reply.kind !== 'assistant') return;
    assert.equal(reply.id, 'assistant-61');
    assert.equal(reply.text, '前半段后半段');
    assert.equal(reply.thinking, '先想\n\n再想');
    assert.equal(reply.stopReason, 'stop');
    assert.equal(reply.state, 'complete');
    assert.equal('error' in reply, false);
    assert.equal(reply.durationMs, 150);
    assert.equal(reply.usage?.output, 17);
    assert.equal(reply.usage?.input, 20);
    assert.equal(reply.entryId, 'a2');
  });

  it('中间隔着用户回「继续」时不算自动续写，不合并', () => {
    const items = entriesToTimeline([
      message('a1', { role: 'assistant', content: [{ type: 'text', text: '前半' }], stopReason: 'length', usage, timestamp: 70 }),
      message('u', { role: 'user', content: '继续', timestamp: 71 }),
      message('a2', { role: 'assistant', content: [{ type: 'text', text: '后半' }], stopReason: 'stop', usage, timestamp: 72 }),
    ]);
    assert.equal(items.length, 3);
    assert.equal(items[0].kind === 'assistant' && items[0].text, '前半');
    assert.equal(items[0].kind === 'assistant' && 'error' in items[0], false);
    assert.equal(items[2].kind === 'assistant' && items[2].text, '后半');
  });

  it('参数太长被截断、没执行的工具调用不标红，换成中文说明', () => {
    const items = entriesToTimeline([
      message('a', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'x.html' } }],
        stopReason: 'length',
        usage,
        timestamp: 80,
      }),
      message('t', {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'write',
        isError: true,
        timestamp: 81,
        content: [
          {
            type: 'text',
            text: 'Tool call "write" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.',
          },
        ],
      }),
    ]);
    const tool = items[1];
    assert.equal(tool.kind, 'tool');
    if (tool.kind !== 'tool') return;
    assert.equal(tool.state, 'complete');
    assert.equal(tool.output, TRUNCATED_TOOL_TEXT);
    assert.equal('args' in tool, false);
  });
});

describe('recordView', () => {
  it('新旧两种格式都认', () => {
    assert.deepEqual(recordView({ type: 'user', message: { role: 'user', timestamp: 1 } }), {
      role: 'user',
      timestamp: 1,
      stopReason: null,
      usage: undefined,
      model: null,
    });
    assert.equal(recordView({ type: 'message', message: { role: 'assistant', timestamp: 2, stopReason: 'stop', usage } })?.stopReason, 'stop');
    // 回复用的模型：优先 responseModel（配成路由名时它才是实际应答的），没有再用 model，都没有为 null。
    const reply = (extra: Record<string, unknown>) =>
      recordView({ type: 'message', message: { role: 'assistant', timestamp: 2, usage, ...extra } })?.model;
    assert.equal(reply({ model: 'claude-auto', responseModel: 'sonnet-5.5' }), 'sonnet-5.5');
    assert.equal(reply({ model: ' sonnet-5.5 ' }), 'sonnet-5.5');
    assert.equal(reply({ model: 'x', responseModel: '  ' }), 'x');
    assert.equal(reply({}), null);
    assert.equal(recordView({ type: 'message', message: { role: 'system', timestamp: 3 } }), undefined);
    assert.equal(recordView({ type: 'compaction', summary: 'x' }), undefined);
  });
});

describe('usageView', () => {
  it('带出写缓存的 token，界面算「新输入」要用', () => {
    const view = usageView({ input: 1, output: 2, cacheRead: 300, cacheWrite: 40, totalTokens: 343, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
    assert.equal(view.cacheWrite, 40);
    assert.equal(view.cacheRead, 300);
    assert.equal(view.input, 1);
  });
});
