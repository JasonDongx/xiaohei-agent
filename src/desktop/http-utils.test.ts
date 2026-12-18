import assert from 'node:assert/strict';
import { request as httpRequest, createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { acceptsGzip, matchesEtag, send, sendJson, useLeanTransfer } from './http-utils.ts';

describe('acceptsGzip', () => {
  it('认 gzip 和 *，q=0 算拒绝，大小写不敏感', () => {
    assert.equal(acceptsGzip('gzip, deflate, br'), true);
    assert.equal(acceptsGzip('GZIP'), true);
    assert.equal(acceptsGzip('br, gzip;q=0.5'), true);
    assert.equal(acceptsGzip('*'), true);
    assert.equal(acceptsGzip('gzip;q=0'), false);
    assert.equal(acceptsGzip('deflate, br'), false);
    assert.equal(acceptsGzip(''), false);
    assert.equal(acceptsGzip(undefined), false);
  });
});

describe('matchesEtag', () => {
  it('弱比较，W/ 前缀不算；支持多个值和 *', () => {
    assert.equal(matchesEtag('W/"abc"', 'W/"abc"'), true);
    assert.equal(matchesEtag('"abc"', 'W/"abc"'), true);
    assert.equal(matchesEtag('W/"x", W/"abc"', 'W/"abc"'), true);
    assert.equal(matchesEtag('*', 'W/"abc"'), true);
    assert.equal(matchesEtag('W/"other"', 'W/"abc"'), false);
    assert.equal(matchesEtag(undefined, 'W/"abc"'), false);
  });
});

type Reply = { status: number; headers: IncomingHttpHeaders; raw: Buffer };

describe('send：手机口的响应瘦身', () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  /** 起一个小服务：lean 为真时像手机口那样给响应打标记。 */
  async function serve(lean: boolean, handler: (res: ServerResponse) => void): Promise<number> {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (lean) useLeanTransfer(req, res);
      handler(res);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  function get(port: number, headers: Record<string, string> = {}, method = 'GET'): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/', method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, raw: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  const big = { items: Array.from({ length: 200 }, (_, index) => ({ id: `item-${index}`, text: '小黑在这里说了很长的一段话。'.repeat(5) })) };
  const bigText = JSON.stringify(big);

  it('带 gzip 且够大：压缩，解开和原文一样，带 Vary', async () => {
    const port = await serve(true, (res) => sendJson(res, 200, big));
    const reply = await get(port, { 'accept-encoding': 'gzip' });
    assert.equal(reply.headers['content-encoding'], 'gzip');
    assert.equal(reply.headers.vary, 'accept-encoding');
    assert.ok(reply.raw.length < bigText.length / 4, `压缩后 ${reply.raw.length}，原文 ${bigText.length}`);
    assert.equal(gunzipSync(reply.raw).toString('utf8'), bigText);
  });

  it('没带 gzip、被 q=0 拒绝、HEAD：不压缩', async () => {
    const port = await serve(true, (res) => sendJson(res, 200, big));
    for (const headers of [{}, { 'accept-encoding': 'gzip;q=0' }, { 'accept-encoding': 'deflate' }] as Record<string, string>[]) {
      const reply = await get(port, headers);
      assert.equal(reply.headers['content-encoding'], undefined);
      assert.equal(reply.raw.toString('utf8'), bigText);
    }
    const head = await get(port, { 'accept-encoding': 'gzip' }, 'HEAD');
    assert.equal(head.headers['content-encoding'], undefined);
    assert.equal(head.raw.length, 0);
  });

  it('太小的不压缩', async () => {
    const port = await serve(true, (res) => sendJson(res, 200, { ok: true }));
    const reply = await get(port, { 'accept-encoding': 'gzip' });
    assert.equal(reply.headers['content-encoding'], undefined);
    assert.deepEqual(JSON.parse(reply.raw.toString('utf8')), { ok: true });
  });

  it('图片、安装包这类本来就压过的类型：不压缩，也不算校验值', async () => {
    const blob = Buffer.alloc(8192, 7);
    const port = await serve(true, (res) => send(res, 200, blob, 'image/jpeg'));
    const reply = await get(port, { 'accept-encoding': 'gzip' });
    assert.equal(reply.headers['content-encoding'], undefined);
    assert.equal(reply.headers.etag, undefined);
    assert.deepEqual(reply.raw, blob);
  });

  it('内容没变就回 304，没有正文；内容变了回 200 和新的校验值', async () => {
    let body: unknown = big;
    const port = await serve(true, (res) => sendJson(res, 200, body));
    const first = await get(port, { 'accept-encoding': 'gzip' });
    const etag = String(first.headers.etag);
    assert.match(etag, /^W\/"[A-Za-z0-9_-]+"$/);

    const again = await get(port, { 'accept-encoding': 'gzip', 'if-none-match': etag });
    assert.equal(again.status, 304);
    assert.equal(again.raw.length, 0);
    assert.equal(again.headers.etag, etag);

    body = { ...big, extra: 1 };
    const changed = await get(port, { 'accept-encoding': 'gzip', 'if-none-match': etag });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.etag, etag);
  });

  it('错误响应不加校验值，也不会被回成 304', async () => {
    const port = await serve(true, (res) => sendJson(res, 404, { error: '找不到' }));
    const reply = await get(port, { 'if-none-match': '*' });
    assert.equal(reply.status, 404);
    assert.equal(reply.headers.etag, undefined);
  });

  it('没打标记的响应（本机口）：原样发，不压缩、没有校验值', async () => {
    const port = await serve(false, (res) => sendJson(res, 200, big));
    const reply = await get(port, { 'accept-encoding': 'gzip' });
    assert.equal(reply.headers['content-encoding'], undefined);
    assert.equal(reply.headers.etag, undefined);
    assert.equal(reply.raw.toString('utf8'), bigText);
  });
});
