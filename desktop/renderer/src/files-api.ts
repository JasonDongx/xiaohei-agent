import { TEXT_READ_LIMIT } from '../../../src/desktop/file-kinds.ts';
import type { DirectoryView, GitStatusView, LocatedPathView } from '../../../src/desktop/protocol.ts';

/**
 * 预览读文件的范围：仓库 id，或者 LOCAL_SCOPE（仓库外的文件）。
 * 路径总是相对范围的根、用 / 分隔：仓库里相对仓库根目录，LOCAL_SCOPE 相对本机根目录 /（绝对路径去掉开头的 /）。
 * 这样 Markdown 里的相对链接、文件名、上级目录这些路径运算（preview-paths.ts）仓库里外是同一套。
 */
export const LOCAL_SCOPE = '';

const query = (scope: string, file: string) =>
  scope
    ? `workspaceId=${encodeURIComponent(scope)}&path=${encodeURIComponent(file)}`
    : `path=${encodeURIComponent(`/${file}`)}`;

export async function listFiles(workspaceId: string, dir: string): Promise<DirectoryView> {
  const response = await fetch(`/api/files/list?${query(workspaceId, dir)}`, { cache: 'no-store' });
  if (!response.ok) throw new Error(await errorText(response));
  return (await response.json()) as DirectoryView;
}

/** 这个仓库未提交的改动，和右栏是同一份数据。 */
export async function loadGitStatus(workspaceId: string): Promise<GitStatusView> {
  const response = await fetch(`/api/files/status?workspaceId=${encodeURIComponent(workspaceId)}`, { cache: 'no-store' });
  if (!response.ok) throw new Error(await errorText(response));
  return (await response.json()) as GitStatusView;
}

/** 给 <img>、<iframe> 用的地址。version 变了就换一个地址，浏览器才会重新取。 */
export function rawUrl(scope: string, file: string, version = ''): string {
  return `/api/files/raw?${query(scope, file)}${version ? `&v=${encodeURIComponent(version)}` : ''}`;
}

/** HTML 预览的地址：Host 把文件当网页吐给 iframe（带沙箱 CSP），version 变了下一次加载新内容。 */
export function previewUrl(scope: string, file: string, version = ''): string {
  return `/api/files/preview?${query(scope, file)}${version ? `&v=${encodeURIComponent(version)}` : ''}`;
}

/**
 * 「用电脑浏览器打开」：向 Host 签一个只读站点地址（http://127.0.0.1:端口/...），交给系统默认浏览器打开。
 * 系统浏览器非沙箱运行、没有会话 Cookie，所以能跑外链 JS、同源 fetch 本地 Markdown/脚本，完整看站点效果。
 */
export async function createSitePreviewUrl(scope: string, file: string): Promise<string> {
  const body = scope ? { workspaceId: scope, path: file } : { path: `/${file}` };
  const response = await fetch('/api/files/site', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(await errorText(response));
  return ((await response.json()) as { url: string }).url;
}

export type RawBytes =
  | { kind: 'bytes'; bytes: Uint8Array; size: number; truncated: boolean; etag: string }
  | { kind: 'unchanged' };

/**
 * 读文件开头最多 limit 字节。带上 etag 时文件没变就只回 304，不用再传一遍。
 * 走 Range：大文件只取开头；size 是整个文件的大小，truncated 说明没取全。
 */
export async function loadRawBytes(
  scope: string,
  file: string,
  options: { limit?: number; etag?: string; signal?: AbortSignal } = {},
): Promise<RawBytes> {
  const limit = options.limit ?? TEXT_READ_LIMIT;
  const headers: Record<string, string> = { range: `bytes=0-${limit - 1}` };
  if (options.etag) headers['if-none-match'] = options.etag;
  const response = await fetch(`/api/files/raw?${query(scope, file)}`, {
    headers,
    cache: 'no-store',
    signal: options.signal,
  });
  if (response.status === 304) return { kind: 'unchanged' };
  if (!response.ok) throw new Error(await errorText(response));
  const bytes = new Uint8Array(await response.arrayBuffer());
  const size = Number(response.headers.get('x-file-size') ?? bytes.length);
  return { kind: 'bytes', bytes, size, truncated: size > bytes.length, etag: response.headers.get('etag') ?? '' };
}

/** 问 Host 这些路径哪些真的存在。workspaceId 是会话所在的仓库，相对路径按它算；自由对话为 null。 */
export async function locatePaths(workspaceId: string | null, paths: string[]): Promise<(LocatedPathView | null)[]> {
  const response = await fetch('/api/files/locate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(workspaceId ? { workspaceId, paths } : { paths }),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(await errorText(response));
  return ((await response.json()) as { results: (LocatedPathView | null)[] }).results;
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
