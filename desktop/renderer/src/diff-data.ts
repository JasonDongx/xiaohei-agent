import { DIFF_LIMIT } from '../../../src/desktop/file-kinds.ts';
import { decodeText, looksBinary } from '../../../src/desktop/file-text.ts';
import type { GitFileStatus } from '../../../src/desktop/protocol.ts';
import { loadRawBytes } from './files-api.ts';

/** 对比的一边：文本，或者说明为什么没法逐行对比。 */
export type DiffSide =
  | { kind: 'text'; text: string; etag: string }
  | { kind: 'absent' }
  | { kind: 'binary' }
  | { kind: 'too-big'; size: number };

export type DiffPair = { head: DiffSide; work: DiffSide };

const query = (workspaceId: string, file: string) =>
  `workspaceId=${encodeURIComponent(workspaceId)}&path=${encodeURIComponent(file)}`;

/**
 * 读一个文件 HEAD 里和工作区里的两份。新文件没有 HEAD，删掉的文件没有工作区那份，按状态跳过不去取。
 * previous 是上一次读到的结果：带着 ETag 问一次，没变就原样用，不重新解码。
 */
export async function loadDiffPair(
  workspaceId: string,
  path: string,
  status: GitFileStatus,
  previous: DiffPair | null,
  signal: AbortSignal,
): Promise<DiffPair> {
  const [head, work] = await Promise.all([
    status === 'added' || status === 'untracked' ? absent() : loadHead(workspaceId, path, previous?.head, signal),
    status === 'deleted' ? absent() : loadWork(workspaceId, path, previous?.work, signal),
  ]);
  return { head, work };
}

async function absent(): Promise<DiffSide> {
  return { kind: 'absent' };
}

async function loadHead(workspaceId: string, path: string, previous: DiffSide | undefined, signal: AbortSignal): Promise<DiffSide> {
  const headers: Record<string, string> = {};
  if (previous?.kind === 'text') headers['if-none-match'] = previous.etag;
  const response = await fetch(`/api/files/head?${query(workspaceId, path)}`, { headers, cache: 'no-store', signal });
  if (response.status === 304 && previous) return previous;
  if (response.status === 404) return { kind: 'absent' };
  if (response.status === 413) return { kind: 'too-big', size: Number(response.headers.get('x-file-size') ?? 0) };
  if (!response.ok) throw new Error(await errorText(response));
  return toSide(new Uint8Array(await response.arrayBuffer()), response.headers.get('etag') ?? '');
}

async function loadWork(workspaceId: string, path: string, previous: DiffSide | undefined, signal: AbortSignal): Promise<DiffSide> {
  try {
    // 多要一个字节：拿到的比上限多，说明文件超过了上限。
    const result = await loadRawBytes(workspaceId, path, {
      limit: DIFF_LIMIT + 1,
      ...(previous?.kind === 'text' ? { etag: previous.etag } : {}),
      signal,
    });
    if (result.kind === 'unchanged') return previous ?? { kind: 'absent' };
    if (result.truncated || result.bytes.length > DIFF_LIMIT) return { kind: 'too-big', size: result.size };
    return toSide(result.bytes, result.etag);
  } catch (error) {
    // 状态还没刷新、文件已经被删了：按不存在处理，界面显示成整份删除。
    if (error instanceof Error && error.message === '文件不存在') return { kind: 'absent' };
    throw error;
  }
}

function toSide(bytes: Uint8Array, etag: string): DiffSide {
  if (looksBinary(bytes)) return { kind: 'binary' };
  return { kind: 'text', text: decodeText(bytes).text, etag };
}

/** 两边都能逐行对比时返回两份文本（没有的一边是空串）；否则返回不能对比的原因。 */
export function comparable(pair: DiffPair): { ok: true; head: string; work: string } | { ok: false; reason: string } {
  for (const side of [pair.head, pair.work]) {
    if (side.kind === 'binary') return { ok: false, reason: '二进制文件，不逐行对比。' };
    if (side.kind === 'too-big') return { ok: false, reason: '文件超过 1 MB，不逐行对比。' };
  }
  const text = (side: DiffSide) => (side.kind === 'text' ? side.text : '');
  return { ok: true, head: text(pair.head), work: text(pair.work) };
}

async function errorText(response: Response): Promise<string> {
  try {
    const value = (await response.json()) as { error?: unknown };
    if (typeof value.error === 'string') return value.error;
  } catch {
    // 非 JSON 错误继续使用状态文本。
  }
  return response.statusText || `请求失败（${response.status}）`;
}
