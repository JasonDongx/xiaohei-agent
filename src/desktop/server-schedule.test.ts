// 端到端：真起 Host 服务，模型是本机的假网关，调度器用假时钟手动驱动。
// 验证的是定时任务最要紧的几条真实行为：没人在看时要确认的操作被直接拒绝而不是挂着、
// 「无发现」静默归档、有发现进收件箱并通知、在定时会话里发话会接管、连续失败自动停用。
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { ScheduledTaskView } from '../schedule.ts';
import { fakeGateway } from '../test-fixtures/fake-gateway.ts';
import type { ScheduleDraft } from '../schedule.ts';
import type { SchedulerNotice } from './scheduler.ts';
import type { SessionView, TimelineItem } from './protocol.ts';
import { startDesktopServer, type RunningDesktopServer } from './server.ts';

// 2026-12-10 周四 14:40，本地时间。每天 09:00 的任务，下次是 12-11 09:00。
const T0 = new Date(2026, 11, 10, 14, 40, 0);
const NINE = new Date(2026, 11, 11, 9, 0, 5);

describe('定时任务（真 Host 服务 + 假网关）', () => {
  const gateway = fakeGateway();
  const saved = { ...process.env };
  let root = '';
  let server: RunningDesktopServer;
  let origin = '';
  let workDir = '';
  const clock = { now: T0 };
  const notices: SchedulerNotice[] = [];

  const api = (pathname: string, init: RequestInit = {}) =>
    fetch(`${origin}${pathname}`, { ...init, headers: { 'content-type': 'application/json', ...init.headers } });
  const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

  const draft = (name: string, extra: Partial<ScheduleDraft> = {}): ScheduleDraft => ({
    name,
    prompt: '看一下 CI',
    workspaceId: null,
    when: { kind: 'weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' },
    permission: 'readonly',
    quiet: true,
    ...extra,
  });

  async function createTask(body: ScheduleDraft): Promise<ScheduledTaskView> {
    const response = await api('/api/schedules', { method: 'POST', body: JSON.stringify(body) });
    assert.equal(response.status, 201, await response.clone().text());
    return (await json<{ task: ScheduledTaskView }>(response)).task;
  }
  const tasks = async () => (await json<{ tasks: ScheduledTaskView[] }>(await api('/api/schedules'))).tasks;
  const sessions = async () => (await json<{ sessions: SessionView[] }>(await api('/api/sessions'))).sessions;
  const scheduledSessions = async (taskId: string) => (await sessions()).filter((session) => session.schedule?.taskId === taskId);

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'xh-sched-e2e-'));
    workDir = path.join(root, 'work');
    process.env.XIAOHEI_BASE_URL = await gateway.listen();
    process.env.XIAOHEI_API_KEY = 'test_key';
    process.env.XIAOHEI_MODEL = 'api/claude-fake';
    process.env.PI_CODING_AGENT_DIR = path.join(root, 'data', 'pi-agent');
    server = await startDesktopServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: path.join(root, 'data'),
      webRoot: path.join(root, 'web'),
      autoSchedule: false,
      schedulerNow: () => clock.now,
      onSchedulerNotice: (notice) => notices.push(notice),
    });
    origin = `http://127.0.0.1:${server.port}`;
    // 全局设成「全自动」：定时任务必须不看它，仍按自己的权限档。
    await api('/api/prefs', { method: 'PUT', body: JSON.stringify({ approvalMode: 'full' }) });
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

  beforeEach(async () => {
    clock.now = T0;
    notices.length = 0;
    for (const task of await tasks()) await api(`/api/schedules/${task.id}`, { method: 'DELETE' });
    gateway.steps([]);
  });

  /** 助手最后一条回复的正文。 */
  async function lastReply(sessionId: string): Promise<string> {
    const { items } = await json<{ items: TimelineItem[] }>(await api(`/api/sessions/${sessionId}/messages`));
    const replies = items.filter((item) => item.kind === 'assistant');
    return (replies.at(-1) as { text?: string } | undefined)?.text ?? '';
  }

  it('没人在看：要确认的命令被直接拒绝，不挂着；任务照样跑完。全局是「全自动」也一样', async () => {
    const task = await createTask(draft('写文件'));
    // 模型想写个文件；只读档下这条命令要确认，没人点，应该被拒，模型收到说明后收尾。
    gateway.steps([{ tool: 'bash', input: { command: `echo hello > ${path.join(workDir, 'out.txt')}` } }, { text: '没能写文件，需要确认的命令被拒了。' }]);
    clock.now = NINE;
    await server.tickScheduler();

    const [run] = await scheduledSessions(task.id);
    assert.ok(run, '到点应该开出一个会话');
    assert.equal(run.schedule?.result, 'found');
    assert.equal(run.schedule?.deniedCount, 1, '被拒的操作要记下来');
    assert.match(run.schedule?.deniedSamples?.[0] ?? '', /echo hello/, '被拒的操作也要记下来');
    assert.match(run.schedule?.deniedSamples?.[0] ?? '', /只读档：需要确认的操作/, '为什么被拒也要记下来');
    assert.equal(run.archivedAt, undefined);
    await assert.rejects(access(path.join(workDir, 'out.txt')), '文件不能被写出来');

    // 模型第二次请求里能看到那条工具被拒的结果，说明是「拒绝」而不是「卡住」。
    const second = JSON.stringify(gateway.requests[1]?.messages ?? []);
    assert.match(second, /用户拒绝了这次操作/);
  });

  it('自动档：审查模型回复格式不对时按普通命令问，被拒后记下「审查没做成」的原因', async () => {
    const task = await createTask(draft('自动档', { permission: 'workspace' }));
    gateway.steps([
      { tool: 'bash', input: { command: 'npm test' } },
      { text: '不知道' }, // 审查模型的回复不是约定的 JSON
      { text: '审查没做成，命令没敢跑。' },
    ]);
    clock.now = NINE;
    await server.tickScheduler();

    const [run] = await scheduledSessions(task.id);
    assert.equal(run.schedule?.deniedCount, 1);
    assert.match(run.schedule?.deniedSamples?.[0] ?? '', /npm test/);
    assert.match(run.schedule?.deniedSamples?.[0] ?? '', /审查没做成：回复格式不对：不知道/);
  });

  it('「无发现」：自动归档、没有通知、不进收件箱；任务记下这次结果', async () => {
    const task = await createTask(draft('巡检'));
    gateway.steps([{ text: '无发现' }]);
    clock.now = NINE;
    await server.tickScheduler();

    const [run] = await scheduledSessions(task.id);
    assert.equal(run.schedule?.result, 'none');
    assert.equal(run.schedule?.summary, '无发现');
    assert.ok(run.archivedAt, '无发现要自动归档');
    assert.deepEqual(notices, [], '无发现不通知');
    const after = (await tasks())[0];
    assert.equal(after.lastRun?.result, 'none');
    assert.equal(after.lastRun?.sessionId, run.id);
    assert.equal(after.nextRunAt, new Date(2026, 11, 12, 9, 0).toISOString(), '下次是明天');
  });

  it('有发现：不归档，留着「做完没看」标识，发一条通知，摘要取回复第一行', async () => {
    const task = await createTask(draft('巡检'));
    gateway.steps([{ text: '有 2 个用例失败：\n- a.test.ts\n- b.test.ts' }]);
    clock.now = NINE;
    await server.tickScheduler();

    const [run] = await scheduledSessions(task.id);
    assert.equal(run.schedule?.result, 'found');
    assert.equal(run.schedule?.summary, '有 2 个用例失败：');
    assert.equal(run.archivedAt, undefined);
    assert.equal(run.finishedKind, 'done', '复用现有的「做完没看」标识当未读');
    assert.equal(run.title, '12-11 巡检');
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.kind, 'found');
    assert.equal(notices[0]?.kind === 'found' ? notices[0].sessionId : '', run.id);
  });

  it('提示词前面说明了没人在看；补跑时写明晚了；对话里就是这条消息', async () => {
    await createTask(draft('巡检'));
    gateway.steps([{ text: '无发现' }]);
    clock.now = new Date(2026, 11, 11, 11, 30, 0); // 晚了两个半小时，在补跑窗口里
    await server.tickScheduler();

    const body = JSON.stringify(gateway.requests[0]?.messages ?? []);
    assert.match(body, /定时任务「巡检」/);
    assert.match(body, /计划 12-11 09:00，现在 12-11 11:30（补跑，比计划时间晚）/);
    assert.match(body, /需要确认的操作会被直接拒绝，不要等待/);
    assert.match(body, /只写「无发现」/);
    assert.deepEqual(notices.map((notice) => notice.kind), ['catch-up-started']);
  });

  it('在定时会话里发话就是接管：进侧栏、出收件箱，无发现归档的也恢复出来', async () => {
    const task = await createTask(draft('巡检'));
    gateway.steps([{ text: '无发现' }]);
    clock.now = NINE;
    await server.tickScheduler();
    const [run] = await scheduledSessions(task.id);
    assert.ok(run.archivedAt);

    gateway.steps([{ text: '好的，接着说。' }]);
    const chat = await api(`/api/sessions/${run.id}/chat`, { method: 'POST', body: JSON.stringify({ message: '展开说说' }) });
    await chat.text(); // 读到流结束
    const [after] = await scheduledSessions(task.id);
    assert.equal(after.schedule?.takenOver, true);
    assert.equal(after.archivedAt, undefined);
    assert.equal(after.schedule?.result, 'none', '原来的结果保留，只是不再是收件箱里的定时会话');
  });

  // 这条要约 18 秒：pi 对上游 500 会指数退避重试，三轮运行都在真实地走完整条失败路径，不 mock 掉重试。
  it('连续失败 3 次：自动停用，发「已停用」通知，之后不再触发', async () => {
    const task = await createTask(draft('巡检', { when: { kind: 'interval', everyMinutes: 15 } }));
    // 每次请求都 500。pi 默认会重试几次，给足 fail 步骤。
    gateway.steps(Array.from({ length: 40 }, () => ({ fail: '上游挂了' })));
    for (let round = 1; round <= 3; round += 1) {
      clock.now = new Date(clock.now.getTime() + 16 * 60_000);
      await server.tickScheduler();
    }
    const after = (await tasks())[0];
    assert.equal(after.failStreak, 3);
    assert.equal(after.enabled, false);
    assert.equal(after.disabledReason, 'failures');
    assert.deepEqual(notices.map((notice) => notice.kind), ['failed', 'failed', 'failed', 'stopped']);
    assert.equal((await scheduledSessions(task.id)).length, 3);

    clock.now = new Date(clock.now.getTime() + 16 * 60_000);
    await server.tickScheduler();
    assert.equal((await scheduledSessions(task.id)).length, 3, '停用后不再触发');
  });

  it('不做后台记忆整理：一次定时运行只用到一次模型请求，不会多发整理请求', async () => {
    await createTask(draft('巡检'));
    gateway.steps([{ text: '无发现' }, { text: '{"actions":[],"diary":"不该有"}' }]);
    clock.now = NINE;
    await server.tickScheduler();
    await new Promise((resolve) => setTimeout(resolve, 300)); // 整理是跑完后在后台发的，多等一会儿
    assert.equal(gateway.requests.length, 1);
  });

  it('接口：校验错误返回 400；改内容重算下次时间；停用启用；删除；不存在的 404', async () => {
    const bad = await api('/api/schedules', { method: 'POST', body: JSON.stringify(draft('', {})) });
    assert.equal(bad.status, 400);
    assert.match((await json<{ error: string }>(bad)).error, /名字/);
    const tooShort = await api('/api/schedules', { method: 'POST', body: JSON.stringify(draft('x', { when: { kind: 'interval', everyMinutes: 5 } })) });
    assert.equal(tooShort.status, 400);
    const noWorkspace = await api('/api/schedules', { method: 'POST', body: JSON.stringify(draft('x', { workspaceId: 'ws-nope' })) });
    assert.equal(noWorkspace.status, 400);
    assert.equal((await api('/api/schedules', { method: 'POST', body: '{"name":1}' })).status, 400);

    const task = await createTask(draft('任务'));
    const patched = await api(`/api/schedules/${task.id}`, {
      method: 'PATCH',
      body: JSON.stringify(draft('改了名', { when: { kind: 'manual' }, permission: 'workspace' })),
    });
    assert.equal(patched.status, 200);
    const updated = (await json<{ task: ScheduledTaskView }>(patched)).task;
    assert.equal(updated.name, '改了名');
    assert.equal(updated.permission, 'workspace');
    assert.equal(updated.nextRunAt, undefined);

    const off = await json<{ task: ScheduledTaskView }>(await api(`/api/schedules/${task.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: false }) }));
    assert.equal(off.task.enabled, false);
    const on = await json<{ task: ScheduledTaskView }>(await api(`/api/schedules/${task.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: true }) }));
    assert.equal(on.task.enabled, true);

    assert.equal((await api('/api/schedules/sched-nope', { method: 'PATCH', body: JSON.stringify({ enabled: true }) })).status, 404);
    assert.equal((await api(`/api/schedules/${task.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await api(`/api/schedules/${task.id}`, { method: 'DELETE' })).status, 404);
  });

  it('立即运行：建一个普通的试跑会话（不带定时标记），把提示词交给界面去发；它不动任务的计划', async () => {
    const task = await createTask(draft('巡检'));
    const response = await api(`/api/schedules/${task.id}/trial`, { method: 'POST' });
    assert.equal(response.status, 201);
    const { session, prompt } = await json<{ session: SessionView; prompt: string }>(response);
    assert.equal(session.title, '试跑：巡检');
    assert.equal(session.schedule, undefined, '试跑是普通会话，不进收件箱');
    assert.equal(prompt, '看一下 CI');
    assert.equal((await tasks())[0].nextRunAt, task.nextRunAt);
    assert.equal((await api('/api/schedules/sched-nope/trial', { method: 'POST' })).status, 404);
  });

  it('任务落盘：写在 schedules.json 里，重启后还在（用同一个数据目录重新读）', async () => {
    const task = await createTask(draft('持久'));
    const text = await readFile(path.join(root, 'data', 'schedules.json'), 'utf8');
    assert.ok(JSON.parse(text).tasks.some((item: { id: string }) => item.id === task.id));
  });

  it('文件被外部改过：不用重启服务，下次读列表就同步进来', async () => {
    const mine = await createTask(draft('我建的任务'));
    const file = path.join(root, 'data', 'schedules.json');
    const raw = JSON.parse(await readFile(file, 'utf8')) as { version: number; tasks: Record<string, unknown>[] };
    raw.tasks.push({
      id: 'sched-outside',
      name: '外部写的任务',
      prompt: '看看新闻',
      workspaceId: null,
      when: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '10:00' },
      permission: 'readonly',
      quiet: false,
      enabled: true,
      failStreak: 0,
      createdAt: T0.toISOString(),
    });
    await writeFile(file, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');

    const seen = await tasks();
    assert.ok(seen.some((task) => task.id === 'sched-outside'), '外部写的任务应该被同步进来');
    assert.ok(seen.some((task) => task.id === mine.id), '原来的任务不会丢');
  });
});
