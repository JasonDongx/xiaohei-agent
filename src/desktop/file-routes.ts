// /api/files/*：文件预览。list 列目录，raw 按字节吐文件（支持 Range 和 ETag），
// preview 把 HTML 当网页在沙箱里渲染，status 是这个仓库的未提交改动，head 吐 HEAD 里的版本（对比用）。
// raw 和 preview 不带 workspaceId 时读仓库外的文件（path 是绝对路径）；locate 查回复里提到的路径哪些真的存在。
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { pipeline } from 'node:stream';
import type { CatalogStore } from './catalog.ts';
import { DIFF_LIMIT, HTML_PREVIEW_CSP, TEXT_READ_LIMIT, classifyFile, rawMime } from './file-kinds.ts';
import { decodeText } from './file-text.ts';
import { LOCATE_LIMIT, etagOf, listDirectory, locatePaths, parseRange, statFile, statLocalFile, type RawFile } from './files.ts';
import { blobStream, headEntry } from './git-blob.ts';
import { readGitStatus } from './git-status.ts';
import { HttpError, readJson, sendJson } from './http-utils.ts';
import { basenameOf } from './preview-paths.ts';

type Catalog = Pick<CatalogStore, 'getWorkspace'>;

/** 处理 /api/files 开头的请求。home 是 ~ 展开成的目录，测试里换成临时目录。 */
export async function routeFiles(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  catalog: Catalog,
  home: string = homedir(),
): Promise<void> {
  if (url.pathname === '/api/files/locate') {
    if (req.method !== 'POST') throw new HttpError(405, '不支持这个请求方法');
    await sendLocate(req, res, catalog, home);
    return;
  }
  if (req.method !== 'GET') throw new HttpError(405, '不支持这个请求方法');
  const workspaceId = url.searchParams.get('workspaceId');
  const relative = url.searchParams.get('path') ?? '';
  // 不带仓库的只有 raw 和 preview：对话里点开的仓库外文件，path 是绝对路径。只读普通文件，不列仓库外的目录。
  if (!workspaceId && url.pathname === '/api/files/raw') {
    await sendRaw(req, res, await statLocalFile(relative), basenameOf(relative));
    return;
  }
  if (!workspaceId && url.pathname === '/api/files/preview') {
    await sendPreview(req, res, await statLocalFile(relative), basenameOf(relative));
    return;
  }
  const workspace = workspaceId ? await catalog.getWorkspace(workspaceId) : undefined;
  if (!workspace) throw new HttpError(404, '仓库不存在');

  if (url.pathname === '/api/files/list') {
    sendJson(res, 200, await listDirectory(workspace.path, relative));
    return;
  }
  if (url.pathname === '/api/files/raw') {
    await sendRaw(req, res, await statFile(workspace.path, relative), basenameOf(relative));
    return;
  }
  if (url.pathname === '/api/files/preview') {
    await sendPreview(req, res, await statFile(workspace.path, relative), basenameOf(relative));
    return;
  }
  if (url.pathname === '/api/files/status') {
    // 和右栏同一份数据，但不带上下文用量那些：预览页自己刷新时用，不用等模型列表。
    sendJson(res, 200, await readGitStatus(workspace.path));
    return;
  }
  if (url.pathname === '/api/files/head') {
    await sendHead(req, res, workspace.path, relative);
    return;
  }
  throw new HttpError(404, '找不到这个地址');
}

/**
 * 回复里的路径哪些真的存在：渲染端只把存在的画成链接。带 workspaceId 时相对路径按这个仓库算。
 * 结果和 paths 一一对应。
 */
async function sendLocate(req: IncomingMessage, res: ServerResponse, catalog: Catalog, home: string): Promise<void> {
  const body = await readJson(req, 512_000);
  const { paths, workspaceId } = body;
  if (!Array.isArray(paths) || paths.length > LOCATE_LIMIT || !paths.every((item) => typeof item === 'string')) {
    throw new HttpError(400, `paths 要是最多 ${LOCATE_LIMIT} 个字符串`);
  }
  let root: string | undefined;
  if (workspaceId !== undefined && workspaceId !== null) {
    if (typeof workspaceId !== 'string') throw new HttpError(400, 'workspaceId 不对');
    const workspace = await catalog.getWorkspace(workspaceId);
    if (!workspace) throw new HttpError(404, '仓库不存在');
    root = workspace.path;
  }
  sendJson(res, 200, { results: await locatePaths(paths, root, home) });
}

async function sendRaw(req: IncomingMessage, res: ServerResponse, file: RawFile, name: string): Promise<void> {
  const etag = etagOf(file);
  const isPdf = classifyFile(name) === 'pdf';

  // 这里不用 securityHeaders：它带的 CSP（object-src 'none'、frame-ancestors 'none'）会让 PDF 查看器放不进 iframe。
  // 预览的文件（仓库里的、仓库外的都一样）和应用同源，能被当页面执行的类型（HTML、XML）已经在 rawMime 里降成 octet-stream，
  // 剩下的 SVG 再加 CSP sandbox，直接打开也跑不了脚本。PDF 不能加：sandbox 会禁掉查看器。
  const headers: Record<string, string> = {
    'content-type': rawMime(name),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-cache',
    'accept-ranges': 'bytes',
    'x-file-size': String(file.size),
    etag,
  };
  if (!isPdf) headers['content-security-policy'] = 'sandbox';
  // PDF 查看器的标题取自这里；不给就显示 URL 的最后一段「raw」。
  else headers['content-disposition'] = inlineDisposition(name);

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { etag, 'cache-control': 'no-cache' });
    res.end();
    return;
  }

  // If-Range 对不上说明文件变了，这时 Range 作废，整个重发。
  const ifRange = req.headers['if-range'];
  const range = !ifRange || ifRange === etag ? parseRange(req.headers.range, file.size) : null;
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...headers, 'content-range': `bytes */${file.size}` });
    res.end();
    return;
  }

  if (range) {
    res.writeHead(206, {
      ...headers,
      'content-range': `bytes ${range.start}-${range.end}/${file.size}`,
      'content-length': String(range.end - range.start + 1),
    });
  } else {
    res.writeHead(200, { ...headers, 'content-length': String(file.size) });
  }
  // pipeline 会在客户端断开时销毁文件流，不泄露句柄。
  pipeline(createReadStream(file.abs, range ? { start: range.start, end: range.end } : {}), res, () => undefined);
}

/**
 * HEAD 里的版本。对象 id 就是强 ETag：HEAD 没变、文件没变，浏览器那边就只拿到 304。
 * 超过 DIFF_LIMIT 回 413，带上大小，界面只给摘要。
 */
async function sendHead(req: IncomingMessage, res: ServerResponse, root: string, relative: string): Promise<void> {
  const entry = await headEntry(root, relative);
  if (entry.kind === 'missing') throw new HttpError(404, 'HEAD 里没有这个文件');
  if (entry.kind === 'other') throw new HttpError(400, entry.type === 'commit' ? '这是子模块，不能对比' : '不是普通文件');

  const etag = `"${entry.oid}"`;
  const headers: Record<string, string> = {
    'content-type': 'application/octet-stream',
    'x-content-type-options': 'nosniff',
    'content-security-policy': 'sandbox',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-cache',
    'x-file-size': String(entry.size),
    etag,
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { etag, 'cache-control': 'no-cache' });
    res.end();
    return;
  }
  if (entry.size > DIFF_LIMIT) {
    res.writeHead(413, { ...headers, 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'HEAD 里的版本太大，不逐行对比' }));
    return;
  }
  res.writeHead(200, { ...headers, 'content-length': String(entry.size) });
  pipeline(blobStream(root, entry.oid), res, () => undefined);
}

/**
 * 把 HTML 当网页吐给 iframe。只有 HTML 文件能走这里（其余类型 400）：
 * 响应的 CSP 用 sandbox allow-scripts 把它关进不透明源，脚本能跑但读不到应用的同源东西。
 * 小文件按和源码视图同一套识别转成 UTF-8（GBK 的中文 HTML 不乱码）；超过 TEXT_READ_LIMIT 的原样流式给浏览器自己按 <meta charset> 解。
 */
async function sendPreview(req: IncomingMessage, res: ServerResponse, file: RawFile, name: string): Promise<void> {
  if (classifyFile(name) !== 'html') throw new HttpError(400, '只有 HTML 文件可以这样预览');
  const etag = etagOf(file);
  const headers: Record<string, string> = {
    'content-type': 'text/html; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-cache',
    'content-security-policy': HTML_PREVIEW_CSP,
    'x-file-size': String(file.size),
    etag,
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { etag, 'cache-control': 'no-cache' });
    res.end();
    return;
  }
  if (file.size > TEXT_READ_LIMIT) {
    headers['content-type'] = 'text/html';
    res.writeHead(200, { ...headers, 'content-length': String(file.size) });
    pipeline(createReadStream(file.abs), res, () => undefined);
    return;
  }
  const body = Buffer.from(decodeText(await readFile(file.abs)).text, 'utf8');
  res.writeHead(200, { ...headers, 'content-length': String(body.byteLength) });
  res.end(body);
}

/** inline 展示，文件名带 ASCII 兜底和 RFC 5987 的 UTF-8 写法（中文文件名）。 */
function inlineDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
