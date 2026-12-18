// 右侧栏的分支和变更：在仓库里跑两条只读 git 命令，整理成界面要的样子。
// 不改仓库也不碰索引锁（--no-optional-locks），Agent 同时在跑 git 时不会互相卡住。
// 仓库配置里的 core.fsmonitor 会在 status 时执行命令，外部 diff 和 textconv 也会，这里都关掉。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { GitFileStatus, GitFileView, GitStatusView } from './protocol.ts';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 5000;
/** 改动特别多（比如没忽略的构建产物）时 status 的输出也有上限，超了按出错处理。 */
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
/** 最多给界面列这么多个文件，其余只算进总数。 */
export const GIT_FILE_LIMIT = 200;

export type ParsedStatus = {
  /** HEAD 的提交；还没有提交时为 null。 */
  oid: string | null;
  /** 当前分支；detached HEAD 时为 null。 */
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  entries: { path: string; status: GitFileStatus }[];
};

export type LineCounts = Map<string, { added: number | null; deleted: number | null }>;

export async function readGitStatus(root: string): Promise<GitStatusView> {
  try {
    // 未跟踪的新目录按 git 默认合成一条「dir/」，不用 --untracked-files=all：
    // 没加进 .gitignore 的构建产物目录展开会有成千上万条，也和用户平时看到的 git status 不一样。
    const status = parseStatus(await git(root, ['status', '--porcelain=v2', '--branch', '--no-renames', '-z']));
    // 还没有提交时没有 HEAD 可比，只列状态不算行数。
    const counts = status.oid
      ? parseNumstat(await git(root, ['diff', 'HEAD', '--numstat', '--no-renames', '--no-ext-diff', '--no-textconv', '-z']))
      : new Map();
    return buildGitView(status, counts);
  } catch (error) {
    return { ok: false, error: gitError(error) };
  }
}

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=', '-C', root, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    encoding: 'utf8',
  });
  return stdout;
}

/** 解析 `git status --porcelain=v2 --branch -z`。每条记录以 NUL 结尾，路径原样输出、不加引号。 */
export function parseStatus(output: string): ParsedStatus {
  const parsed: ParsedStatus = { oid: null, branch: null, upstream: null, ahead: 0, behind: 0, entries: [] };
  const records = output.split('\0');
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (!record) continue;
    if (record.startsWith('# ')) {
      readHeader(parsed, record.slice(2));
      continue;
    }
    const fields = record.split(' ');
    switch (fields[0]) {
      case '1':
        parsed.entries.push({ path: fields.slice(8).join(' '), status: changeStatus(fields[1]) });
        break;
      case '2':
        // 重命名和复制：-z 下原路径单独占下一条记录。已经传了 --no-renames，正常不会出现。
        parsed.entries.push({ path: fields.slice(9).join(' '), status: changeStatus(fields[1]) });
        index += 1;
        break;
      case 'u':
        parsed.entries.push({ path: fields.slice(10).join(' '), status: 'conflicted' });
        break;
      case '?':
        parsed.entries.push({ path: record.slice(2), status: 'untracked' });
        break;
      default:
        // 「!」是忽略的文件，没传 --ignored 不会出现；其他未知行跳过。
        break;
    }
  }
  return parsed;
}

function readHeader(parsed: ParsedStatus, header: string): void {
  const space = header.indexOf(' ');
  const key = header.slice(0, space);
  const value = header.slice(space + 1);
  if (key === 'branch.oid') parsed.oid = value === '(initial)' ? null : value;
  else if (key === 'branch.head') parsed.branch = value === '(detached)' ? null : value;
  else if (key === 'branch.upstream') parsed.upstream = value;
  else if (key === 'branch.ab') {
    const match = /^\+(\d+) -(\d+)$/.exec(value);
    if (match) {
      parsed.ahead = Number(match[1]);
      parsed.behind = Number(match[2]);
    }
  }
}

/** XY 是暂存区和工作区各自的状态。界面只显示相对 HEAD 的一种，和 diff HEAD 的行数对得上。 */
function changeStatus(xy: string): GitFileStatus {
  const [x, y] = xy;
  if (x === 'D' || y === 'D') return 'deleted';
  if (x === 'A' || x === 'C') return 'added';
  if (x === 'R') return 'renamed';
  return 'modified';
}

/** 解析 `git diff --numstat -z`：「增\t删\t路径」，二进制文件的增删是「-」。 */
export function parseNumstat(output: string): LineCounts {
  const counts: LineCounts = new Map();
  const records = output.split('\0');
  for (let index = 0; index < records.length; index++) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(records[index]);
    if (!match) continue;
    let file = match[3];
    // 重命名时路径为空，后面跟着原路径和新路径两条记录。
    if (!file) {
      file = records[index + 2] ?? '';
      index += 2;
    }
    if (!file) continue;
    counts.set(file, { added: lineCount(match[1]), deleted: lineCount(match[2]) });
  }
  return counts;
}

function lineCount(value: string): number | null {
  return value === '-' ? null : Number(value);
}

export function buildGitView(status: ParsedStatus, counts: LineCounts): GitStatusView {
  const files: GitFileView[] = status.entries.map((entry) => ({
    path: entry.path,
    status: entry.status,
    added: counts.get(entry.path)?.added ?? null,
    deleted: counts.get(entry.path)?.deleted ?? null,
  }));
  // 改得多的排前面，未跟踪的放最后；同样多按路径排，刷新时顺序不乱跳。
  files.sort(
    (a, b) =>
      Number(a.status === 'untracked') - Number(b.status === 'untracked') ||
      churn(b) - churn(a) ||
      a.path.localeCompare(b.path),
  );
  let added = 0;
  let deleted = 0;
  for (const count of counts.values()) {
    added += count.added ?? 0;
    deleted += count.deleted ?? 0;
  }
  return {
    ok: true,
    branch: status.branch,
    head: status.oid ? status.oid.slice(0, 7) : null,
    upstream: status.upstream,
    ahead: status.ahead,
    behind: status.behind,
    files: files.slice(0, GIT_FILE_LIMIT),
    totalFiles: files.length,
    added,
    deleted,
  };
}

function churn(file: GitFileView): number {
  return (file.added ?? 0) + (file.deleted ?? 0);
}

function gitError(error: unknown): string {
  const failure = error as { code?: unknown; killed?: unknown; stderr?: unknown; message?: unknown };
  if (failure.code === 'ENOENT') return '没找到 git 命令';
  if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return '改动太多，列不出来';
  if (failure.killed) return '读取 git 状态超时';
  const stderr = typeof failure.stderr === 'string' ? failure.stderr : '';
  if (/not a git repository/i.test(stderr)) return '这个目录不是 git 仓库';
  if (/cannot change to/i.test(stderr)) return '仓库目录不存在';
  const line = stderr.trim().split('\n')[0];
  return line ? line.replace(/^(fatal|error):\s*/, '') : '读取 git 状态失败';
}
