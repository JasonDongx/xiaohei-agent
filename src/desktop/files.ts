// 文件预览的 Host 侧：在仓库根目录里列目录、定位文件。仓库里的路径都先过 resolveInside，出不了仓库。
// 仓库外的文件（对话里点开的绝对路径）只读单个普通文件，不列目录。
import { spawn } from 'node:child_process';
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { DIR_ENTRY_LIMIT } from './file-kinds.ts';
import { HttpError } from './http-utils.ts';
import type { DirectoryView, FileEntryView, LocatedPathView } from './protocol.ts';

const GIT_TIMEOUT_MS = 5000;
/** 不是 git 仓库（或者 git 跑不起来）时，只收掉这几个肯定不想看的。 */
const FALLBACK_IGNORED = new Set(['node_modules', '.DS_Store']);

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

/**
 * 把相对路径定位到仓库里的真实路径。拒绝绝对路径、.. 和 NUL；
 * 再用 realpath 展开软链后确认还在仓库里：仓库里指向外面的软链不能借来读别处的文件。
 */
export async function resolveInside(root: string, relative: string): Promise<string> {
  if (relative.includes('\0') || path.isAbsolute(relative) || relative.split('/').includes('..')) {
    throw new HttpError(400, '路径不对');
  }
  const rootReal = await realpath(root).catch(() => {
    throw new HttpError(404, '仓库目录不存在了');
  });
  let real: string;
  try {
    real = await realpath(path.resolve(rootReal, relative));
  } catch {
    throw new HttpError(404, '文件不存在');
  }
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
    throw new HttpError(403, '这个路径在仓库外面，不能预览');
  }
  return real;
}

/** 列一个目录：目录在前、文件在后，各自按名字（数字按大小）排。.git 和 .gitignore 忽略的不列。 */
export async function listDirectory(root: string, relative: string): Promise<DirectoryView> {
  const dir = await resolveInside(root, relative);
  if (!(await stat(dir)).isDirectory()) throw new HttpError(400, '不是目录');

  const dirents = (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.name !== '.git');
  const ignored = await ignoredNames(root, relative, dirents.map((entry) => entry.name));

  const entries: FileEntryView[] = [];
  await Promise.all(
    dirents.map(async (entry) => {
      if (ignored.has(entry.name)) return;
      let kind: FileEntryView['kind'] | null = null;
      if (entry.isDirectory()) kind = 'dir';
      else if (entry.isFile()) kind = 'file';
      else if (entry.isSymbolicLink()) {
        // 软链按它指向的东西显示；指向不存在的东西就不列。真正打开时还会再过一遍 resolveInside。
        const target = await stat(path.join(dir, entry.name)).catch(() => null);
        if (target?.isDirectory()) kind = 'dir';
        else if (target?.isFile()) kind = 'file';
      }
      if (kind) entries.push({ name: entry.name, kind });
    }),
  );

  entries.sort((a, b) => (a.kind === b.kind ? collator.compare(a.name, b.name) : a.kind === 'dir' ? -1 : 1));
  return {
    path: relative,
    entries: entries.slice(0, DIR_ENTRY_LIMIT),
    truncated: entries.length > DIR_ENTRY_LIMIT,
    total: entries.length,
  };
}

export type RawFile = { abs: string; size: number; mtimeMs: number };

export async function statFile(root: string, relative: string): Promise<RawFile> {
  if (!relative) throw new HttpError(400, '没有指定文件');
  return statRegular(await resolveInside(root, relative));
}

/**
 * 仓库外的文件：要绝对路径，软链展开后必须是普通文件。
 * 设备、管道这类读不完的东西在这里就拦掉，不会把请求挂住。
 */
export async function statLocalFile(absolute: string): Promise<RawFile> {
  if (!absolute || absolute.includes('\0') || !path.isAbsolute(absolute)) throw new HttpError(400, '路径不对');
  let real: string;
  try {
    real = await realpath(absolute);
  } catch {
    throw new HttpError(404, '文件不存在');
  }
  return statRegular(real);
}

async function statRegular(abs: string): Promise<RawFile> {
  const info = await stat(abs);
  if (!info.isFile()) throw new HttpError(400, '不是文件');
  return { abs, size: info.size, mtimeMs: info.mtimeMs };
}

/** 一次最多问这么多个路径，每个最长这么多字符。 */
export const LOCATE_LIMIT = 100;
export const LOCATE_PATH_CHARS = 4096;

/**
 * 回复里提到的路径 → 本机上真实存在的文件或目录。~ 展开成主目录；相对路径按仓库根目录算，没有仓库时不认。
 * 落在仓库里的带上相对路径，预览页据此决定在文件树里定位还是当仓库外的文件打开。
 * 只是 stat，不读内容。不存在、不是普通文件或目录的给 null。
 */
export async function locatePaths(inputs: string[], root: string | undefined, home: string): Promise<(LocatedPathView | null)[]> {
  const rootReal = root ? await realpath(root).catch(() => undefined) : undefined;
  return Promise.all(inputs.map((input) => locateOne(input, rootReal, home)));
}

async function locateOne(input: string, rootReal: string | undefined, home: string): Promise<LocatedPathView | null> {
  if (!input || input.length > LOCATE_PATH_CHARS || input.includes('\0')) return null;
  let target: string;
  if (input === '~' || input.startsWith('~/')) target = path.join(home, input.slice(1));
  else if (path.isAbsolute(input)) target = input;
  else if (rootReal) target = path.resolve(rootReal, input);
  else return null;

  const real = await realpath(target).catch(() => undefined);
  const info = real ? await stat(real).catch(() => undefined) : undefined;
  const kind = info?.isFile() ? 'file' : info?.isDirectory() ? 'dir' : null;
  if (!real || !kind) return null;
  const inside = rootReal !== undefined && (real === rootReal || real.startsWith(rootReal + path.sep));
  if (!inside) return { kind, path: real };
  return { kind, path: real, relative: path.relative(rootReal, real).split(path.sep).join('/') };
}

/** 弱 ETag：大小加修改时间，文件没变就不用再传。 */
export function etagOf(file: RawFile): string {
  return `W/"${file.size.toString(16)}-${Math.floor(file.mtimeMs).toString(16)}"`;
}

export type ByteRange = { start: number; end: number };

/**
 * 解析 Range 请求头，只支持单段：bytes=a-b、bytes=a-、bytes=-n。
 * 不认识或者多段就当没有 Range（整个文件返回）；起点超出文件大小返回 'unsatisfiable'。
 */
export function parseRange(header: string | undefined, size: number): ByteRange | 'unsatisfiable' | null {
  if (!header || size === 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  let start: number;
  let end: number;
  if (match[1] === '') {
    // 后 n 个字节
    const count = Number(match[2]);
    if (count === 0) return 'unsatisfiable';
    start = Math.max(0, size - count);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (start >= size) return 'unsatisfiable';
  if (end < start) return null;
  return { start, end };
}

async function ignoredNames(root: string, relative: string, names: string[]): Promise<Set<string>> {
  if (names.length === 0) return new Set();
  const prefix = relative ? `${relative}/` : '';
  try {
    const ignoredPaths = await gitCheckIgnore(root, names.map((name) => prefix + name));
    return new Set(ignoredPaths.map((ignoredPath) => ignoredPath.slice(prefix.length)));
  } catch {
    return new Set(names.filter((name) => FALLBACK_IGNORED.has(name)));
  }
}

/**
 * git check-ignore：一次问完整个目录。已跟踪的文件不会被报成忽略，和 git status 的认定一致。
 * 退出码 0 有被忽略的、1 一个都没有；其余（128 不是仓库等）按失败处理。
 */
function gitCheckIgnore(root: string, paths: string[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['--no-optional-locks', '-c', 'core.fsmonitor=', '-C', root, 'check-ignore', '-z', '--stdin'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && code !== 1) {
        reject(new Error(`git check-ignore 退出码 ${code}`));
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8').split('\0').filter(Boolean));
    });
    // 目录很大时输入也大；管道提前关掉（git 已退出）会触发 EPIPE，由 close 事件统一处理。
    child.stdin.on('error', () => undefined);
    child.stdin.end(paths.join('\0') + '\0');
  });
}
