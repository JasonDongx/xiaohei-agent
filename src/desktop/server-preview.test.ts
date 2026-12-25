// 端到端：带会话令牌起真 Host，验证 HTML 预览的 Cookie 鉴权和预览静态资源令牌的边界互不串用。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { htmlPreviewCsp } from './file-kinds.ts';
import { startDesktopServer, type RunningDesktopServer } from './server.ts';

describe('HTML 预览鉴权边界（真 Host + 会话令牌）', () => {
  const sessionToken = 'session-secret-token';
  let root = '';
  let repo = '';
  let server: RunningDesktopServer;
  let origin = '';
  let workspaceId = '';

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'xh-preview-e2e-'));
    repo = path.join(root, 'repo');
    await mkdir(path.join(repo, 'site', 'assets'), { recursive: true });
    await writeFile(
      path.join(repo, 'site', 'assets', 'logo.png'),
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'),
    );
    await writeFile(path.join(repo, 'site', 'index.html'), '<!doctype html><h1>hi</h1><img src="assets/logo.png">');

    server = await startDesktopServer({
      host: '127.0.0.1',
      port: 0,
      token: sessionToken,
      dataDir: path.join(root, 'data'),
      webRoot: path.join(root, 'web'),
      autoSchedule: false,
    });
    origin = `http://127.0.0.1:${server.port}`;
    const cookie = { cookie: `xiaohei_session=${sessionToken}` };
    const added = await fetch(`${origin}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...cookie },
      body: JSON.stringify({ path: repo }),
    });
    assert.equal(added.status, 201);
    workspaceId = ((await added.json()) as { workspace: { id: string } }).workspace.id;
  });

  after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  it('预览主文档必须带会话 Cookie；带 Cookie 拿到新 CSP 和改写后的图片地址', async () => {
    const url = `${origin}/api/files/preview?workspaceId=${encodeURIComponent(workspaceId)}&path=${encodeURIComponent('site/index.html')}`;
    assert.equal((await fetch(url)).status, 401, '不带 Cookie 不能拉预览 HTML');

    const res = await fetch(url, { headers: { cookie: `xiaohei_session=${sessionToken}` } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), htmlPreviewCsp(origin));
    const html = await res.text();
    assert.ok(html.includes('/api/files/asset/'));
  });

  it('用电脑浏览器打开的站点地址：签发接口必须带会话 Cookie，浏览器拿到链接后免 Cookie 读且拿不到别的接口', async () => {
    const issueBody = JSON.stringify({ workspaceId, path: 'site/index.html' });
    // 1) 外部网页或系统浏览器直接调签发接口 → 401（不带 Cookie 签不出链接）
    assert.equal(
      (await fetch(`${origin}/api/files/site`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: issueBody })).status,
      401,
      'POST 签发接口必须验会话 Cookie',
    );
    assert.equal((await fetch(`${origin}/api/files/site`)).status, 401, '尾斜杠边界：/api/files/site 不被 Cookie 豁免覆盖');

    // 2) 宿主带 Cookie 签发成功
    const issued = await fetch(`${origin}/api/files/site`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `xiaohei_session=${sessionToken}` },
      body: issueBody,
    });
    assert.equal(issued.status, 200);
    const { url } = (await issued.json()) as { url: string };
    assert.ok(url.startsWith(`${origin}/api/files/site/`), url);

    // 3) 系统浏览器（没有会话 Cookie）直接打开链接和同目录资源 → 200
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('access-control-allow-origin'), null);
    assert.match(await page.text(), /logo\.png/);

    const logoUrl = url.slice(0, url.lastIndexOf('/index.html')) + '/assets/logo.png';
    const logo = await fetch(logoUrl);
    assert.equal(logo.status, 200);
    assert.equal(logo.headers.get('content-type'), 'image/png');
    await logo.arrayBuffer();

    // 4) 这个链接或路径变体拿去打小黑的其它接口一律 401
    assert.equal((await fetch(`${origin}/api/meta`)).status, 401);
    const assetPrefix = url.slice(url.indexOf('/api/files/site/'), url.lastIndexOf('/'));
    assert.equal((await fetch(`${origin}/api/files/raw?workspaceId=${workspaceId}&path=site/index.html&v=${encodeURIComponent(assetPrefix)}`)).status, 401);
  });

  it('沙箱 iframe 里的图片请求不带 Cookie 也能 200；但预览令牌不能当会话凭证去调别的接口', async () => {
    const previewUrl = `${origin}/api/files/preview?workspaceId=${encodeURIComponent(workspaceId)}&path=${encodeURIComponent('site/index.html')}`;
    const html = await (await fetch(previewUrl, { headers: { cookie: `xiaohei_session=${sessionToken}` } })).text();
    const assetPath = html.match(/src="(\/api\/files\/asset\/[^"]+)"/)?.[1] ?? '';
    assert.ok(assetPath, html);

    // 无 Cookie 直接拿图片（沙箱 iframe 子资源请求的实况）。
    const img = await fetch(`${origin}${assetPath}`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    await img.arrayBuffer();

    // 同一个令牌对其它任何接口都无效。
    assert.equal((await fetch(`${origin}/api/meta`)).status, 401);
    assert.equal((await fetch(`${origin}/api/files/raw?workspaceId=${workspaceId}&path=site/index.html`)).status, 401);
    const rawWithToken = `${origin}/api/files/raw?workspaceId=${workspaceId}&path=site/assets/logo.png&token=${encodeURIComponent(assetPath)}`;
    assert.equal((await fetch(rawWithToken)).status, 401);
  });
});
