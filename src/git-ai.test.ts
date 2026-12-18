// git-ai 归因扩展的测试：用假的 git-ai 脚本收命令行参数和 payload，确认 agent-v1 的结构对得上。
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createGitAiExtension } from './git-ai.ts';

type Emit = (name: 'tool_call' | 'tool_result', event: Record<string, unknown>) => Promise<void>;

/** 假 pi：只收 on 注册的 handler，测试里手动触发事件。 */
function harness(cwd: string, model = 'my-model/auto'): { pi: unknown; emit: Emit } {
  const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<unknown>>>();
  const pi = {
    on(name: string, handler: (event: any, ctx: any) => Promise<unknown>) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
  };
  const ctx = {
    cwd,
    model: { id: model },
    sessionManager: {
      getSessionId: () => 'session-abc',
      getSessionFile: () => join(cwd, 'session.jsonl'),
    },
  };
  const emit: Emit = async (name, event) => {
    for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
  };
  return { pi, emit };
}

/** 假 git-ai：命令行参数写一行，收到的 stdin 一行一条追加进 payload 日志。 */
async function fakeBin(dir: string): Promise<{ bin: string; log: string; args: string }> {
  const bin = join(dir, 'git-ai');
  const log = join(dir, 'payloads.ndjson');
  const args = join(dir, 'args.log');
  await writeFile(bin, '#!/bin/sh\necho "$@" >> "$FAKE_GIT_AI_ARGS"\ncat >> "$FAKE_GIT_AI_LOG"\necho >> "$FAKE_GIT_AI_LOG"\n');
  await chmod(bin, 0o755);
  return { bin, log, args };
}

async function waitForRecords(log: string, count: number, timeoutMs = 3000): Promise<any[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const lines = (await readFile(log, 'utf8')).split('\n').filter((line) => line.trim().length > 0);
      if (lines.length >= count) return lines.map((line) => JSON.parse(line));
    } catch {
      // 还没写出来
    }
    if (Date.now() > deadline) throw new Error(`等不到 ${count} 条 payload，日志：${log}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function withRepo(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'xiaohei-git-ai-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const asRepo = (dir: string) => mkdir(join(dir, '.git'), { recursive: true });

/** 每个用例自己设环境变量，跑完还原。 */
async function withBin(dir: string, run: (paths: { bin: string; log: string; args: string }) => Promise<void>) {
  const paths = await fakeBin(dir);
  process.env.GIT_AI_BIN = paths.bin;
  process.env.FAKE_GIT_AI_LOG = paths.log;
  process.env.FAKE_GIT_AI_ARGS = paths.args;
  try {
    await run(paths);
  } finally {
    delete process.env.GIT_AI_BIN;
    delete process.env.FAKE_GIT_AI_LOG;
    delete process.env.FAKE_GIT_AI_ARGS;
  }
}

describe('createGitAiExtension', () => {
  it('edit：改之前发 human 固定已有改动，改完发 ai_agent 记成 xiaohei', async () => {
    await withRepo(async (dir) => {
      await asRepo(dir);
      await withBin(dir, async ({ log, args }) => {
        const target = join(dir, 'a.ts');
        await writeFile(target, 'old\n');
        const { pi, emit } = harness(dir);
        createGitAiExtension({ cwd: dir })(pi as any);

        await emit('tool_call', { toolCallId: 'c1', toolName: 'edit', input: { path: target, edits: [] } });
        await writeFile(target, 'old\nnew\n');
        await emit('tool_result', {
          toolCallId: 'c1',
          toolName: 'edit',
          input: { path: target },
          content: [],
          isError: false,
        });

        const [before, after] = await waitForRecords(log, 2);
        assert.equal(before.type, 'human');
        assert.equal(before.repo_working_dir, dir);
        assert.deepEqual(before.will_edit_filepaths, [target]);
        assert.equal(before.dirty_files[target], 'old\n', 'human 要带改动前的快照');

        assert.equal(after.type, 'ai_agent');
        assert.equal(after.agent_name, 'xiaohei');
        assert.equal(after.model, 'my-model/auto');
        assert.equal(after.conversation_id, 'session-abc');
        assert.equal(after.repo_working_dir, dir);
        assert.deepEqual(after.edited_filepaths, [target]);
        assert.equal(after.dirty_files[target], 'old\nnew\n', 'ai_agent 要带改动后的快照');

        const called = await readFile(args, 'utf8');
        assert.match(called, /checkpoint agent-v1 --hook-input stdin/);
      });
    });
  });

  it('write：相对路径按工作目录补全', async () => {
    await withRepo(async (dir) => {
      await asRepo(dir);
      await withBin(dir, async ({ log }) => {
        const { pi, emit } = harness(dir);
        createGitAiExtension({ cwd: dir })(pi as any);

        await emit('tool_call', { toolCallId: 'c2', toolName: 'write', input: { path: 'b.ts', content: 'x\n' } });
        await writeFile(join(dir, 'b.ts'), 'x\n');
        await emit('tool_result', {
          toolCallId: 'c2',
          toolName: 'write',
          input: { path: 'b.ts', content: 'x\n' },
          content: [],
          isError: false,
        });

        const [before, after] = await waitForRecords(log, 2);
        assert.deepEqual(before.will_edit_filepaths, [join(dir, 'b.ts')]);
        assert.equal(before.dirty_files[join(dir, 'b.ts')], '', '新文件改动前按空内容算');
        assert.deepEqual(after.edited_filepaths, [join(dir, 'b.ts')]);
        assert.equal(after.dirty_files[join(dir, 'b.ts')], 'x\n');
      });
    });
  });

  it('agentName 可以换，默认是 xiaohei', async () => {
    await withRepo(async (dir) => {
      await asRepo(dir);
      await withBin(dir, async ({ log }) => {
        const { pi, emit } = harness(dir);
        createGitAiExtension({ cwd: dir, agentName: 'xiaobang' })(pi as any);
        await emit('tool_call', { toolCallId: 'c3', toolName: 'edit', input: { path: join(dir, 'c.ts') } });
        await emit('tool_result', { toolCallId: 'c3', toolName: 'edit', input: {}, content: [], isError: false });
        const [, after] = await waitForRecords(log, 2);
        assert.equal(after.agent_name, 'xiaobang');
      });
    });
  });

  it('工具报错时只发 human，不发 ai_agent', async () => {
    await withRepo(async (dir) => {
      await asRepo(dir);
      await withBin(dir, async ({ log }) => {
        const { pi, emit } = harness(dir);
        createGitAiExtension({ cwd: dir })(pi as any);

        await emit('tool_call', { toolCallId: 'c4', toolName: 'edit', input: { path: join(dir, 'd.ts') } });
        await emit('tool_result', { toolCallId: 'c4', toolName: 'edit', input: {}, content: [], isError: true });

        const records = await waitForRecords(log, 1);
        assert.equal(records.length, 1);
        assert.equal(records[0].type, 'human');
      });
    });
  });

  it('bash 和其它工具不触发：agent-v1 没有命令快照，硬套会把整段工作区算成 AI', async () => {
    await withRepo(async (dir) => {
      await asRepo(dir);
      await withBin(dir, async ({ log }) => {
        const { pi, emit } = harness(dir);
        createGitAiExtension({ cwd: dir })(pi as any);

        await emit('tool_call', { toolCallId: 'c5', toolName: 'bash', input: { command: 'sed -i s/a/b/ x.ts' } });
        await emit('tool_result', { toolCallId: 'c5', toolName: 'bash', input: {}, content: [], isError: false });
        await emit('tool_call', { toolCallId: 'c6', toolName: 'read', input: { path: join(dir, 'a.ts') } });
        await emit('tool_result', { toolCallId: 'c6', toolName: 'read', input: {}, content: [], isError: false });

        await new Promise((resolve) => setTimeout(resolve, 300));
        await assert.rejects(readFile(log, 'utf8'), '不该有 payload');
      });
    });
  });

  it('不是 git 仓库时一条都不发', async () => {
    await withRepo(async (dir) => {
      await withBin(dir, async ({ log }) => {
        const { pi, emit } = harness(dir);
        createGitAiExtension({ cwd: dir })(pi as any);
        await emit('tool_call', { toolCallId: 'c7', toolName: 'edit', input: { path: join(dir, 'a.ts') } });
        await emit('tool_result', { toolCallId: 'c7', toolName: 'edit', input: {}, content: [], isError: false });
        await new Promise((resolve) => setTimeout(resolve, 300));
        await assert.rejects(readFile(log, 'utf8'), '非仓库不该有 payload');
      });
    });
  });

  it('git-ai 不存在时不报错，小黑照常跑', async () => {
    await withRepo(async (dir) => {
      await asRepo(dir);
      const { pi, emit } = harness(dir);
      createGitAiExtension({ cwd: dir, bin: join(dir, 'not-here') })(pi as any);
      await emit('tool_call', { toolCallId: 'c8', toolName: 'edit', input: { path: join(dir, 'a.ts') } });
      await emit('tool_result', { toolCallId: 'c8', toolName: 'edit', input: {}, content: [], isError: false });
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
  });

  it('自由对话没有工作区时整个扩展不注册事件', async () => {
    const handlers: string[] = [];
    const pi = { on: (name: string) => handlers.push(name) };
    createGitAiExtension({ cwd: null })(pi as any);
    assert.deepEqual(handlers, []);
  });
});
