// /api/files/*：文件预览。list 列目录，raw 按字节吐文件（支持 Range 和 ETag），
// preview 把 HTML 当网页在沙箱里渲染，status 是这个仓库的未提交改动，head 吐 HEAD 里的版本（对比用）。
// raw 和 preview 不带 workspaceId 时读仓库外的文件（path 是绝对路径）；locate 查回复里提到的路径哪些真的存在。
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream';
import type { CatalogStore } from './catalog.ts';
import { DIFF_LIMIT, TEXT_READ_LIMIT, classifyFile, htmlPreviewCsp, previewAssetMime, rawMime, siteFileMime } from './file-kinds.ts';
import { decodeText } from './file-text.ts';
import { LOCATE_LIMIT, etagOf, listDirectory, locatePaths, parseRange, statFile, statLocalFile, type RawFile } from './files.ts';
import { blobStream, headEntry } from './git-blob.ts';
import { readGitStatus } from './git-status.ts';
import { HttpError, readJson, sendJson } from './http-utils.ts';
import { basenameOf } from './preview-paths.ts';
import { rewritePreviewHtml } from './preview-html.ts';

export const PREVIEW_ASSET_PREFIX = '/api/files/asset/';
export const PREVIEW_SITE_PREFIX = '/api/files/site/';

// 预览静态资源专用的令牌：Host 进程启动时随机生成，重启即换。
// 跟会话 Cookie 分开：沙箱 iframe 里的 <img> 请求不带 SameSite=Strict Cookie，用这个令牌认子资源请求。
// 它只在 /api/files/asset/ 这条前缀上有效、只能读白名单静态类型，拿到它也调不了其它接口。
const PREVIEW_TOKEN = randomBytes(18).toString('hex');

type Catalog = Pick<CatalogStore, 'getWorkspace'>;

// 「用电脑浏览器打开」的只读站点令牌 → 允许访问的根目录。
// 跟沙箱预览的 PREVIEW_TOKEN 分开：这里给系统浏览器用（非沙箱页面），令牌只授权它绑定的那一个根目录，
// Host 重启全部失效，最多记住最近 32 个根目录（超出挤掉最久没用的）。
const SITE_TOKEN_LIMIT = 32;
const siteTokenRoots = new Map<string, string>();
const siteRootTokens = new Map<string, string>();

/** 处理 /api/files 开头的请求。home 是 ~ 展开成的目录，测试里换成临时目录。 */
export async function routeFiles(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  catalog: Catalog,
  home: string = homedir(),
): Promise<void> {
  // 注意：签发接口是 POST /api/files/site（不带尾斜杠），在 server.ts 里不匹配 PREVIEW_SITE_PREFIX，仍走会话 Cookie 鉴权。
  if (url.pathname === '/api/files/site') {
    if (req.method !== 'POST') throw new HttpError(405, '不支持这个请求方法');
    await createPreviewSite(req, res, catalog);
    return;
  }
  if (url.pathname.startsWith(PREVIEW_SITE_PREFIX)) {
    if (req.method !== 'GET') throw new HttpError(405, '不支持这个请求方法');
    await sendPreviewSite(req, res, url);
    return;
  }
  if (url.pathname.startsWith(PREVIEW_ASSET_PREFIX)) {
    if (req.method !== 'GET') throw new HttpError(405, '不支持这个请求方法');
    await sendPreviewAsset(req, res, url, catalog);
    return;
  }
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
    const file = await statLocalFile(relative);
    await sendPreview(req, res, file, basenameOf(relative), { file: file.abs.replace(/^\/+/, '') });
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
    const file = await statFile(workspace.path, relative);
    const rootReal = await realpath(workspace.path);
    // 用 realpath 后的位置算相对根的路径（解析 ../ 和软链后），HTML 里相对资源以它所在目录为准。
    const scopeFile = path.relative(rootReal, file.abs).split(path.sep).join('/');
    await sendPreview(req, res, file, basenameOf(relative), { workspaceId: workspaceId ?? undefined, file: scopeFile });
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

async function sendRaw(
  req: IncomingMessage,
  res: ServerResponse,
  file: RawFile,
  name: string,
  mime: string = rawMime(name),
  withSandboxCsp = true,
): Promise<void> {
  const etag = etagOf(file);
  const isPdf = mime === 'application/pdf';

  // 这里不用 securityHeaders：它带的 CSP（object-src 'none'、frame-ancestors 'none'）会让 PDF 查看器放不进 iframe。
  // 预览的文件（仓库里的、仓库外的都一样）和应用同源，能被当页面执行的类型（HTML、XML）已经在 rawMime 里降成 octet-stream，
  // 剩下的 SVG 和预览资源都加 CSP sandbox，直接打开也跑不了脚本。PDF 不能加：sandbox 会禁掉查看器。
  // withSandboxCsp=false 只给 /api/files/site/ 的静态子资源用（防 nosniff 已经保证不会以文档身份执行，系统浏览器非沙箱加载 JS/CSS 也不带 sandbox）。
  const headers: Record<string, string> = {
    'content-type': mime,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-cache',
    'accept-ranges': 'bytes',
    'x-file-size': String(file.size),
    etag,
  };
  if (!isPdf && withSandboxCsp) headers['content-security-policy'] = 'sandbox';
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
 * 小文件按和源码视图同一套识别转成 UTF-8（GBK 的中文 HTML 不乱码），并把里面的相对图片/CSS/字体/媒体
 * 改写成带预览令牌的 /api/files/asset/ 地址；超过 TEXT_READ_LIMIT 的原样流式给浏览器自己按 <meta charset> 解。
 */
async function sendPreview(
  req: IncomingMessage,
  res: ServerResponse,
  file: RawFile,
  name: string,
  scope: { workspaceId?: string; file: string },
): Promise<void> {
  if (classifyFile(name) !== 'html') throw new HttpError(400, '只有 HTML 文件可以这样预览');
  // ETag 混进预览令牌片段：Host 重启后令牌变了，不能让浏览器拿旧缓存（里面嵌着旧令牌）304 糊弄过去。
  const etag = etagOf(file).replace(/"$/, `-${PREVIEW_TOKEN.slice(0, 12)}"`);
  const headers: Record<string, string> = {
    'content-type': 'text/html; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-cache',
    'content-security-policy': htmlPreviewCsp(previewOrigin(req)),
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
  const html = decodeText(await readFile(file.abs)).text;
  const assetBase = `${PREVIEW_ASSET_PREFIX}${PREVIEW_TOKEN}/${scope.workspaceId ? `w/${encodeURIComponent(scope.workspaceId)}` : 'l'}/`;
  const rewritten = rewritePreviewHtml(html, scope.file, (target) => {
    if (!target) return null;
    return assetBase + target.split('/').map(encodeURIComponent).join('/');
  });
  const body = Buffer.from(rewritten, 'utf8');
  res.writeHead(200, { ...headers, 'content-length': String(body.byteLength) });
  res.end(body);
}

/**
 * POST /api/files/site（带会话 Cookie）：为「用电脑浏览器打开」签发一个只读站点 URL。
 * 根目录规则：仓库内文件绑仓库根（支持 ../ 引用仓库内其它目录的资源），仓库外文件绑它所在目录。
 * 返回给系统浏览器的地址形如 http://127.0.0.1:<port>/api/files/site/<令牌>/<相对路径>，免 Cookie、凭令牌访问。
 */
async function createPreviewSite(req: IncomingMessage, res: ServerResponse, catalog: Catalog): Promise<void> {
  const body = await readJson(req, 64_000);
  const rawPath = body.path;
  if (typeof rawPath !== 'string' || !rawPath) throw new HttpError(400, '缺少文件路径');
  if (classifyFile(basenameOf(rawPath)) !== 'html') throw new HttpError(400, '只能用 HTML 文件打开站点预览');

  const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId ? body.workspaceId : undefined;
  let rootAbs: string;
  let entryRelative: string;
  if (workspaceId) {
    const workspace = await catalog.getWorkspace(workspaceId);
    if (!workspace) throw new HttpError(404, '仓库不存在');
    const file = await statFile(workspace.path, rawPath);
    rootAbs = await realpath(workspace.path);
    entryRelative = path.relative(rootAbs, file.abs).split(path.sep).join('/');
  } else {
    const file = await statLocalFile(rawPath);
    rootAbs = await realpath(path.dirname(file.abs));
    entryRelative = path.basename(file.abs);
  }

  let token = siteRootTokens.get(rootAbs);
  if (!token) {
    token = randomBytes(24).toString('hex');
    siteTokenRoots.set(token, rootAbs);
    siteRootTokens.set(rootAbs, token);
    while (siteRootTokens.size > SITE_TOKEN_LIMIT) {
      const oldest = siteRootTokens.entries().next().value;
      if (!oldest) break;
      const [oldestRoot, oldestToken] = oldest;
      siteRootTokens.delete(oldestRoot);
      if (siteTokenRoots.get(oldestToken) === oldestRoot) siteTokenRoots.delete(oldestToken);
    }
  }
  const encodedEntry = entryRelative.split('/').map(encodeURIComponent).join('/');
  sendJson(res, 200, { url: `${previewOrigin(req)}${PREVIEW_SITE_PREFIX}${token}/${encodedEntry}` });
}

/**
 * GET /api/files/site/<令牌>/<相对路径>：给系统默认浏览器用的只读静态站点路由（不带会话 Cookie，凭路径里的令牌）。
 * 安全边界：令牌只绑定签发时的那一个根目录，statFile → resolveInside 拦 ..、绝对路径、空字符和跳出根目录的软链；
 * 只吐 siteFileMime 白名单里的类型，HTML 带 frame-ancestors 'self' 且不加 sandbox，JS/CSS 等配 nosniff。
 */
async function sendPreviewSite(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const rest = url.pathname.slice(PREVIEW_SITE_PREFIX.length);
  const slash = rest.indexOf('/');
  const token = slash < 0 ? rest : rest.slice(0, slash);
  const encodedPath = slash < 0 ? '' : rest.slice(slash + 1);
  const rootAbs = siteTokenRoots.get(token);
  if (!rootAbs) throw new HttpError(401, '站点预览链接已失效，请回到小黑重新点「用电脑浏览器打开」');

  const relative = decodeUrlPath(encodedPath);
  if (!relative || relative.includes('\\')) throw new HttpError(400, '路径不对');
  const name = basenameOf(relative);

  // HTML：跟小黑内预览一样转成 UTF-8（GBK 中文页面不乱码），但不加沙箱 CSP（只在系统浏览器顶层打开）。
  if (classifyFile(name) === 'html') {
    const file = await statFile(rootAbs, relative);
    const etag = etagOf(file);
    const headers: Record<string, string> = {
      'content-type': 'text/html; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-cache',
      'content-security-policy': "frame-ancestors 'self'",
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
    const html = Buffer.from(decodeText(await readFile(file.abs)).text, 'utf8');
    res.writeHead(200, { ...headers, 'content-length': String(html.byteLength) });
    res.end(html);
    return;
  }

  const mime = siteFileMime(name);
  if (!mime) throw new HttpError(403, '站点预览只支持网页、脚本、样式、文档和静态资源类型');
  // statFile → resolveInside：保证展开软链和 .. 之后仍然在令牌绑定的 rootAbs 目录内。
  await sendRaw(req, res, await statFile(rootAbs, relative), name, mime, false);
}

/**
 * /api/files/asset/<令牌>/<w|l>/...：沙箱 iframe 里的静态子资源（不带会话 Cookie，凭路径里的预览令牌）。
 * 只吐 previewAssetMime 白名单里的类型（图片、CSS、字体、音视频），其他扩展名一律 403、连文件都不读。
 */
async function sendPreviewAsset(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  catalog: Catalog,
): Promise<void> {
  const rest = url.pathname.slice(PREVIEW_ASSET_PREFIX.length);
  const slash = rest.indexOf('/');
  const token = slash < 0 ? '' : rest.slice(0, slash);
  const scope = slash < 0 ? '' : rest.slice(slash + 1);
  const a = Buffer.from(token);
  const b = Buffer.from(PREVIEW_TOKEN);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new HttpError(401, '预览令牌不对，重新打开这个 HTML 试试');
  }

  if (scope.startsWith('w/')) {
    const tail = scope.slice(2);
    const sep = tail.indexOf('/');
    if (sep <= 0 || sep === tail.length - 1) throw new HttpError(400, '路径不对');
    const workspaceId = tail.slice(0, sep);
    const relative = decodeUrlPath(tail.slice(sep + 1));
    const mime = previewAssetMime(relative);
    if (!mime) throw new HttpError(403, '预览资源只支持图片、样式、字体和音视频');
    const workspace = await catalog.getWorkspace(workspaceId);
    if (!workspace) throw new HttpError(404, '仓库不存在');
    // statFile → resolveInside：拦 ..、空字符、绝对路径和跳出仓库的软链。
    await sendRaw(req, res, await statFile(workspace.path, relative), basenameOf(relative), mime);
    return;
  }

  if (scope.startsWith('l/')) {
    const relative = decodeUrlPath(scope.slice(2));
    if (!relative || relative.includes('\0') || relative.split('/').includes('..')) throw new HttpError(400, '路径不对');
    const mime = previewAssetMime(relative);
    if (!mime) throw new HttpError(403, '预览资源只支持图片、样式、字体和音视频');
    await sendRaw(req, res, await statLocalFile(`/${relative}`), basenameOf(relative), mime);
    return;
  }

  throw new HttpError(404, '找不到这个地址');
}

function decodeUrlPath(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw new HttpError(400, '路径编码不对');
  }
}

/** CSP 里写 origin 不能用 'self'（沙箱不透明源匹配不到），用 Host 头拼；只认环回地址字符，防拼进非法 CSP。 */
function previewOrigin(req: IncomingMessage): string {
  const host = req.headers.host ?? '';
  return /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host) ? `http://${host}` : 'http://127.0.0.1';
}

/** inline 展示，文件名带 ASCII 兜底和 RFC 5987 的 UTF-8 写法（中文文件名）。 */
function inlineDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
