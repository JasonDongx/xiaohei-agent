// 文件预览的「对比」：从 git 对象库里读 HEAD 版本。读的是对象本身，不跑 textconv、filter 这类会执行外部命令的配置。
import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { HttpError } from './http-utils.ts';

const GIT_TIMEOUT_MS = 5000;
// 和 git-status.ts 一样：不碰索引锁，关掉 fsmonitor（它会在 git 命令里执行配置好的程序）。
const GIT_BASE = ['--no-optional-locks', '-c', 'core.fsmonitor='];

export type HeadEntry = { kind: 'blob'; oid: string; size: number } | { kind: 'missing' } | { kind: 'other'; type: string };

/**
 * 仓库里的相对路径，用 / 分隔。和 resolveInside 的规则一致，另外拒绝换行：
 * cat-file --batch-check 按行读对象名，路径里的换行会被拆成两个请求。
 */
export function requireRepoPath(relative: string): string {
  if (!relative || relative.includes('\0') || /[\r\n]/.test(relative)) throw new HttpError(400, '路径不对');
  if (relative.startsWith('/') || /^[a-zA-Z]:/.test(relative) || relative.split('/').includes('..')) {
    throw new HttpError(400, '路径不对');
  }
  return relative;
}

/** HEAD 里这个路径是什么：一次 cat-file --batch-check 同时拿到对象 id、类型和大小。还没有提交时算 missing。 */
export async function headEntry(root: string, relative: string): Promise<HeadEntry> {
  const { code, stdout } = await runGit(root, ['cat-file', '--batch-check'], `HEAD:${requireRepoPath(relative)}\n`);
  if (code !== 0) throw new HttpError(400, '这个目录不是 git 仓库');
  return parseBatchCheck(stdout.toString('utf8'));
}

/** 解析 --batch-check 的一行：「<oid> <type> <size>」，或者「<name> missing」/「<name> ambiguous」。 */
export function parseBatchCheck(line: string): HeadEntry {
  const text = line.replace(/\n$/, '');
  if (/ (missing|ambiguous)$/.test(text)) return { kind: 'missing' };
  const match = /^([0-9a-f]{40,64}) (\S+) (\d+)$/.exec(text);
  if (!match) throw new HttpError(500, `git 输出看不懂：${text.slice(0, 80)}`);
  const [, oid = '', type = '', size = '0'] = match;
  return type === 'blob' ? { kind: 'blob', oid, size: Number(size) } : { kind: 'other', type };
}

/** 对象内容的流。调用方负责在响应结束或客户端断开时销毁它（pipeline 会做）。 */
export function blobStream(root: string, oid: string): Readable {
  const child = spawn('git', [...GIT_BASE, '-C', root, 'cat-file', 'blob', oid], {
    stdio: ['ignore', 'pipe', 'ignore'],
    signal: AbortSignal.timeout(GIT_TIMEOUT_MS * 6),
  });
  child.on('error', () => undefined);
  // 下游断开时把 git 也停掉，不留进程。
  child.stdout.once('close', () => {
    if (child.exitCode === null) child.kill();
  });
  return child.stdout;
}

function runGit(root: string, args: string[], input: string): Promise<{ code: number | null; stdout: Buffer }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...GIT_BASE, '-C', root, ...args], {
      stdio: ['pipe', 'pipe', 'ignore'],
      signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(chunks) }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}
