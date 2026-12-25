import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { routeFiles } from './file-routes.ts';
import { htmlPreviewCsp } from './file-kinds.ts';
import { HttpError } from './http-utils.ts';

let base = '';
let home = '';
let server: Server;
let origin = '';

before(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'xiaohei-routes-')));
  const repo = path.join(base, 'repo');
  home = path.join(base, 'home');
  await mkdir(path.join(repo, 'docs'), { recursive: true });
  await mkdir(path.join(home, 'Library'), { recursive: true });
  await writeFile(path.join(home, 'Library', 'mcp-auth.json'), '{"a":1}');
  await writeFile(path.join(repo, 'hello.txt'), '0123456789');
  await writeFile(path.join(repo, 'page.html'), '<script>alert(1)</script>');
  // 「中文」的 GB18030 字节：D6D0 CEC4。
  await writeFile(
    path.join(repo, 'gbk.html'),
    Buffer.concat([Buffer.from('<meta charset="gbk"><p>'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('</p>')]),
  );
  await writeFile(path.join(home, 'local.html'), '<!doctype html><p>hi</p><img src="pic.png">');
  await writeFile(path.join(home, 'pic.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  await mkdir(path.join(repo, 'site', 'assets'), { recursive: true });
  await writeFile(path.join(repo, 'site', 'assets', 'a.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  await writeFile(path.join(repo, 'site', 'style.css'), 'body { color: red }');
  await writeFile(path.join(repo, 'site', 'app.js'), 'window.pwned = 1;');
  await writeFile(path.join(repo, 'site', 'data.json'), '{"secret":1}');
  await writeFile(
    path.join(repo, 'site', 'page.html'),
    '<link rel="stylesheet" href="style.css"><img src="assets/a.png"><script src="app.js"></script><img src="data.json">',
  );
  await writeFile(path.join(repo, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await writeFile(path.join(repo, 'doc.pdf'), '%PDF-1.4\n');
  await writeFile(path.join(repo, '报告 "终稿".pdf'), '%PDF-1.4\n');
  await writeFile(path.join(base, 'secret.txt'), 'secret');
  await writeFile(
    path.join(base, 'outside.png'),
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'),
  );
  await symlink(path.join(base, 'secret.txt'), path.join(repo, 'link.txt'));

  const catalog = {
    getWorkspace: async (id: string) => (id === 'w1' ? { id, name: 'repo', path: repo, createdAt: '', lastOpenedAt: '' } : undefined),
  };
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    routeFiles(req, res, url, catalog, home).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(error instanceof Error ? error.message : error) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(base, { recursive: true, force: true });
});

const raw = (file: string, init?: RequestInit) =>
  fetch(`${origin}/api/files/raw?workspaceId=w1&path=${encodeURIComponent(file)}`, init);

describe('GET /api/files/raw', () => {
  it('整个文件：200、大小、ETag、nosniff', async () => {
    const response = await raw('hello.txt');
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '0123456789');
    assert.equal(response.headers.get('x-file-size'), '10');
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.match(response.headers.get('etag') ?? '', /^W\//);
  });

  it('Range：206 和 Content-Range', async () => {
    const response = await raw('hello.txt', { headers: { range: 'bytes=2-5' } });
    assert.equal(response.status, 206);
    assert.equal(await response.text(), '2345');
    assert.equal(response.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal(response.headers.get('x-file-size'), '10');
  });

  it('Range 起点超出：416', async () => {
    const response = await raw('hello.txt', { headers: { range: 'bytes=50-' } });
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('content-range'), 'bytes */10');
  });

  it('If-None-Match 对上了：304，没有正文', async () => {
    const etag = (await raw('hello.txt')).headers.get('etag') ?? '';
    const response = await raw('hello.txt', { headers: { 'if-none-match': etag } });
    assert.equal(response.status, 304);
    assert.equal(await response.text(), '');
  });

  it('If-Range 对不上：Range 作废，整个文件', async () => {
    const response = await raw('hello.txt', { headers: { range: 'bytes=2-5', 'if-range': 'W/"stale"' } });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '0123456789');
  });

  it('HTML 降成 octet-stream，不会被当页面；SVG 带 CSP sandbox；PDF 不带 CSP', async () => {
    const html = await raw('page.html');
    assert.equal(html.headers.get('content-type'), 'application/octet-stream');
    assert.equal(html.headers.get('content-security-policy'), 'sandbox');
    await html.arrayBuffer();

    const svg = await raw('logo.svg');
    assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
    assert.equal(svg.headers.get('content-security-policy'), 'sandbox');
    await svg.arrayBuffer();

    const pdf = await raw('doc.pdf');
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(pdf.headers.get('content-security-policy'), null);
    assert.equal(pdf.headers.get('content-disposition'), `inline; filename="doc.pdf"; filename*=UTF-8''doc.pdf`);
    await pdf.arrayBuffer();
  });

  it('PDF 的中文文件名：ASCII 兜底里不留引号，UTF-8 写法能还原', async () => {
    const response = await raw('报告 "终稿".pdf');
    assert.equal(response.status, 200);
    const disposition = response.headers.get('content-disposition') ?? '';
    assert.match(disposition, /^inline; filename="[^"]*"; filename\*=UTF-8''/);
    const encoded = /filename\*=UTF-8''(.+)$/.exec(disposition)?.[1] ?? '';
    assert.equal(decodeURIComponent(encoded), '报告 "终稿".pdf');
    await response.arrayBuffer();
  });

  it('仓库外的软链 403，不存在 404，目录 400，仓库不存在 404', async () => {
    assert.equal((await raw('link.txt')).status, 403);
    assert.equal((await raw('nope.txt')).status, 404);
    assert.equal((await raw('docs')).status, 400);
    assert.equal((await raw('../secret.txt')).status, 400);
    assert.equal((await fetch(`${origin}/api/files/raw?workspaceId=nope&path=hello.txt`)).status, 404);
  });
});

describe('GET /api/files/preview', () => {
  const preview = (file: string, init?: RequestInit) =>
    fetch(`${origin}/api/files/preview?workspaceId=w1&path=${encodeURIComponent(file)}`, init);

  it('HTML 按网页吐：text/html、utf-8、沙箱 CSP（只放行脚本，不给同源）、nosniff', async () => {
    const response = await preview('page.html');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('content-security-policy'), htmlPreviewCsp(origin));
    assert.equal(await response.text(), '<script>alert(1)</script>');
    assert.match(response.headers.get('etag') ?? '', /^W\//);
  });

  it('GBK 的中文 HTML 转成 UTF-8 再给', async () => {
    const response = await preview('gbk.html');
    assert.equal(response.status, 200);
    assert.match(await response.text(), /<p>中文<\/p>/);
  });

  it('If-None-Match 对上了：304', async () => {
    const etag = (await preview('page.html')).headers.get('etag') ?? '';
    const response = await preview('page.html', { headers: { 'if-none-match': etag } });
    assert.equal(response.status, 304);
    assert.equal(await response.text(), '');
  });

  it('非 HTML 文件 400；不存在 404；目录 400；仓库不存在 404；POST 405', async () => {
    assert.equal((await preview('hello.txt')).status, 400);
    assert.equal((await preview('nope.html')).status, 404);
    assert.equal((await preview('docs')).status, 400);
    assert.equal((await fetch(`${origin}/api/files/preview?workspaceId=nope&path=x.html`)).status, 404);
    assert.equal((await preview('page.html', { method: 'POST' })).status, 405);
  });

  it('仓库外的 HTML 也能预览；相对路径、非 HTML 400', async () => {
    const response = await fetch(`${origin}/api/files/preview?path=${encodeURIComponent(path.join(home, 'local.html'))}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(response.headers.get('content-security-policy'), htmlPreviewCsp(origin));
    assert.match(await response.text(), /hi/);
    assert.equal((await fetch(`${origin}/api/files/preview?path=local.html`)).status, 400);
    assert.equal(
      (await fetch(`${origin}/api/files/preview?path=${encodeURIComponent(path.join(home, 'Library', 'mcp-auth.json'))}`)).status,
      400,
    );
  });
});

describe('HTML 预览的静态资源（/api/files/asset/...）', () => {
  const previewHtml = async (url: string): Promise<string> => {
    const response = await fetch(`${origin}${url}`);
    assert.equal(response.status, 200);
    return response.text();
  };

  it('相对图片和 CSS 被改写成带令牌的资源地址，不带 Cookie 也能加载到正确字节和 MIME', async () => {
    const html = await previewHtml(`/api/files/preview?workspaceId=w1&path=${encodeURIComponent('site/page.html')}`);
    const urls = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
    const imgUrl = urls.find((u) => u.endsWith('/site/assets/a.png')) ?? '';
    const cssUrl = urls.find((u) => u.endsWith('/site/style.css')) ?? '';
    assert.ok(imgUrl.startsWith('/api/files/asset/'), imgUrl);
    assert.ok(cssUrl.startsWith('/api/files/asset/'), cssUrl);

    const img = await fetch(`${origin}${imgUrl}`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(img.headers.get('content-security-policy'), 'sandbox');
    const { readFile } = await import('node:fs/promises');
    assert.deepEqual(Buffer.from(await img.arrayBuffer()), await readFile(path.join(base, 'repo', 'site', 'assets', 'a.png')));

    const css = await fetch(`${origin}${cssUrl}`);
    assert.equal(css.status, 200);
    assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
    assert.equal(css.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(css.headers.get('content-security-policy'), 'sandbox');
    assert.equal(await css.text(), 'body { color: red }');
  });

  it('外链 JS 不改写且 CSP 不放行；JS / JSON / HTML 拼上资源路由也只回 403 不吐内容', async () => {
    const html = await previewHtml(`/api/files/preview?workspaceId=w1&path=${encodeURIComponent('site/page.html')}`);
    assert.ok(html.includes('<script src="app.js"></script>'), html);
    assert.ok(html.includes('/api/files/asset/'), 'data.json 也会被改写，但由资源路由拦下');

    const jsonUrl = html.match(/src="([^"]+data\.json)"/)?.[1] ?? '';
    assert.ok(jsonUrl);
    const jsonRes = await fetch(`${origin}${jsonUrl}`);
    assert.equal(jsonRes.status, 403);
    assert.ok(!(await jsonRes.text()).includes('secret'));

    const basePrefix = jsonUrl.slice(0, jsonUrl.lastIndexOf('/site/') + 1);
    for (const name of ['site/app.js', 'page.html', 'hello.txt']) {
      const res = await fetch(`${origin}${basePrefix}${name}`);
      assert.equal(res.status, 403, name);
      assert.ok(!(await res.text()).includes('pwned'));
    }
  });

  it('令牌不对 401；POST 405；路径里藏 ..%2f 越界 400；仓库外的 ../ 也越不出去', async () => {
    const html = await previewHtml(`/api/files/preview?workspaceId=w1&path=${encodeURIComponent('site/page.html')}`);
    const imgUrl = html.match(/src="([^"]+assets\/a\.png)"/)?.[1] ?? '';
    const wrongToken = imgUrl.replace('/api/files/asset/', '/api/files/asset/wrong-');
    assert.equal((await fetch(`${origin}${wrongToken}`)).status, 401);
    assert.equal((await fetch(`${origin}${imgUrl}`, { method: 'POST' })).status, 405);

    const prefix = imgUrl.slice(0, imgUrl.indexOf('/site/assets/'));
    // 非白名单扩展名先被 403 拦下；就算是图片后缀，路径里 decode 出的 .. 也会被 statFile 400 拦下。
    assert.equal((await fetch(`${origin}${prefix}/site/..%2f..%2fhello.txt`)).status, 403);
    assert.equal((await fetch(`${origin}${prefix}/site/..%2f..%2foutside.png`)).status, 400);

    const localHtml = await previewHtml(`/api/files/preview?path=${encodeURIComponent(path.join(home, 'local.html'))}`);
    const localImg = localHtml.match(/src="([^"]+pic\.png)"/)?.[1] ?? '';
    assert.ok(localImg.startsWith('/api/files/asset/'));
    const localRes = await fetch(`${origin}${localImg}`);
    assert.equal(localRes.status, 200);
    assert.equal(localRes.headers.get('content-type'), 'image/png');
    await localRes.arrayBuffer();
  });
});

describe('用电脑浏览器打开的站点预览（POST /api/files/site + GET /api/files/site/...）', () => {
  before(async () => {
    await writeFile(path.join(base, 'repo', 'site', 'notes.md'), '# 说明文档\n正文内容');
    await writeFile(path.join(base, 'repo', 'site', 'data.yaml'), 'a: 1\n');
    await writeFile(path.join(base, 'repo', 'site', 'secret.pem'), 'PRIVATE-KEY-DO-NOT-READ');
    await writeFile(path.join(base, 'repo', 'site', '.env'), 'TOKEN=secret');
  });

  const issue = async (body: Record<string, unknown>) => {
    const response = await fetch(`${origin}/api/files/site`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as { url?: string; error?: string } };
  };

  it('仓库内 HTML 签发后免 Cookie 打开，同根目录下的 md / yaml / mjs 也能读，文本一律 text/plain + nosniff', async () => {
    const { status, body } = await issue({ workspaceId: 'w1', path: 'site/page.html' });
    assert.equal(status, 200);
    assert.match(body.url ?? '', new RegExp(`^${origin}/api/files/site/[0-9a-f]{48}/site/page\\.html$`));

    const htmlRes = await fetch(body.url ?? '');
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('content-security-policy'), "frame-ancestors 'self'", '浏览器打开 HTML 不加 sandbox');
    assert.equal(htmlRes.headers.get('access-control-allow-origin'), null, '同源 fetch 不需要跨源放行头');
    assert.match(await htmlRes.text(), /style\.css/);

    const prefix = (body.url ?? '').slice(0, (body.url ?? '').lastIndexOf('/site/page.html'));
    const md = await fetch(`${prefix}/site/notes.md`);
    assert.equal(md.status, 200);
    assert.equal(md.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(md.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(md.headers.get('content-security-policy'), null, '子资源配 nosniff，不带 sandbox 也不带跨源头');
    assert.equal(await md.text(), '# 说明文档\n正文内容');

    assert.equal(await (await fetch(`${prefix}/site/data.yaml`)).text(), 'a: 1\n');
  });

  it('非白名单文件（.pem / .env）、跳出根目录的路径（..%2F）、软链越界和错令牌全部拒绝', async () => {
    const { body } = await issue({ workspaceId: 'w1', path: 'site/page.html' });
    const prefix = (body.url ?? '').slice(0, (body.url ?? '').lastIndexOf('/site/page.html'));

    assert.equal((await fetch(`${prefix}/site/secret.pem`)).status, 403);
    assert.equal((await fetch(`${prefix}/site/.env`)).status, 403);
    assert.equal((await fetch(`${prefix}/site/..%2f..%2foutside.html`)).status, 400);
    assert.equal((await fetch(`${prefix}/site/..%2f..%2fsecret.txt`)).status, 400, '.. 路径段直接被 400 拦下');

    // 软链指向仓库根之外的普通文件（link.txt 指向 base/secret.txt，超出 token 绑定的仓库根）
    const escaped = await fetch(`${prefix}/link.txt`);
    assert.equal(escaped.status, 403);
    assert.ok(!(await escaped.text()).includes('secret'));

    assert.equal((await fetch(`${origin}/api/files/site/${'0'.repeat(48)}/site/page.html`)).status, 401);
    assert.equal((await fetch(`${body.url}`, { method: 'POST' })).status, 405);
  });

  it('仓库外的 HTML 只授权它所在的目录，读不到上级目录文件', async () => {
    await writeFile(path.join(home, 'note.md'), 'same-dir-note');
    const { status, body } = await issue({ path: path.join(home, 'local.html') });
    assert.equal(status, 200);
    assert.match(body.url ?? '', /\/local\.html$/);

    const res = await fetch(body.url ?? '');
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<img src="pic\.png">/, '站点路由不改写 HTML 原文，图片原生加载走同目录');

    const prefix = (body.url ?? '').slice(0, (body.url ?? '').lastIndexOf('/local.html'));
    assert.equal(await (await fetch(`${prefix}/note.md`)).text(), 'same-dir-note');
    assert.equal((await fetch(`${prefix}/..%2fsecret.txt`)).status, 400, '.. 跳不出 home');
  });

  it('非 HTML 文件签发 400；非 POST 方法 405', async () => {
    assert.equal((await issue({ workspaceId: 'w1', path: 'hello.txt' })).status, 400);
    assert.equal((await issue({ path: 'relative.html' })).status, 400, '不带仓库时只收绝对路径');
    assert.equal((await fetch(`${origin}/api/files/site`)).status, 405);
  });
});

describe('GET /api/files/list', () => {
  it('列根目录和子目录', async () => {
    const root = (await (await fetch(`${origin}/api/files/list?workspaceId=w1`)).json()) as {
      path: string;
      entries: { name: string; kind: string }[];
    };
    assert.equal(root.path, '');
    assert.equal(root.entries[0]?.name, 'docs');
    assert.equal(root.entries[0]?.kind, 'dir');
    assert.ok(root.entries.some((entry) => entry.name === 'hello.txt'));

    const docs = (await (await fetch(`${origin}/api/files/list?workspaceId=w1&path=docs`)).json()) as { entries: unknown[] };
    assert.deepEqual(docs.entries, []);
  });

  it('只接受 GET，未知路径 404', async () => {
    assert.equal((await fetch(`${origin}/api/files/list?workspaceId=w1`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${origin}/api/files/other?workspaceId=w1`)).status, 404);
  });
});

describe('GET /api/files/raw（仓库外的文件）', () => {
  const local = (file: string) => fetch(`${origin}/api/files/raw?path=${encodeURIComponent(file)}`);

  it('不带 workspaceId：按绝对路径读，安全头和仓库里的一样', async () => {
    const response = await local(path.join(home, 'Library', 'mcp-auth.json'));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '{"a":1}');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('content-security-policy'), 'sandbox');
    assert.equal(response.headers.get('x-file-size'), '7');
  });

  it('相对路径、空路径 400，不存在 404，目录 400', async () => {
    assert.equal((await local('secret.txt')).status, 400);
    assert.equal((await local('')).status, 400);
    assert.equal((await local(path.join(base, 'nope.txt'))).status, 404);
    assert.equal((await local(home)).status, 400);
  });

  it('其余接口仍然要仓库', async () => {
    assert.equal((await fetch(`${origin}/api/files/list?path=${encodeURIComponent(home)}`)).status, 404);
    assert.equal((await fetch(`${origin}/api/files/head?path=${encodeURIComponent(home)}`)).status, 404);
  });
});

describe('POST /api/files/locate', () => {
  const locate = async (body: unknown) => {
    const response = await fetch(`${origin}/api/files/locate`, { method: 'POST', body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as { results?: unknown[] } };
  };

  it('仓库里的带相对路径；仓库外的、~ 开头的只有绝对路径；不存在的给 null', async () => {
    const { status, body } = await locate({
      workspaceId: 'w1',
      paths: ['hello.txt', 'docs/', '.', 'nope.txt', '~/Library/mcp-auth.json', path.join(base, 'secret.txt'), 'link.txt', '../secret.txt', ''],
    });
    assert.equal(status, 200);
    const secret = { kind: 'file', path: path.join(base, 'secret.txt') };
    assert.deepEqual(body.results, [
      { kind: 'file', path: path.join(base, 'repo', 'hello.txt'), relative: 'hello.txt' },
      { kind: 'dir', path: path.join(base, 'repo', 'docs'), relative: 'docs' },
      { kind: 'dir', path: path.join(base, 'repo'), relative: '' },
      null,
      { kind: 'file', path: path.join(home, 'Library', 'mcp-auth.json') },
      secret,
      // 仓库里指向外面的软链：按它真正指向的地方算，是仓库外的文件。
      secret,
      secret,
      null,
    ]);
  });

  it('不带仓库：相对路径不认，绝对路径照常', async () => {
    const { body } = await locate({ paths: ['hello.txt', path.join(home, 'Library')] });
    assert.deepEqual(body.results, [null, { kind: 'dir', path: path.join(home, 'Library') }]);
  });

  it('只接受 POST；paths 不对 400；仓库不存在 404', async () => {
    assert.equal((await fetch(`${origin}/api/files/locate`)).status, 405);
    assert.equal((await locate({ paths: 'hello.txt' })).status, 400);
    assert.equal((await locate({ paths: [1] })).status, 400);
    assert.equal((await locate({ paths: Array.from({ length: 101 }, () => 'a') })).status, 400);
    assert.equal((await locate({ workspaceId: 'nope', paths: [] })).status, 404);
  });
});
