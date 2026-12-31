// 端到端：真的启动 Host 服务，模型端是本机的假网关，验证指挥官的接口和任务执行。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { fakeGateway } from '../test-fixtures/fake-gateway.ts';
import { frames } from '../test-fixtures/sse-frames.ts';
import { chatSessionFile } from './chat-sessions.ts';
import type { CommanderTaskView, CommanderView, SessionView, WorkspaceView } from './protocol.ts';
import { startDesktopServer, type RunningDesktopServer } from './server.ts';

const execFileAsync = promisify(execFile);

describe('指挥官接口和任务执行（真 Host 服务 + 假网关）', () => {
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
    root = await mkdtemp(path.join(tmpdir(), 'xh-commander-e2e-'));
    // 假 Claude Code CLI：按环境变量在 worktree（当前目录）和主仓库里写文件 / 提交，用来稳定地造合回场景。
    const bin = path.join(root, 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(
      path.join(bin, 'claude'),
      [
        '#!/bin/sh',
        'if [ -n "$FAKE_CLAUDE_WORKTREE_FILE" ]; then printf "%s\\n" "$FAKE_CLAUDE_WORKTREE_CONTENT" > "$FAKE_CLAUDE_WORKTREE_FILE"; fi',
        'if [ -n "$FAKE_CLAUDE_MAIN_REPO" ] && [ -n "$FAKE_CLAUDE_MAIN_FILE" ]; then',
        '  printf "%s\\n" "$FAKE_CLAUDE_MAIN_CONTENT" > "$FAKE_CLAUDE_MAIN_REPO/$FAKE_CLAUDE_MAIN_FILE"',
        '  git -C "$FAKE_CLAUDE_MAIN_REPO" add "$FAKE_CLAUDE_MAIN_FILE"',
        '  git -C "$FAKE_CLAUDE_MAIN_REPO" -c user.name=tester -c user.email=tester@example.com commit -qm "main side"',
        'fi',
        'echo \'{"type":"system","subtype":"init","session_id":"s-fake-claude"}\'',
        'echo \'{"type":"result","result":"改好了","is_error":false}\'',
      ].join('\n'),
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
    process.env.XIAOHEI_BASE_URL = await gateway.listen();
    process.env.XIAOHEI_API_KEY = 'magpie_test_key';
    process.env.XIAOHEI_MODEL = 'api/claude-fake';
    process.env.PI_CODING_AGENT_DIR = path.join(root, 'data', 'pi-agent');
    server = await startDesktopServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: path.join(root, 'data'),
      webRoot: path.join(root, 'web'),
    });
    origin = `http://127.0.0.1:${server.port}`;
  });

  after(async () => {
    await server.close();
    await gateway.close();
    for (const key of ['XIAOHEI_BASE_URL', 'XIAOHEI_API_KEY', 'XIAOHEI_MODEL', 'PI_CODING_AGENT_DIR', 'PATH']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  /** 等到任务走到某个状态。 */
  async function waitTask(id: string, status: CommanderTaskView['status'], timeoutMs = 8000): Promise<CommanderTaskView> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const view = await json<CommanderView>(await api('/api/commander'));
      const task = view.tasks.find((item) => item.id === id);
      if (task?.status === status) return task;
      if (Date.now() > deadline) throw new Error(`任务没走到 ${status}：${JSON.stringify(task)}`);
      await sleep(30);
    }
  }

  it('GET /api/commander 给出指挥官会话 id、三个 worker 和任务列表', async () => {
    const view = await json<CommanderView>(await api('/api/commander'));
    assert.equal(view.sessionId, 'commander');
    assert.deepEqual(view.agents.map((agent) => agent.id), ['xiaohei', 'claude', 'codex']);
    assert.equal(view.agents.find((agent) => agent.id === 'xiaohei')?.available, true);
    assert.deepEqual(view.tasks, []);
    // 指挥官会话已经建好，带 commander 标记
    const { sessions } = await json<{ sessions: SessionView[] }>(await api('/api/sessions'));
    const commander = sessions.find((item) => item.id === 'commander');
    assert.equal(commander?.commander, true);
    assert.equal(commander?.title, '指挥官');
  });

  it('派给小黑的单：建会话、跑完把结果和进度写进任务', async () => {
    gateway.steps([{ text: '搞定了，登录页不转了。' }, { text: '{"diary":"","candidates":[]}' }]);
    const { task } = await json<{ task: CommanderTaskView }>(
      await api('/api/commander/tasks', {
        method: 'POST',
        body: JSON.stringify({ goal: '修一下登录页转圈', agent: 'xiaohei', permission: 'auto' }),
      }),
    );
    // POST 回来时执行器可能已经起跑了（状态从 queued 变成 running）。
    assert.ok(task.status === 'queued' || task.status === 'running');
    assert.equal(task.agent, 'xiaohei');
    assert.equal(task.title, '修一下登录页转圈');
    const done = await waitTask(task.id, 'done');
    assert.equal(done.result, '搞定了，登录页不转了。');
    assert.ok(done.sessionId);
    assert.ok(done.startedAt && done.endedAt);
    assert.ok(done.events.length >= 2);
    // 小黑任务对应的会话绑的是任务标题
    const { sessions } = await json<{ sessions: SessionView[] }>(await api('/api/sessions'));
    const session = sessions.find((item) => item.id === done.sessionId);
    assert.equal(session?.title, '修一下登录页转圈');
    // 等这一问的后台记忆整理跑完（它也要用一次模型），免得抢下一个用例的脚本。
    await sleep(250);
  });

  it('只读任务读仓库外的文件不再停下来等确认，直接跑完', async () => {
    gateway.steps([
      { tool: 'read', input: { path: '/etc/hosts' } },
      { text: '看完了' },
      { text: '{"diary":"","candidates":[]}' },
    ]);
    const { task } = await json<{ task: CommanderTaskView }>(
      await api('/api/commander/tasks', {
        method: 'POST',
        body: JSON.stringify({ goal: '看一下 hosts 文件', agent: 'xiaohei', permission: 'readonly' }),
      }),
    );
    const done = await waitTask(task.id, 'done');
    assert.equal(done.result, '看完了');
    assert.equal(done.approval, undefined);
    await sleep(250);
  });

  it('停止运行中的任务', async () => {
    gateway.steps([{ text: '不会走到这里' }]);
    const { task } = await json<{ task: CommanderTaskView }>(
      await api('/api/commander/tasks', {
        method: 'POST',
        body: JSON.stringify({ goal: '慢一点的任务', agent: 'xiaohei' }),
      }),
    );
    const { task: stopped } = await json<{ task: CommanderTaskView }>(
      await api(`/api/commander/tasks/${task.id}/stop`, { method: 'POST' }),
    );
    assert.equal(stopped.status, 'stopped');
  });

  it('删除已结束的任务', async () => {
    gateway.steps([{ text: '好了' }, { text: '{"diary":"","candidates":[]}' }]);
    const { task } = await json<{ task: CommanderTaskView }>(
      await api('/api/commander/tasks', {
        method: 'POST',
        body: JSON.stringify({ goal: '删掉这个任务', agent: 'xiaohei' }),
      }),
    );
    await waitTask(task.id, 'done');
    const response = await api(`/api/commander/tasks/${task.id}`, { method: 'DELETE' });
    assert.equal(response.status, 200);
    const view = await json<CommanderView>(await api('/api/commander'));
    assert.equal(view.tasks.some((item) => item.id === task.id), false);
    await sleep(250);
  });

  it('任务事件流：连上先收到一份当前快照，任务变化再推新的', async () => {
    const controller = new AbortController();
    const response = await api('/api/commander/events', { signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const readView = async (): Promise<CommanderView> => {
      for (;;) {
        const index = buffer.indexOf('\n\n');
        if (index >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const data = frame.split('\n').find((line) => line.startsWith('data: '));
          if (data) return JSON.parse(data.slice(6)) as CommanderView;
          continue;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error('事件流提前结束了');
        buffer += decoder.decode(value, { stream: true });
      }
    };
    const first = await readView();
    assert.equal(first.sessionId, 'commander');
    gateway.steps([{ text: '流里的任务' }, { text: '{"diary":"","candidates":[]}' }]);
    const { task } = await json<{ task: CommanderTaskView }>(
      await api('/api/commander/tasks', {
        method: 'POST',
        body: JSON.stringify({ goal: '推一条到流里', agent: 'xiaohei' }),
      }),
    );
    let seen = false;
    for (let i = 0; i < 10 && !seen; i++) {
      const view = await readView();
      seen = view.tasks.some((item) => item.id === task.id);
    }
    assert.ok(seen, '事件流里应该看到新任务');
    controller.abort();
    await waitTask(task.id, 'done');
  });

  it('普通会话里 @ 派单：用 commander_dispatch，默认派到当前会话的仓库', async () => {
    const repo = await mkdtemp(path.join(root, 'repo-'));
    const { workspace } = await json<{ workspace: WorkspaceView }>(
      await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ path: repo }) }),
    );
    const { session } = await json<{ session: SessionView }>(
      await api('/api/sessions', { method: 'POST', body: JSON.stringify({ workspaceId: workspace.id }) }),
    );
    await api(`/api/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title: '普通会话' }) });
    gateway.steps([
      { tool: 'commander_dispatch', input: { goal: '看一下 README', agent: 'xiaohei' } },
      { text: '派给小黑了。' },
      { text: '任务做完了' },
      { text: '{"diary":"","candidates":[]}' },
      { text: '{"diary":"","candidates":[]}' },
    ]);
    const response = await api(`/api/sessions/${session.id}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message: '@小黑 看一下 README' }),
    });
    for await (const _ of frames(response)) {
      // 等这一轮跑完。
    }
    // 普通会话的系统提示里带了 @ 派单说明
    assert.match(JSON.stringify(gateway.requests[0].system), /派单给其他 Agent/);
    const view = await json<CommanderView>(await api('/api/commander'));
    const task = view.tasks.find((item) => item.goal === '看一下 README');
    assert.ok(task, '应该派出了任务');
    assert.equal(task.agent, 'xiaohei');
    assert.equal(task.workspaceId, workspace.id, '没写 workspace 时默认用当前会话的仓库');
    await waitTask(task.id, 'done');
    await sleep(250);
  });

  it('任务跑完把结果发回发起派单的会话', async () => {
    const { session } = await json<{ session: SessionView }>(
      await api('/api/sessions', { method: 'POST', body: JSON.stringify({ workspaceId: null }) }),
    );
    await api(`/api/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title: '回传测试' }) });
    gateway.steps([
      { tool: 'commander_dispatch', input: { goal: '算一下 1+1', agent: 'xiaohei' } },
      { text: '派给小黑了。' },
      { text: '好的' },
      { text: '好的' },
      { text: '好的' },
      { text: '好的' },
      { text: '好的' },
    ]);
    const response = await api(`/api/sessions/${session.id}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message: '@小黑 算一下 1+1' }),
    });
    for await (const _ of frames(response)) {
      // 等这一轮跑完。
    }
    const view = await json<CommanderView>(await api('/api/commander'));
    const task = view.tasks.find((item) => item.goal === '算一下 1+1');
    assert.ok(task, '应该派出了任务');
    assert.equal(task.originSessionId, session.id);
    await waitTask(task.id, 'done');
    // 等回传那一轮写进会话记录。
    const file = chatSessionFile(path.join(root, 'data'), session.id);
    let raw = '';
    for (let i = 0; i < 40; i++) {
      raw = await readFile(file, 'utf8').catch(() => '');
      if (raw.includes('[任务完成]')) break;
      await sleep(200);
    }
    assert.match(raw, /\[任务完成\] 你派给 小黑 的任务「算一下 1\+1」/);
    assert.match(raw, /算一下 1\+1/);
    await sleep(300);
  });

  it('同一轮派出的多个任务：合成一条并行结果发回会话，不会每做完一个就发一条', async () => {
    const { session } = await json<{ session: SessionView }>(
      await api('/api/sessions', { method: 'POST', body: JSON.stringify({ workspaceId: null }) }),
    );
    await api(`/api/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title: '并行回传' }) });
    gateway.steps([
      { tool: 'commander_dispatch', input: { goal: '并行 hello A', agent: 'xiaohei' } },
      { tool: 'commander_dispatch', input: { goal: '并行 hello B', agent: 'xiaohei' } },
      { text: '两个一起派出去了。' },
      ...Array.from({ length: 14 }, () => ({ text: '好的' })),
    ]);
    const response = await api(`/api/sessions/${session.id}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message: '同时跟两个 Agent 打个招呼' }),
    });
    for await (const _ of frames(response)) {
      // 等这一轮跑完。
    }
    const view = await json<CommanderView>(await api('/api/commander'));
    const tasks = view.tasks.filter((item) => item.goal.startsWith('并行 hello'));
    assert.equal(tasks.length, 2, '两个任务都派出去了');
    assert.equal(tasks[0]!.originSessionId, session.id);
    assert.ok(tasks[0]!.batchId, '同一轮派出的任务带同一个批次 id');
    assert.equal(tasks[0]!.batchId, tasks[1]!.batchId);
    await waitTask(tasks[0]!.id, 'done');
    await waitTask(tasks[1]!.id, 'done');
    const file = chatSessionFile(path.join(root, 'data'), session.id);
    let raw = '';
    for (let i = 0; i < 60; i++) {
      raw = await readFile(file, 'utf8').catch(() => '');
      if (raw.includes('[并行任务]')) break;
      await sleep(200);
    }
    assert.match(raw, /\[并行任务\] 你这一轮派出的 2 个任务都结束了/);
    assert.ok(raw.includes(tasks[0]!.id) && raw.includes(tasks[1]!.id), '一条通知里带着两个任务');
    assert.equal(raw.includes('[任务完成]'), false, '不会再一个任务一条 [任务完成]');
    assert.equal((raw.match(/\[并行任务\]/g) ?? []).length, 1, '整批只通知一次');
    await sleep(300);
  });

  it('指挥官会话里派给小黑没写仓库：默认落到 my-agent 仓库，不是自由对话', async () => {
    const repo = path.join(root, 'my-agent');
    await mkdir(repo, { recursive: true });
    const { workspace } = await json<{ workspace: WorkspaceView }>(
      await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ path: repo }) }),
    );
    gateway.steps([
      { tool: 'commander_dispatch', input: { goal: '改一下指挥官界面', agent: 'xiaohei' } },
      { text: '派给小黑了。' },
      { text: '改好了。' },
      { text: '{"diary":"","candidates":[]}' },
      { text: '{"diary":"","candidates":[]}' },
      { text: '{"diary":"","candidates":[]}' },
    ]);
    const response = await api('/api/sessions/commander/chat', {
      method: 'POST',
      body: JSON.stringify({ message: '把这个改一下 @小黑' }),
    });
    for await (const _ of frames(response)) {
      // 等这一轮跑完。
    }
    // 指挥官会话只拿派单四件套和只读的搜索 / 记忆，不再声明 bash / read 等普通工具。
    const commanderTools = gateway.requests[0]?.tools?.map((tool) => tool.name) ?? [];
    assert.ok(commanderTools.includes('commander_dispatch'), `指挥官应该有派单工具：${commanderTools.join('、')}`);
    for (const banned of ['bash', 'read', 'edit', 'write', 'grep', 'find', 'ls', 'browser_open']) {
      assert.ok(!commanderTools.includes(banned), `指挥官不该声明 ${banned}：${commanderTools.join('、')}`);
    }
    assert.ok(!commanderTools.some((name) => name.startsWith('mcp__')), '指挥官不该带 MCP 工具');
    assert.equal(JSON.stringify(gateway.requests[0]?.system ?? '').includes('bash：命令默认没有显式超时'), false);
    const view = await json<CommanderView>(await api('/api/commander'));
    const task = view.tasks.find((item) => item.goal === '改一下指挥官界面');
    assert.ok(task, '应该派出了任务');
    assert.equal(task.agent, 'xiaohei');
    assert.equal(task.workspaceId, workspace.id, '指挥官会话没写仓库时默认落到 my-agent');
    const done = await waitTask(task.id, 'done');
    const { sessions } = await json<{ sessions: SessionView[] }>(await api('/api/sessions'));
    const session = sessions.find((item) => item.id === done.sessionId);
    assert.equal(session?.workspaceId, workspace.id, '新会话要绑在 my-agent 仓库下');
    await sleep(250);
  });

  it('续聊已结束的任务：复用原会话跑一轮，新任务挂 parentTaskId', async () => {
    gateway.steps([{ text: '第一版写好了。' }, { text: '{"diary":"","candidates":[]}' }]);
    const { task } = await json<{ task: CommanderTaskView }>(
      await api('/api/commander/tasks', {
        method: 'POST',
        body: JSON.stringify({ goal: '先写第一版', agent: 'xiaohei' }),
      }),
    );
    const parent = await waitTask(task.id, 'done');
    assert.ok(parent.sessionId);
    await sleep(250);

    gateway.steps([{ text: '边界情况补好了。' }, { text: '{"diary":"","candidates":[]}' }]);
    const response = await api(`/api/commander/tasks/${parent.id}/followup`, {
      method: 'POST',
      body: JSON.stringify({ message: '再把边界情况补上' }),
    });
    assert.equal(response.status, 201);
    const { task: followupTask } = await json<{ task: CommanderTaskView }>(response);
    assert.equal(followupTask.parentTaskId, parent.id);
    assert.equal(followupTask.sessionId, parent.sessionId, '续聊任务复用原会话');
    assert.equal(followupTask.goal, '再把边界情况补上');
    assert.equal(followupTask.title, '先写第一版 · 续聊');
    const done = await waitTask(followupTask.id, 'done');
    assert.equal(done.result, '边界情况补好了。');
    assert.equal(done.sessionId, parent.sessionId);
    await sleep(250);
  });

  it('普通会话里用 commander_followup 续聊：工具可用，续聊任务复用原会话', async () => {
    gateway.steps([{ text: '先写第一版' }, { text: '{"diary":"","candidates":[]}' }]);
    const { task } = await json<{ task: CommanderTaskView }>(
      await api('/api/commander/tasks', {
        method: 'POST',
        body: JSON.stringify({ goal: '先写第一版', agent: 'xiaohei' }),
      }),
    );
    const parent = await waitTask(task.id, 'done');
    await sleep(250);

    const { session } = await json<{ session: SessionView }>(
      await api('/api/sessions', { method: 'POST', body: JSON.stringify({ workspaceId: null }) }),
    );
    await api(`/api/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title: '续聊调用' }) });
    gateway.steps([
      { tool: 'commander_followup', input: { taskId: parent.id, message: '接着把边界补上' } },
      ...Array.from({ length: 14 }, () => ({ text: '好的' })),
    ]);
    const response = await api(`/api/sessions/${session.id}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message: '让刚才那个任务继续，把边界补上' }),
    });
    for await (const _ of frames(response)) {
      // 等这一轮跑完。
    }
    assert.ok(
      gateway.requests.some((request) => request.tools?.some((tool) => tool.name === 'commander_followup')),
      '普通会话也要挂上 commander_followup 工具',
    );
    const view = await json<CommanderView>(await api('/api/commander'));
    const followup = view.tasks.find((item) => item.parentTaskId === parent.id);
    assert.ok(followup, '应该续聊出新任务');
    assert.equal(followup.goal, '接着把边界补上');
    assert.equal(followup.sessionId, parent.sessionId);
    assert.equal(followup.originSessionId, session.id);
    const done = await waitTask(followup.id, 'done');
    assert.equal(done.sessionId, parent.sessionId);
    await sleep(300);
  });

  it('worktree 任务自动合回：和主仓库未提交改动重叠时留待合回，清干净后手动合回接口把分支合回', async () => {
    const repo = await mkdtemp(path.join(root, 'merge-repo-'));
    await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.name', 'tester'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.email', 'tester@example.com'], { cwd: repo });
    await writeFile(path.join(repo, 'readme.txt'), 'base\n', 'utf8');
    await writeFile(path.join(repo, 'a.txt'), 'base\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repo });
    await execFileAsync('git', ['commit', '-qm', 'init'], { cwd: repo });
    const baseSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' })).stdout.trim();
    const { workspace } = await json<{ workspace: WorkspaceView }>(
      await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ path: repo }) }),
    );
    // 主仓库里 a.txt 有未提交改动；worktree 任务也改 a.txt：重叠 → 留待合回
    await writeFile(path.join(workspace.path, 'a.txt'), 'main wip\n', 'utf8');
    process.env.FAKE_CLAUDE_WORKTREE_FILE = 'a.txt';
    process.env.FAKE_CLAUDE_WORKTREE_CONTENT = 'worktree a';
    try {
      const { task } = await json<{ task: CommanderTaskView }>(
        await api('/api/commander/tasks', {
          method: 'POST',
          body: JSON.stringify({ goal: '开一个独立 worktree 改 a.txt', agent: 'claude', workspaceId: workspace.id, worktree: true }),
        }),
      );
      const done = await waitTask(task.id, 'done');
      assert.equal(done.worktree, true);
      assert.ok(done.worktreeBranch?.startsWith('commander/'));
      assert.equal(done.worktreeBaseSha, baseSha);
      assert.equal(done.merge?.status, 'pending');
      assert.deepEqual(done.merge?.conflicts, ['a.txt']);
      // 主仓库工作区没被自动改
      assert.equal(await readFile(path.join(workspace.path, 'a.txt'), 'utf8'), 'main wip\n');
      // 原来的手动合回接口保留：主仓库还脏时拒绝并说清楚原因
      const refused = await api(`/api/commander/tasks/${task.id}/merge`, { method: 'POST' });
      assert.equal(refused.status, 409);
      const refusedBody = (await refused.json()) as { error?: string };
      assert.match(refusedBody.error ?? '', /主仓库有未提交改动/);
      // 把主仓库的未提交改动收掉，手动合回成功
      await execFileAsync('git', ['checkout', '--', 'a.txt'], { cwd: workspace.path });
      const mergedResponse = await api(`/api/commander/tasks/${task.id}/merge`, { method: 'POST' });
      assert.equal(mergedResponse.status, 200);
      const { task: merged } = await json<{ task: CommanderTaskView }>(mergedResponse);
      assert.equal(merged.merge?.status, 'merged');
      assert.match(merged.merge?.summary ?? '', /^已合回 main/);
      assert.equal(await readFile(path.join(workspace.path, 'a.txt'), 'utf8'), 'worktree a\n');
      // 合回接口对不存在的任务是 404
      const missing = await api('/api/commander/tasks/task-missing/merge', { method: 'POST' });
      assert.equal(missing.status, 404);
    } finally {
      delete process.env.FAKE_CLAUDE_WORKTREE_FILE;
      delete process.env.FAKE_CLAUDE_WORKTREE_CONTENT;
    }
    await sleep(250);
  });

  it('need_user 里程碑（合回冲突）立刻发提醒到发起会话', async () => {
    const repo = await mkdtemp(path.join(root, 'notice-repo-'));
    await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.name', 'tester'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.email', 'tester@example.com'], { cwd: repo });
    await writeFile(path.join(repo, 'a.txt'), 'base\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repo });
    await execFileAsync('git', ['commit', '-qm', 'init'], { cwd: repo });
    const { workspace } = await json<{ workspace: WorkspaceView }>(
      await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ path: repo }) }),
    );
    const { session } = await json<{ session: SessionView }>(
      await api('/api/sessions', { method: 'POST', body: JSON.stringify({ workspaceId: workspace.id }) }),
    );
    await api(`/api/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title: '冲突提醒' }) });
    // 假 Claude CLI 会在 worktree 里改 a.txt，同时主仓库提交一份冲突改动 → 完成时自动合回冲突
    process.env.FAKE_CLAUDE_WORKTREE_FILE = 'a.txt';
    process.env.FAKE_CLAUDE_WORKTREE_CONTENT = 'worktree';
    process.env.FAKE_CLAUDE_MAIN_REPO = repo;
    process.env.FAKE_CLAUDE_MAIN_FILE = 'a.txt';
    process.env.FAKE_CLAUDE_MAIN_CONTENT = 'main';
    try {
      gateway.steps([
        { tool: 'commander_dispatch', input: { goal: '改 a.txt', agent: 'claude', worktree: true } },
        ...Array.from({ length: 30 }, () => ({ text: '好的' })),
      ]);
      const response = await api(`/api/sessions/${session.id}/chat`, {
        method: 'POST',
        body: JSON.stringify({ message: '开个 worktree 改 a.txt' }),
      });
      for await (const _ of frames(response)) {
        // 等这一轮跑完。
      }
      const view = await json<CommanderView>(await api('/api/commander'));
      const task = view.tasks.find((item) => item.goal === '改 a.txt');
      assert.ok(task, '应该派出了任务');
      assert.equal(task.originSessionId, session.id);
      const done = await waitTask(task.id, 'done');
      assert.equal(done.worktree, true);
      assert.ok(done.worktreeDir);
      // 有冲突永远不自动合：标冲突并列出冲突文件，主仓库保持干净
      assert.equal(done.merge?.status, 'conflict');
      assert.deepEqual(done.merge?.conflicts, ['a.txt']);
      assert.equal(await readFile(path.join(repo, 'a.txt'), 'utf8'), 'main\n');
      assert.equal((await execFileAsync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' })).stdout.trim(), '');
      // 合回冲突是 need_user 里程碑：不等别人，立刻往发起会话发一条提醒
      const file = chatSessionFile(path.join(root, 'data'), session.id);
      let raw = '';
      for (let i = 0; i < 60; i++) {
        raw = await readFile(file, 'utf8').catch(() => '');
        if (raw.includes('[任务需要你]')) break;
        await sleep(200);
      }
      assert.match(raw, /\[任务需要你\] 你派给 Claude Code 的任务「改 a\.txt」（task-[a-z0-9]+）卡住了，需要用户拍板：合回冲突：a\.txt/);
      await sleep(300);
    } finally {
      delete process.env.FAKE_CLAUDE_WORKTREE_FILE;
      delete process.env.FAKE_CLAUDE_WORKTREE_CONTENT;
      delete process.env.FAKE_CLAUDE_MAIN_REPO;
      delete process.env.FAKE_CLAUDE_MAIN_FILE;
      delete process.env.FAKE_CLAUDE_MAIN_CONTENT;
    }
  });

  it('今日用量：接口带 usage 字段，小黑任务跑完后今日 tokens 增加', async () => {
    const before = await json<CommanderView>(await api('/api/commander'));
    assert.match(before.usage.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual(Object.keys(before.usage.agents).sort(), ['claude', 'codex', 'xiaohei']);
    assert.equal(before.usage.total.tokens, before.usage.commander.tokens + Object.values(before.usage.agents).reduce((sum, item) => sum + item.tokens, 0));
    const beforeTokens = before.usage.agents.xiaohei.tokens;
    gateway.steps([{ text: '用量统计测试' }, { text: '{"diary":"","candidates":[]}' }]);
    const { task } = await json<{ task: CommanderTaskView }>(
      await api('/api/commander/tasks', {
        method: 'POST',
        body: JSON.stringify({ goal: '统计一下用量', agent: 'xiaohei' }),
      }),
    );
    await waitTask(task.id, 'done');
    let after = before;
    for (let i = 0; i < 40; i++) {
      after = await json<CommanderView>(await api('/api/commander'));
      if (after.usage.agents.xiaohei.tokens > beforeTokens) break;
      await sleep(100);
    }
    assert.ok(after.usage.agents.xiaohei.tokens > beforeTokens, '小黑今日 tokens 应该增加');
    assert.equal(
      after.usage.total.tokens,
      after.usage.commander.tokens + Object.values(after.usage.agents).reduce((sum, item) => sum + item.tokens, 0),
      '合计 = 指挥官 + 三个 Agent',
    );
    await sleep(250);
  });

  it('指挥官会话的创建和队伍接口：POST /api/sessions 带队伍、PATCH 改队伍，非法队伍 400', async () => {
    const created = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ commander: true, commanderSquad: ['xiaohei-1', 'xiaohei-2', 'claude-1'] }),
    });
    assert.equal(created.status, 201);
    const { session } = await json<{ session: SessionView }>(created);
    assert.equal(session.commander, true);
    assert.deepEqual(session.commanderSquad, ['xiaohei-1', 'xiaohei-2', 'claude-1']);
    assert.equal(session.workspaceId, null);

    // 不传队伍时按默认三人建
    const dflt = await json<{ session: SessionView }>(
      await api('/api/sessions', { method: 'POST', body: JSON.stringify({ commander: true }) }),
    );
    assert.deepEqual(dflt.session.commanderSquad, ['xiaohei-1', 'claude-1', 'codex-1']);

    // PATCH：规范化顺序，session 的 updatedAt 不被队伍改动顶掉
    const patched = await api(`/api/sessions/${session.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ commanderSquad: ['codex-2', 'xiaohei-1'] }),
    });
    assert.equal(patched.status, 200);
    const { session: updated } = await json<{ session: SessionView }>(patched);
    assert.deepEqual(updated.commanderSquad, ['xiaohei-1', 'codex-2']);
    assert.equal(updated.updatedAt, session.updatedAt);

    // 非法队伍（空 / 不认识的成员）400
    const empty = await api(`/api/sessions/${session.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ commanderSquad: [] }),
    });
    assert.equal(empty.status, 400);
    const bogus = await api(`/api/sessions/${session.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ commanderSquad: ['nobody-1'] }),
    });
    assert.equal(bogus.status, 400);
    const badCreate = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ commander: true, commanderSquad: ['xiaohei-9'] }),
    });
    assert.equal(badCreate.status, 400);

    // 普通会话不能改队伍
    const normal = await json<{ session: SessionView }>(
      await api('/api/sessions', { method: 'POST', body: JSON.stringify({ workspaceId: null }) }),
    );
    const notCommander = await api(`/api/sessions/${normal.session.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ commanderSquad: ['xiaohei-1'] }),
    });
    assert.equal(notCommander.status, 400);

    // 会话列表里带得出多条指挥官会话和各自的队伍
    const { sessions } = await json<{ sessions: SessionView[] }>(await api('/api/sessions'));
    const commanders = sessions.filter((item) => item.commander);
    assert.ok(commanders.length >= 3);
    assert.ok(commanders.some((item) => item.id === session.id && item.commanderSquad?.join(',') === 'xiaohei-1,codex-2'));
  });

  it('指挥官会话的派单模型接口：POST / PATCH 带 commanderModels，非法值 400，GET /api/commander/models 给三类候选', async () => {
    const created = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        commander: true,
        commanderSquad: ['xiaohei-1', 'codex-1'],
        commanderModels: { codex: 'MiniMax-M3[1M]' },
      }),
    });
    assert.equal(created.status, 201);
    const { session } = await json<{ session: SessionView }>(created);
    assert.deepEqual(session.commanderModels, { codex: 'MiniMax-M3[1M]' });

    // PATCH：存改过的角色，写成默认值的项不存；不动 updatedAt
    const patched = await api(`/api/sessions/${session.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ commanderModels: { xiaohei: 'magpie/trae-cn/minimax-m4', codex: 'auto(free)[1M]' } }),
    });
    assert.equal(patched.status, 200);
    const { session: updated } = await json<{ session: SessionView }>(patched);
    assert.deepEqual(updated.commanderModels, { xiaohei: 'magpie/trae-cn/minimax-m4' });
    assert.equal(updated.updatedAt, session.updatedAt);

    // 传空对象：清掉自定义，全走默认 auto
    const cleared = await json<{ session: SessionView }>(
      await api(`/api/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ commanderModels: {} }) }),
    );
    assert.equal(cleared.session.commanderModels, undefined);

    // 非法值 400
    const bad = await api(`/api/sessions/${session.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ commanderModels: { codex: 'auto free' } }),
    });
    assert.equal(bad.status, 400);
    const badCreate = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ commander: true, commanderModels: { codex: 42 } }),
    });
    assert.equal(badCreate.status, 400);

    // 普通会话不能改派单模型
    const normal = await json<{ session: SessionView }>(
      await api('/api/sessions', { method: 'POST', body: JSON.stringify({ workspaceId: null }) }),
    );
    const notCommander = await api(`/api/sessions/${normal.session.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ commanderModels: { codex: 'MiniMax-M3[1M]' } }),
    });
    assert.equal(notCommander.status, 400);

    // 三类候选：每类都有，第一项是该角色的默认 auto
    const options = await json<{ models: Record<string, string[]> }>(await api('/api/commander/models'));
    assert.deepEqual(Object.keys(options.models).sort(), ['claude', 'codex', 'xiaohei']);
    assert.equal(options.models.xiaohei?.[0], 'magpie/auto/deepseek-v4.1-flash');
    assert.equal(options.models.claude?.[0], 'claude-auto[1m]');
    assert.equal(options.models.codex?.[0], 'auto(free)[1M]');
  });

  it('指挥官会话按队伍派单：没写 member 时落到最空闲的成员，写了就用指定的', async () => {
    const created = await json<{ session: SessionView }>(
      await api('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ commander: true, commanderSquad: ['claude-1', 'claude-2'] }),
      }),
    );
    const session = created.session;
    // 先手动起个标题：不然自动起名会并发吃掉假网关的一步脚本。
    await api(`/api/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title: '双人小分队' }) });
    gateway.steps([
      { tool: 'commander_dispatch', input: { goal: '改一处', agent: 'claude' } },
      { tool: 'commander_dispatch', input: { goal: '改另一处', agent: 'claude', member: 'claude-2' } },
      { text: '派好了' },
    ]);
    const response = await api(`/api/sessions/${session.id}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message: '两个人分头改' }),
    });
    for await (const _ of frames(response)) {
      // 等这一轮跑完。
    }
    const view = await json<CommanderView>(await api('/api/commander'));
    const mine = view.tasks.filter((task) => task.originSessionId === session.id);
    const auto = mine.find((task) => task.goal === '改一处');
    const explicit = mine.find((task) => task.goal === '改另一处');
    assert.ok(auto && explicit, '两个任务都从这条指挥官会话派出');
    assert.equal(auto.memberId, 'claude-1', '没写 member：派给第一个空闲的 claude-1');
    assert.equal(explicit.memberId, 'claude-2', '写了 member：就用指定的 claude-2');
    await waitTask(auto.id, 'done');
    await waitTask(explicit.id, 'done');
    await sleep(250);
  });
});
