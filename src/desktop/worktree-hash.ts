// 工作区指纹：把未提交改动（含未跟踪文件）按路径排序后逐个算内容哈希，再整体算 sha256。
// 打包时写进 build-info.json，检查更新时重算比对：一致说明改动已经在当前构建里，不用再提示更新。
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

/** 跑 git 命令，返回原始 stdout（不 trim，路径里的空白要保留）。 */
export type GitRaw = (args: string[]) => Promise<string>;

/** 按 NUL 切分 `git -z` 输出的路径列表。 */
export function parseNulPaths(output: string): string[] {
  return output.split('\0').filter((item) => item.length > 0);
}

/**
 * 算工作区指纹。repo 是仓库根，git 负责跑命令。
 * 已跟踪改动走 `git diff HEAD --name-only -z`（含已暂存和未暂存，删除的文件也在）；
 * 未跟踪文件走 `git ls-files --others --exclude-standard -z`（跳过 .gitignore 忽略的）。
 * 同一份改动不管有没有 git add，指纹都一样。
 */
export async function computeWorktreeHash(repo: string, git: GitRaw): Promise<string> {
  const [changedText, untrackedText] = await Promise.all([
    git(['diff', 'HEAD', '--name-only', '-z']),
    git(['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const paths = [...new Set([...parseNulPaths(changedText), ...parseNulPaths(untrackedText)])].sort();
  const entries: string[] = [];
  for (const relative of paths) {
    const full = path.join(repo, relative);
    try {
      const content = await readFile(full);
      entries.push(`${relative}\0${createHash('sha256').update(content).digest('hex')}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      entries.push(`${relative}\0${code === 'ENOENT' ? 'deleted' : `unreadable:${code ?? 'error'}`}`);
    }
  }
  return createHash('sha256').update(entries.join('\n')).digest('hex');
}
