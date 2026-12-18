// 把小黑改过的代码记到 git-ai 的 AI 归因里。
// git-ai 是代码归因工具：各家 AI 工具通过 hook / extension 把「这次调用动了哪些文件」告诉它，
// 提交时它按文件前后内容算出哪些行是 AI 写的，写成 git note 并上报到 codelineage。
// 走它的通用预设 agent-v1：payload 里能带 agent_name，所以归因结果记成 Xiaohei，而不是 pi / claude 这些内置名字。
// 没装 git-ai（找不到可执行文件）或工作区不是 git 仓库时，整个扩展空转，不影响小黑。
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

/**
 * agent-v1 预设的两种 payload。
 * human 在改文件之前发，把工作区里已有的、人写的未提交改动先固定成人类的；
 * ai_agent 在改完之后发，这一段 diff 才算 AI 写的。
 */
type AgentV1Payload =
  | {
      type: 'human';
      repo_working_dir: string;
      will_edit_filepaths: string[];
      /** 改动前的文件内容。必须带上：daemon 是异步处理的，等它读到文件时可能已经被改掉了。 */
      dirty_files: Record<string, string>;
    }
  | {
      type: 'ai_agent';
      repo_working_dir: string;
      agent_name: string;
      model: string;
      conversation_id: string;
      edited_filepaths: string[];
      /** 改动后的文件内容。 */
      dirty_files: Record<string, string>;
    };

/** 会改文件的工具 → 它的路径字段。小黑一次调用只改一个文件。 */
const MUTATING_TOOLS: Record<string, string> = {
  edit: 'path',
  write: 'path',
};

/** 排队的 checkpoint 上限。git-ai 要是卡住，宁可丢几条也不让队列一直涨。 */
const MAX_PENDING = 64;

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 找 git-ai 可执行文件：环境变量 GIT_AI_BIN 优先，其次装它时的默认位置，最后查 PATH。
 * 都没有就返回 undefined，扩展整体不生效。
 */
async function resolveBin(): Promise<string | undefined> {
  const explicit = process.env.GIT_AI_BIN;
  const candidates = [
    ...(explicit ? [explicit] : []),
    join(homedir(), '.git-ai', 'bin', 'git-ai'),
    ...(process.env.PATH ?? '')
      .split(delimiter)
      .filter((dir) => dir.length > 0)
      .map((dir) => join(dir, 'git-ai')),
  ];
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}

/** 向上找到 .git 为止。git-ai 只对仓库里的改动有意义，非仓库直接不发。 */
async function isGitRepo(cwd: string): Promise<boolean> {
  let dir = resolve(cwd);
  for (;;) {
    if (await exists(join(dir, '.git'))) return true;
    const parent = resolve(dir, '..');
    if (parent === dir) return false;
    dir = parent;
  }
}

function absolutePath(cwd: string, pathValue: string): string {
  return isAbsolute(pathValue) ? pathValue : resolve(cwd, pathValue);
}

async function readFiles(paths: string[]): Promise<Record<string, string>> {
  const contents: Record<string, string> = {};
  await Promise.all(
    paths.map(async (path) => {
      try {
        contents[path] = await readFile(path, 'utf8');
      } catch {
        // 文件还不存在（write 新建）或读不了，按空内容算。
        contents[path] = '';
      }
    }),
  );
  return contents;
}

function runCheckpoint(bin: string, payload: AgentV1Payload): Promise<void> {
  return new Promise((resolvePromise) => {
    const child = spawn(bin, ['checkpoint', 'agent-v1', '--hook-input', 'stdin'], {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    // 子进程不存在、提前退出都当没发生：统计失败不能影响改代码。
    child.on('error', () => resolvePromise());
    child.on('close', () => resolvePromise());
    child.stdin.on('error', () => undefined);
    child.stdin.end(JSON.stringify(payload));
  });
}

export type GitAiOptions = {
  /** 工作目录；自由对话没有工作区时传 null，扩展不生效。 */
  cwd?: string | null;
  /** 直接指定 git-ai 路径，不传就自动找。 */
  bin?: string;
  /** 记在归因里的 agent 名，默认 xiaohei（git-ai 显示成 Xiaohei）。 */
  agentName?: string;
};

/**
 * git-ai 归因扩展。
 * 顺序注意：小黑的 guard 扩展要排在它前面，被用户拒掉的调用不会走到这里，也就不会记一条没发生的编辑。
 */
export function createGitAiExtension(options: GitAiOptions = {}): ExtensionFactory {
  return (pi) => {
    const cwd = options.cwd;
    if (!cwd) return;
    const agentName = options.agentName ?? 'xiaohei';

    // 每次工具调用都构造 payload（同步、便宜），真正的进程调用排进队列异步跑。
    let tail: Promise<void> = Promise.resolve();
    let pending = 0;
    let env: Promise<{ bin: string } | undefined> | undefined;

    const resolveEnv = () => {
      env ??= (async () => {
        const bin = options.bin ?? (await resolveBin());
        if (!bin) return undefined;
        if (!(await isGitRepo(cwd))) return undefined;
        return { bin };
      })();
      return env;
    };

    const enqueue = (payload: AgentV1Payload) => {
      if (pending >= MAX_PENDING) return;
      pending += 1;
      tail = tail
        .then(async () => {
          const resolved = await resolveEnv();
          if (resolved) await runCheckpoint(resolved.bin, payload);
        })
        .catch(() => undefined)
        .finally(() => {
          pending -= 1;
        });
    };

    // toolCallId → 这次调用改的文件，before 和 after 用同一份，保证前后对应。
    const editingFiles = new Map<string, string[]>();

    pi.on('tool_call', async (event, ctx) => {
      const pathField = MUTATING_TOOLS[event.toolName];
      if (!pathField) return;
      const rawPath = (event.input as Record<string, unknown>)[pathField];
      if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return;
      const workdir = ctx.cwd ?? cwd;
      const filepath = absolutePath(workdir, rawPath);
      editingFiles.set(event.toolCallId, [filepath]);
      // 动手前先把已有的未提交改动固定成人类的，免得待会儿被算进 AI。
      // 快照在这里读：排进队列再读就晚了，工具已经把文件改掉了。
      enqueue({
        type: 'human',
        repo_working_dir: workdir,
        will_edit_filepaths: [filepath],
        dirty_files: await readFiles([filepath]),
      });
    });

    pi.on('tool_result', async (event, ctx) => {
      const filepaths = editingFiles.get(event.toolCallId);
      editingFiles.delete(event.toolCallId);
      if (!filepaths || event.isError) return;
      const model = ctx.model?.id;
      const conversationId = ctx.sessionManager.getSessionId();
      // ai_agent 要求 model 和 conversation_id 非空，缺了这次就不记。
      if (!model || !conversationId) return;
      enqueue({
        type: 'ai_agent',
        repo_working_dir: ctx.cwd ?? cwd,
        agent_name: agentName,
        model,
        conversation_id: conversationId,
        edited_filepaths: filepaths,
        dirty_files: await readFiles(filepaths),
      });
    });
  };
}
