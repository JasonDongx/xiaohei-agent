// 端到端：真的启动 Host 服务，模型端是本机的假网关。
// 验证「运行和连接分开」：提问那条连接断了，运行照跑；界面按序号接回，补发积压，再批确认、停止都管用。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { MemoryStore } from '../memory.ts';
import { fakeGateway } from '../test-fixtures/fake-gateway.ts';
import { frames, type Frame } from '../test-fixtures/sse-frames.ts';
import type { HostEvent, SessionView } from './protocol.ts';
import { chatSessionFile } from './chat-sessions.ts';
import { startDesktopServer, type RunningDesktopServer } from './server.ts';

describe('运行和连接分开（真 Host 服务 + 假网关）', () => {
  const gateway = fakeGateway();
  const saved = { ...process.env };
  let root = '';
  let server: RunningDesktopServer;
  let origin = '';

  const api = (pathname: string, init: RequestInit = {}) =>
    fetch(`${origin}${pathname}`, { ...init, headers: { 'content-type': 'application/json', ...init.headers } });
  const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'xh-run-e2e-'));
    process.env.XIAOHEI_BASE_URL = await gateway.listen();
    process.env.XIAOHEI_API_KEY = 'test_key';
    process.env.XIAOHEI_MODEL = 'api/claude-fake';
    process.env.PI_CODING_AGENT_DIR = path.join(root, 'data', 'pi-agent');
    server = await startDesktopServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: path.join(root, 'data'),
      webRoot: path.join(root, 'web'),
    });
    origin = `http://127.0.0.1:${server.port}`;
    // 手动模式：跑命令要问，运行就会停在确认上，正好用来模拟「人不在」。
    await api('/api/prefs', { method: 'PUT', body: JSON.stringify({ approvalMode: 'manual' }) });
  });

  after(async () => {
    await server.close();
    await gateway.close();
    for (const key of ['XIAOHEI_BASE_URL', 'XIAOHEI_API_KEY', 'XIAOHEI_MODEL', 'PI_CODING_AGENT_DIR']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await rm(root, { recursive: true, force: true });
  });

  /** 新建一个自由对话会话。标题先手动改掉，免得自动起名也去占假网关的脚本。 */
  async function newSession(): Promise<string> {
    const { session } = await json<{ session: SessionView }>(
      await api('/api/sessions', { method: 'POST', body: JSON.stringify({ workspaceId: null }) }),
    );
    await api(`/api/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title: '端到端' }) });
    return session.id;
  }

  /** 发一问，读到任务停在确认上，然后把这条连接掐掉（像手机锁屏）。返回运行 id 和确认 id。 */
  async function startThenDisconnect(sessionId: string): Promise<{ runId: string; approvalId: string; seen: number }> {
    gateway.steps([{ tool: 'bash', input: { command: 'echo hello > out.txt' } }, { text: '写好了' }]);
    const abort = new AbortController();
    const response = await api(`/api/sessions/${sessionId}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message: '写个文件' }),
      signal: abort.signal,
    });
    let runId = '';
    let approvalId = '';
    let seen = 0;
    for await (const frame of frames(response)) {
      seen = frame.id ?? seen;
      assert.equal(frame.name, '', '提问那条连接上的都是新事件，不带 backlog');
      if (frame.event.type === 'run.started') runId = frame.event.runId;
      if (frame.event.type === 'approval.requested') {
        approvalId = frame.event.approval.id;
        break;
      }
    }
    abort.abort();
    assert.ok(runId && approvalId, '应该读到 run.started 和 approval.requested');
    return { runId, approvalId, seen };
  }

  it('同一个会话下一问查到最新规则，固定提示词不变，也不把召回写进会话原文', async () => {
    const sessionId = await newSession();
    const dataDir = path.join(root, 'data');
    const store = new MemoryStore(path.join(dataDir, 'memory'));
    const save = (rule: string) => store.apply('memory-fixture', null, [{
      op: 'save', bucket: 'global', name: 'memory-refresh-test', type: 'feedback', mode: 'always',
      description: '样例规则', rule, content: '只有主动读时才能看见的依据',
    }]);
    const ask = async (message: string) => {
      const response = await api(`/api/sessions/${sessionId}/chat`, { method: 'POST', body: JSON.stringify({ message }) });
      let runId = '';
      for await (const { event } of frames(response)) if (event.type === 'run.started') runId = event.runId;
      assert.ok(runId);
      await api(`/api/runs/${runId}/memory`);
    };
    await save('执行前必须标注甲版本');
    gateway.steps([{ tool: 'memory_view', input: { path: '/memories/global/memory-refresh-test.md' } }, { text: '收到' }, { text: '{"diary":"","candidates":[]}' }]);
    await ask('前一问');
    const first = gateway.requests[0];
    assert.match(JSON.stringify(first.messages), /执行前必须标注甲版本/);
    assert.doesNotMatch(JSON.stringify(first.messages), /只有主动读时才能看见的依据/);
    assert.match(JSON.stringify(gateway.requests[1].messages), /只有主动读时才能看见的依据/);
    await save('执行前必须标注乙版本');
    gateway.steps([{ text: '更新后的回答' }, { text: '{"diary":"","candidates":[]}' }]);
    await ask('下一问');
    const next = gateway.requests[0];
    assert.deepEqual(next.system, first.system);
    assert.match(JSON.stringify(next.messages), /执行前必须标注乙版本/);
    assert.doesNotMatch(JSON.stringify(next.messages), /执行前必须标注甲版本/);
    assert.doesNotMatch(await readFile(chatSessionFile(dataDir, sessionId), 'utf8'), /小黑宿主提供的本轮记忆资料/);
    await store.apply('memory-fixture', null, [{ op: 'delete', bucket: 'global', name: 'memory-refresh-test' }]);
  });

  const sessionOf = async (id: string) =>
    (await json<{ sessions: SessionView[] }>(await api('/api/sessions'))).sessions.find((item) => item.id === id)!;

  it('提问的连接断了：运行照跑，会话列表里能看到它；按序号接回后批确认，跑到结束', async () => {
    const sessionId = await newSession();
    const { runId, approvalId, seen } = await startThenDisconnect(sessionId);
    await sleep(150);

    // 断开不再等于中断：运行还在，会话上没有「被中断」的标记。
    const live = await sessionOf(sessionId);
    assert.equal(live.activeRun?.runId, runId);
    assert.equal(live.interruptedAt, undefined);

    // 从头接回：确认还挂着，积压带 backlog 标记。
    const events = await api(`/api/runs/${runId}/events?after=0`);
    assert.equal(events.status, 200);
    const received: Frame[] = [];
    let decided = false;
    for await (const frame of frames(events)) {
      received.push(frame);
      if (frame.event.type === 'approval.requested' && !decided) {
        decided = true;
        const answered = await api(`/api/runs/${runId}/approvals/${approvalId}`, {
          method: 'POST',
          body: JSON.stringify({ decision: 'allow' }),
        });
        assert.equal(answered.status, 200);
      }
    }

    const types = received.map((frame) => frame.event.type);
    assert.equal(types[0], 'run.started');
    assert.ok(types.includes('approval.requested'));
    assert.deepEqual(types.at(-1), 'run.completed', '流要在运行收尾时结束，最后一条是结局');
    assert.ok(types.indexOf('tool.completed') > types.indexOf('approval.requested'));
    // 批之前的都是补发的积压，批之后的是新事件。
    const approvalAt = types.indexOf('approval.requested');
    assert.ok(received.slice(0, approvalAt + 1).every((frame) => frame.name === 'backlog'));
    assert.ok(received.slice(approvalAt + 1).every((frame) => frame.name === ''));
    // 序号只增不减，并且比断开前看到的更新。
    const ids = received.map((frame) => frame.id!);
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
    assert.ok(ids.at(-1)! > seen);

    // 运行收尾后：会话列表里不再有 activeRun，标成做完了。
    const done = await sessionOf(sessionId);
    assert.equal(done.activeRun, undefined);
    assert.equal(done.finishedKind, 'done');

    // 收尾后一阵子内仍能接回看结局；游标在最新处时没有新东西，流立刻结束。
    const late = await api(`/api/runs/${runId}/events?after=${ids.at(-1)}`);
    assert.equal(late.status, 200);
    assert.equal((await late.text()).trim(), '');

    // 后台整理记忆的任务要等它跑完，免得测试结束时它还在连假网关。
    await api(`/api/runs/${runId}/memory`);
  });

  it('刚跑完的回复在实时事件里就带分叉用的条目 id，和重新加载历史得到的一致', async () => {
    const sessionId = await newSession();
    gateway.steps([{ tool: 'read', input: { path: 'nope.txt' } }, { text: '读完了' }]);
    const response = await api(`/api/sessions/${sessionId}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message: '读一下' }),
    });
    const events: HostEvent[] = [];
    for await (const frame of frames(response)) events.push(frame.event);
    const runId = events.find((event) => event.type === 'run.started')?.runId;

    // 这一问有两轮回复（调工具一轮、收尾一轮），每轮各补一条。
    const entries = events.filter((event) => event.type === 'message.entry');
    assert.equal(entries.length, 2);
    const completed = events.filter((event) => event.type === 'message.completed');
    assert.deepEqual(
      entries.map((event) => event.messageId),
      completed.map((event) => event.messageId),
    );
    // 补的事件要排在对应回复收尾之后，界面才有条目可补。
    for (const entry of entries) {
      const completedAt = events.findIndex((event) => event.type === 'message.completed' && event.messageId === entry.messageId);
      assert.ok(completedAt >= 0 && completedAt < events.indexOf(entry));
    }

    const { items } = await json<{ items: { kind: string; id: string; entryId?: string }[] }>(
      await api(`/api/sessions/${sessionId}/messages`),
    );
    for (const entry of entries) {
      assert.equal(items.find((item) => item.kind === 'assistant' && item.id === entry.messageId)?.entryId, entry.entryId);
    }

    // 后台整理记忆的任务要等它跑完，免得测试结束时它还在连假网关。
    if (runId) await api(`/api/runs/${runId}/memory`);
  });

  it('断线之后在另一条连接上停止：停止管用，接回的流收到 run.cancelled 并结束', async () => {
    const sessionId = await newSession();
    const { runId } = await startThenDisconnect(sessionId);
    await sleep(150);
    assert.equal((await sessionOf(sessionId)).activeRun?.runId, runId, '断开后运行还在');

    const events = await api(`/api/runs/${runId}/events`);
    const received: HostEvent['type'][] = [];
    let cancelled = false;
    for await (const frame of frames(events)) {
      received.push(frame.event.type);
      if (frame.event.type === 'approval.requested' && !cancelled) {
        cancelled = true;
        assert.equal((await api(`/api/runs/${runId}/cancel`, { method: 'POST' })).status, 202);
      }
    }

    assert.equal(received.at(-1), 'run.cancelled');
    const after = await sessionOf(sessionId);
    assert.equal(after.activeRun, undefined);
    assert.equal(after.interruptedAt, undefined, '用户主动停止不算被打断');
  });

  it('不存在的运行返回 404；游标不是非负整数返回 400', async () => {
    const missing = await api('/api/runs/run-nope/events');
    assert.equal(missing.status, 404);
    assert.match((await json<{ error: string }>(missing)).error, /已经结束/);

    const sessionId = await newSession();
    const { runId } = await startThenDisconnect(sessionId);
    for (const bad of ['abc', '-1', '1.5', '']) {
      const response = await api(`/api/runs/${runId}/events?after=${encodeURIComponent(bad)}`);
      assert.equal(response.status, 400, `after=${bad}`);
    }
    // 收拾：停掉这个还挂在确认上的运行。
    await api(`/api/runs/${runId}/cancel`, { method: 'POST' });
    for (let tries = 0; tries < 50 && (await sessionOf(sessionId)).activeRun; tries++) await sleep(50);
    assert.equal((await sessionOf(sessionId)).activeRun, undefined);
  });

  it('标准 SSE 重连：用 Last-Event-ID 头代替 after', async () => {
    const sessionId = await newSession();
    const { runId, seen } = await startThenDisconnect(sessionId);

    const response = await api(`/api/runs/${runId}/events`, { headers: { 'last-event-id': String(seen) } });
    // 游标已经在最新处：接上后应该什么积压也没有，只是保持连接等新事件。
    const reader = response.body!.getReader();
    const raced = await Promise.race([reader.read().then(() => 'data'), sleep(200).then(() => 'quiet')]);
    assert.equal(raced, 'quiet');
    await reader.cancel();

    await api(`/api/runs/${runId}/cancel`, { method: 'POST' });
    for (let tries = 0; tries < 50 && (await sessionOf(sessionId)).activeRun; tries++) await sleep(50);
  });

  it('回复被长度上限截断：自动接着写，界面上并成同一条回复，不算失败', async () => {
    const sessionId = await newSession();
    gateway.steps([{ text: '前半段', length: true }, { text: '后半段' }]);
    const response = await api(`/api/sessions/${sessionId}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message: '写一篇' }),
    });
    const events: HostEvent[] = [];
    for await (const frame of frames(response)) events.push(frame.event);
    const runId = events.find((event) => event.type === 'run.started')?.runId;

    // 模型被自动要求接着写：第二次请求带上了内部的续写提示（不显示成用户消息）。
    assert.ok(gateway.requests.length >= 2);
    assert.match(JSON.stringify(gateway.requests[1]?.messages.at(-1)), /达到长度上限被截断了/);

    // 只开始过一条消息；两次完成用同一个消息 id，最后一条是合并后的全文。
    assert.equal(events.filter((event) => event.type === 'message.started').length, 1);
    const completed = events.filter(
      (event): event is Extract<HostEvent, { type: 'message.completed' }> => event.type === 'message.completed',
    );
    assert.equal(completed.length, 2);
    assert.equal(completed[0].messageId, completed[1].messageId);
    assert.equal(completed[0].error, undefined);
    assert.equal(completed[1].text, '前半段后半段');
    assert.equal(completed[1].stopReason, 'stop');
    assert.equal(completed[1].error, undefined);
    assert.equal(events.some((event) => event.type === 'run.failed'), false);
    assert.equal(events.at(-1)?.type, 'run.completed');

    // 重新加载历史得到同一条回复，续写提示不在时间线里。
    const { items } = await json<{ items: { kind: string; text?: string }[] }>(
      await api(`/api/sessions/${sessionId}/messages`),
    );
    const assistants = items.filter((item) => item.kind === 'assistant');
    assert.equal(assistants.length, 1);
    assert.equal(assistants[0].text, '前半段后半段');

    if (runId) await api(`/api/runs/${runId}/memory`);
  });

  it('自动续写用尽还是被截断：落下「继续」提示，不标成失败', async () => {
    const sessionId = await newSession();
    gateway.steps([
      { text: '一', length: true },
      { text: '二', length: true },
      { text: '三', length: true },
    ]);
    const response = await api(`/api/sessions/${sessionId}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message: '写长文' }),
    });
    const events: HostEvent[] = [];
    for await (const frame of frames(response)) events.push(frame.event);

    // 第一次 + 自动续写两次，一共三次请求。
    assert.equal(gateway.requests.length, 3);
    assert.equal(events.filter((event) => event.type === 'message.started').length, 1);
    const completed = events.filter(
      (event): event is Extract<HostEvent, { type: 'message.completed' }> => event.type === 'message.completed',
    );
    assert.equal(completed.at(-1)?.text, '一二三');
    assert.equal(completed.at(-1)?.stopReason, 'length');
    assert.equal(completed.every((event) => event.error === undefined), true);

    const notice = events.find((event) => event.type === 'notice');
    assert.ok(notice && notice.type === 'notice' && notice.item.continuePrompt === true);
    assert.match(notice.type === 'notice' ? notice.item.text : '', /长度上限/);
    const failed = events.find((event) => event.type === 'run.failed');
    assert.ok(failed && failed.type === 'run.failed' && failed.resumable === true);
    assert.equal(events.some((event) => event.type === 'run.completed'), false);

    const session = await sessionOf(sessionId);
    assert.ok(session.interruptedAt);
    assert.equal(session.finishedKind, undefined);
  });

  it('工具调用参数被截断：这次调用不算失败，pi 让模型重发后继续，不触发自动续写', async () => {
    const sessionId = await newSession();
    gateway.steps([
      { tool: 'read', input: { path: 'nope.txt' }, length: true },
      { tool: 'read', input: { path: 'nope.txt' } },
      { text: '读完了' },
    ]);
    const response = await api(`/api/sessions/${sessionId}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message: '读一下' }),
    });
    const events: HostEvent[] = [];
    for await (const frame of frames(response)) events.push(frame.event);
    const runId = events.find((event) => event.type === 'run.started')?.runId;

    // 三次请求：截断 → 模型重发 read → 收尾文字（后面的可能还有后台整理记忆的请求）；
    // 重发不是自动续写，第二条消息该新开条目。
    assert.ok(gateway.requests.length >= 3);
    assert.equal(events.filter((event) => event.type === 'message.started').length, 3);
    const completed = events.filter(
      (event): event is Extract<HostEvent, { type: 'message.completed' }> => event.type === 'message.completed',
    );
    assert.equal(completed[0].stopReason, 'length');
    assert.equal(completed[0].error, undefined);
    assert.equal(completed.at(-1)?.text, '读完了');

    // 被截断、没执行的那次 read 显示成完成 + 中文说明，不按失败标红。
    const tools = events.filter(
      (event): event is Extract<HostEvent, { type: 'tool.completed' }> => event.type === 'tool.completed',
    );
    assert.equal(tools[0].isError, false);
    assert.match(tools[0].output, /被截断了，没有执行/);

    // 重新加载历史：截断的回复不挂报错，工具步骤也不是红叉。
    const { items } = await json<{ items: { kind: string; state?: string; error?: string; output?: string }[] }>(
      await api(`/api/sessions/${sessionId}/messages`),
    );
    const assistants = items.filter((item) => item.kind === 'assistant');
    assert.equal(assistants.every((item) => item.error === undefined), true);
    const firstTool = items.find((item) => item.kind === 'tool');
    assert.equal(firstTool?.state, 'complete');
    assert.match(firstTool?.output ?? '', /被截断了，没有执行/);

    if (runId) await api(`/api/runs/${runId}/memory`);
  });
});
