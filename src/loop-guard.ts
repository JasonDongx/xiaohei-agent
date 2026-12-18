// 一问之内的打转检测：同一个工具、同样的参数、拿回同样的结果，说明这几次调用没带来新信息。
// 只看参数不够：browser_snapshot 没有参数，每次点击后都要调一次；改完文件再 read 一遍也是同样的参数。
// 页面或文件变了结果就不同，不算打转。
// 例外：工具把输出写进 filePath 指定的文件、返回值只剩一句「Saved … to 路径」（chrome-devtools 的 take_snapshot 就是），
// 这时变化都在文件里，要把文件内容也算进去，不然页面一直在变也会被当成原地打转。
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** 只在最近这么多次工具调用里找重复。 */
export const REPEAT_WINDOW = 10;
/** 同一次调用（工具名 + 参数 + 结果）在窗口里出现这么多次就停。 */
export const REPEAT_LIMIT = 3;
/** 输出文件超过这个大小就不读内容了（截图之类），只看大小和修改时间。 */
const STAMP_READ_LIMIT = 4 * 1024 * 1024;

export class RepeatDetector {
  private readonly recent: string[] = [];

  /**
   * 记一次跑完的工具调用。返回 true 表示它在最近的窗口里已经出现 REPEAT_LIMIT 次了。
   * stamp 是调用写出的文件的指纹（见 outputFileStamp），没有就不传。
   */
  record(toolName: string, args: unknown, result: unknown, isError: boolean, stamp?: string): boolean {
    const key = callKey(toolName, args, result, isError, stamp);
    if (key === undefined) return false;
    this.recent.push(key);
    if (this.recent.length > REPEAT_WINDOW) this.recent.shift();
    return this.recent.filter((item) => item === key).length >= REPEAT_LIMIT;
  }
}

/** 结果只取 content，也就是模型实际看到的部分；details 里可能有每次都不同的临时路径。 */
function callKey(
  toolName: string,
  args: unknown,
  result: unknown,
  isError: boolean,
  stamp: string | undefined,
): string | undefined {
  const content = result && typeof result === 'object' && 'content' in result ? result.content : result;
  try {
    return createHash('sha1')
      .update(JSON.stringify([toolName, args ?? null, content ?? null, isError, stamp ?? null]))
      .digest('hex');
  } catch {
    // 序列化不了（循环引用、BigInt）就不计，交给轮数上限兜底，不能让检测本身把一问弄挂。
    return undefined;
  }
}

/**
 * 调用参数里带 filePath 时，给那个文件内容算个指纹；相对路径按 cwd 找。
 * 文件不存在、读不了就返回 undefined：拿不到指纹只是退回只看返回值，不能让检测本身出错。
 */
export function outputFileStamp(args: unknown, cwd: string): string | undefined {
  const target = args && typeof args === 'object' ? (args as { filePath?: unknown }).filePath : undefined;
  if (typeof target !== 'string' || target === '') return undefined;
  try {
    const file = path.resolve(cwd, target);
    const info = statSync(file);
    if (!info.isFile()) return undefined;
    if (info.size > STAMP_READ_LIMIT) return `${info.size}:${info.mtimeMs}`;
    return createHash('sha1').update(readFileSync(file)).digest('hex');
  } catch {
    return undefined;
  }
}
