import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { createGzip } from 'node:zlib';

const MIME_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.ico': 'image/x-icon',
};

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  send(res, status, JSON.stringify(body), 'application/json; charset=utf-8');
}

export function send(
  res: ServerResponse,
  status: number,
  body: string | Buffer,
  type: string,
  extraHeaders: Record<string, string> = {},
): void {
  const headers = { ...securityHeaders(type), ...extraHeaders };
  const req = lean.get(res);
  if (req && LEAN_TYPE.test(type)) {
    sendLean(req, res, status, Buffer.isBuffer(body) ? body : Buffer.from(body), headers);
    return;
  }
  res.writeHead(status, headers);
  res.end(body);
}

/**
 * 手机口的响应要走中继：往返慢、带宽小。文本类的响应（JSON、页面脚本）压一压，内容和上次一样就只回 304。
 * 本机口走回环，压缩只是白耗 CPU，所以由手机口的门显式标记，send() 才这样做。
 * 事件流不经过 send()，不受影响。
 */
const lean = new WeakMap<ServerResponse, IncomingMessage>();

export function useLeanTransfer(req: IncomingMessage, res: ServerResponse): void {
  lean.set(res, req);
}

/** 只处理文本类：图片、安装包本来就是压过的，再压没收益。 */
const LEAN_TYPE = /^(application\/json|text\/|application\/javascript|image\/svg\+xml)/;
/** 太小的不值得压：压缩头和一次多余的运算比省下的还多。 */
const LEAN_MIN_BYTES = 1024;

function sendLean(req: IncomingMessage, res: ServerResponse, status: number, body: Buffer, headers: Record<string, string>): void {
  const reads = req.method === 'GET' || req.method === 'HEAD';
  headers.vary = 'accept-encoding';
  // 校验值取明文内容的哈希，压不压缩都一样，所以用弱校验。只给成功的读请求加：错误和写请求不该被缓存。
  if (reads && status === 200 && headers.etag === undefined) {
    const etag = `W/"${createHash('sha1').update(body).digest('base64url')}"`;
    headers.etag = etag;
    if (matchesEtag(req.headers['if-none-match'], etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }
  if (req.method !== 'HEAD' && body.length >= LEAN_MIN_BYTES && acceptsGzip(req.headers['accept-encoding'])) {
    res.writeHead(status, { ...headers, 'content-encoding': 'gzip' });
    // 流式压缩走线程池，几 MB 的对话也不会卡住 Host 的事件循环；对端中途断开时 pipeline 会把两头都收掉。
    const gzip = createGzip();
    pipeline(gzip, res, () => undefined);
    gzip.end(body);
    return;
  }
  res.writeHead(status, headers);
  res.end(body);
}

/** Accept-Encoding 里有 gzip 且没被 q=0 拒绝。 */
export function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (name !== 'gzip' && name !== '*') continue;
    const q = params.map((item) => item.trim()).find((item) => item.startsWith('q='));
    if (q === undefined || Number(q.slice(2)) > 0) return true;
  }
  return false;
}

/** If-None-Match 里有没有这个校验值。弱比较：W/ 前缀不算。 */
export function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const bare = (value: string) => value.trim().replace(/^W\//, '');
  return header.split(',').some((item) => item.trim() === '*' || bare(item) === bare(etag));
}

export async function readJson(req: IncomingMessage, maxBytes = 64_000): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new HttpError(413, '请求内容太大');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(400, '请求体不是有效 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, '请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

export async function serveApp(res: ServerResponse, webRoot: string, pathname: string): Promise<void> {
  const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const candidate = path.resolve(webRoot, requested);
  const relative = path.relative(webRoot, candidate);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new HttpError(404, '找不到这个地址');
  }

  let file = candidate;
  try {
    if (!(await stat(file)).isFile()) file = path.join(webRoot, 'index.html');
  } catch {
    file = path.join(webRoot, 'index.html');
  }

  try {
    const info = await stat(file);
    res.writeHead(200, {
      ...securityHeaders(MIME_TYPES[path.extname(file)] ?? 'application/octet-stream'),
      'content-length': info.size,
    });
    createReadStream(file).pipe(res);
  } catch {
    send(res, 503, '桌面页面尚未构建', 'text/plain; charset=utf-8');
  }
}

export function isAuthorized(req: IncomingMessage, token?: string): boolean {
  if (!token) return true;
  const cookie = req.headers.cookie ?? '';
  return cookie
    .split(';')
    .map((part) => part.trim())
    .some((part) => part === `xiaohei_session=${token}`);
}

export function hasSafeHost(req: IncomingMessage): boolean {
  const host = req.headers.host?.toLowerCase() ?? '';
  return /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host);
}

export function openEventStream(res: ServerResponse): void {
  res.writeHead(200, {
    ...securityHeaders('text/event-stream; charset=utf-8'),
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  // 立即把响应头发给客户端：模型思考阶段还没有正文可写，不 flush 的话 fetch 会一直卡在等响应头。
  res.flushHeaders();
}

/**
 * 写一帧 SSE。id 是客户端断线重连时用的游标，name 是事件名（不写就是默认的 message）。
 * data 是单行 JSON，不会出现换行，帧内不用再拆行。
 */
export function writeEvent(res: ServerResponse, event: unknown, frame: { id?: number; name?: string } = {}): void {
  if (res.writableEnded) return;
  const head = `${frame.name === undefined ? '' : `event: ${frame.name}\n`}${frame.id === undefined ? '' : `id: ${frame.id}\n`}`;
  res.write(`${head}data: ${JSON.stringify(event)}\n\n`);
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function securityHeaders(contentType: string): Record<string, string> {
  return {
    'content-type': contentType,
    'cache-control': contentType.startsWith('text/html') ? 'no-store' : 'no-cache',
    'content-security-policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      // blob:：输入框里粘贴的图用 URL.createObjectURL 预览；data:：已发送消息里的图。
      "img-src 'self' data: blob:",
      "connect-src 'self'",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  };
}
