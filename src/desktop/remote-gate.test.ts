import assert from 'node:assert/strict';
import { request as httpRequest, createServer as createHttpServer, type IncomingHttpHeaders } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { openEventStream, sendJson, writeEvent } from './http-utils.ts';
import { findTailscaleAddress, isTailnetAddress, PairingCodes, RemoteGate, type Access } from './remote-gate.ts';

describe('isTailnetAddress / findTailscaleAddress', () => {
  it('只认 100.64.0.0/10', () => {
    assert.equal(isTailnetAddress('100.64.1.2'), true);
    assert.equal(isTailnetAddress('100.64.0.1'), true);
    assert.equal(isTailnetAddress('100.127.255.254'), true);
    assert.equal(isTailnetAddress('::ffff:100.69.71.24'), true, 'IPv4 映射写法');
    for (const outside of ['100.63.255.255', '100.128.0.1', '10.0.0.1', '127.0.0.1', '192.168.1.5', '101.64.0.1', '', 'abc']) {
      assert.equal(isTailnetAddress(outside), false, outside);
    }
    assert.equal(isTailnetAddress(undefined), false);
  });

  it('从网卡里找 Tailscale 的地址：跳过回环和内网，utun 优先', () => {
    const nic = (address: string, internal = false) => ({ address, family: 'IPv4' as const, internal }) as never;
    assert.equal(findTailscaleAddress({ lo0: [nic('127.0.0.1', true)], en0: [nic('10.0.0.1')] }), undefined);
    assert.equal(
      findTailscaleAddress({ en0: [nic('10.0.0.1')], utun4: [nic('100.64.1.2')] }),
      '100.64.1.2',
    );
    // 别的软件也可能用这个地址段：有 utun 就用 utun 的。
    assert.equal(findTailscaleAddress({ eth9: [nic('100.100.1.1')], utun4: [nic('100.64.1.2')] }), '100.64.1.2');
    assert.equal(findTailscaleAddress({ eth9: [nic('100.100.1.1')] }), '100.100.1.1');
    assert.equal(findTailscaleAddress({}), undefined);
  });
});

describe('PairingCodes', () => {
  it('8 位、不含易混淆字符；用掉就作废；大小写、空格、连字符不敏感', () => {
    const codes = new PairingCodes();
    const { code } = codes.create();
    assert.match(code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
    assert.equal(codes.consume(`${code.slice(0, 4).toLowerCase()}-${code.slice(4)} `), 'ok');
    assert.equal(codes.consume(code), 'invalid', '一次性');
  });

  it('2 分钟后过期', () => {
    let now = 1_000_000;
    const codes = new PairingCodes(() => now);
    const { code } = codes.create();
    now += 2 * 60 * 1000 + 1;
    assert.equal(codes.consume(code), 'invalid');
  });

  it('新码生成后旧码作废', () => {
    const codes = new PairingCodes();
    const first = codes.create().code;
    const second = codes.create().code;
    assert.equal(codes.consume(first), 'invalid');
    assert.equal(codes.consume(second), 'ok');
  });

  it('连续输错 5 次先停 10 分钟，连对的码也不收；到点或电脑上重新生成就恢复', () => {
    let now = 1_000_000;
    const codes = new PairingCodes(() => now);
    const { code } = codes.create();
    for (let index = 0; index < 4; index++) assert.equal(codes.consume('WRONGWRONG'), 'invalid');
    assert.equal(codes.consume('WRONGWRONG'), 'locked');
    assert.equal(codes.consume(code), 'locked', '锁定期间对的码也不收，而且码已作废');

    now += 10 * 60 * 1000 + 1;
    assert.equal(codes.consume(code), 'invalid', '锁定结束了，但旧码在锁定时就作废了');
    const fresh = codes.create().code;
    assert.equal(codes.consume(fresh), 'ok');

    for (let index = 0; index < 5; index++) codes.consume('WRONGWRONG');
    assert.equal(codes.consume('x'), 'locked');
    const regenerated = codes.create().code;
    assert.equal(codes.consume(regenerated), 'ok', '电脑前主动重新生成，顺手解开暂停');
  });

  it('没有可用的码时乱试也算次数', () => {
    const codes = new PairingCodes();
    for (let index = 0; index < 4; index++) assert.equal(codes.consume('ABCDEFGH'), 'invalid');
    assert.equal(codes.consume('ABCDEFGH'), 'locked');
  });
});

type Reply = { status: number; headers: IncomingHttpHeaders; text: string; raw: Buffer; json: () => any };

describe('RemoteGate', () => {
  let dir = '';
  let gate: RemoteGate;
  let address: string | undefined;
  let clock = 0;
  let calls: { method: string; path: string; access: Access }[] = [];
  const spare: RemoteGate[] = [];

  /** 可以随意改 Host 头的请求：fetch 不让改。 */
  function call(
    pathname: string,
    options: { method?: string; host?: string; cookie?: string; origin?: string; body?: unknown; port?: number; headers?: Record<string, string> } = {},
  ): Promise<Reply> {
    const status = gate.status();
    const port = options.port ?? status.port;
    return new Promise((resolve, reject) => {
      const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          path: pathname,
          method: options.method ?? 'GET',
          headers: {
            host: options.host ?? `127.0.0.1:${port}`,
            ...(options.cookie ? { cookie: options.cookie } : {}),
            ...(options.origin ? { origin: options.origin } : {}),
            ...options.headers,
            ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const raw = Buffer.concat(chunks);
            const text = raw.toString('utf8');
            resolve({ status: res.statusCode ?? 0, headers: res.headers, text, raw, json: () => JSON.parse(text) });
          });
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  async function openGate(overrides: Partial<Parameters<typeof RemoteGate.open>[0]> = {}, where = dir): Promise<RemoteGate> {
    const opened = await RemoteGate.open({
      dataDir: where,
      address: () => address,
      allowPeer: () => true,
      port: 0,
      now: () => clock,
      reconcileMs: 3_600_000,
      handleApi: async (req, res, url, access) => {
        calls.push({ method: req.method ?? '', path: url.pathname, access });
        sendJson(res, 200, { ok: true });
      },
      ...overrides,
    });
    spare.push(opened);
    return opened;
  }

  /** 开监听、配对，返回手机该带的 cookie 和设备 id。 */
  async function pairPhone(name = '我的手机'): Promise<{ cookie: string; deviceId: string }> {
    const { code } = gate.createPairing();
    const paired = await call('/remote/pair', { method: 'POST', body: { code, name } });
    assert.equal(paired.status, 200, paired.text);
    const cookie = String(paired.headers['set-cookie']).split(';')[0]!;
    return { cookie, deviceId: paired.json().device.id };
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'xh-remote-gate-'));
    address = '127.0.0.1';
    clock = Date.parse('2026-12-10T00:00:00Z');
    calls = [];
    gate = await openGate();
    await gate.configure({ enabled: true });
  });

  afterEach(async () => {
    for (const opened of spare.splice(0)) {
      await opened.close();
      await opened.store.idle();
    }
    await rm(dir, { recursive: true, force: true });
  });

  describe('门口', () => {
    it('默认关着，开了才监听，关了就断', async () => {
      const fresh = await openGate({}, await mkdtemp(path.join(tmpdir(), 'xh-remote-gate2-')));
      assert.equal(fresh.status().enabled, false);
      assert.equal(fresh.status().listening, false);
      assert.equal(fresh.status().url, null);

      await fresh.configure({ enabled: true });
      const { url } = fresh.status();
      assert.match(url!, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal((await fetch(`${url}/`)).status, 200);

      await fresh.configure({ enabled: false });
      assert.equal(fresh.status().listening, false);
      await assert.rejects(fetch(`${url}/`));
    });

    it('没找到 Tailscale 地址时不监听，说明原因；地址出现后自动起来，消失后自动停', async () => {
      address = undefined;
      await gate.configure({ enabled: false });
      await gate.configure({ enabled: true });
      assert.equal(gate.status().listening, false);
      assert.match(gate.status().error!, /Tailscale/);
      assert.throws(() => gate.createPairing(), /Tailscale/);

      address = '127.0.0.1';
      await gate.reconcile();
      assert.equal(gate.status().listening, true);
      assert.equal(gate.status().error, null);
      const { url } = gate.status();

      address = undefined;
      await gate.reconcile();
      assert.equal(gate.status().listening, false);
      await assert.rejects(fetch(`${url}/`));
    });

    it('端口被占用：不抛错、不崩，说明原因；腾出来之后下次检查自己起来', async () => {
      const squatter = createHttpServer();
      await new Promise<void>((resolve) => squatter.listen(0, '127.0.0.1', resolve));
      const busyPort = (squatter.address() as { port: number }).port;
      const warn = console.warn;
      console.warn = () => undefined;
      try {
        const other = await openGate({ port: busyPort }, await mkdtemp(path.join(tmpdir(), 'xh-remote-gate3-')));
        await other.configure({ enabled: true });
        assert.equal(other.status().listening, false);
        assert.match(other.status().error!, new RegExp(`端口 ${busyPort} 被占用`));

        await new Promise<void>((resolve) => squatter.close(() => resolve()));
        await other.reconcile();
        assert.equal(other.status().listening, true);
        assert.equal(other.status().error, null);
      } finally {
        console.warn = warn;
        squatter.closeAllConnections();
      }
    });

    it('对端不在 Tailscale 地址段：连接直接被掐掉', async () => {
      const strict = await openGate({ allowPeer: () => false }, await mkdtemp(path.join(tmpdir(), 'xh-remote-gate4-')));
      await strict.configure({ enabled: true });
      await assert.rejects(fetch(`${strict.status().url}/`));
    });
  });

  describe('Host 和 Origin', () => {
    it('Host 头不是监听的 IP:端口就拒绝：域名、别的 IP、别的端口、localhost 都不行（防 DNS 重绑定）', async () => {
      const { cookie } = await pairPhone();
      const port = gate.status().port;
      for (const host of ['evil.example', `evil.example:${port}`, `localhost:${port}`, `127.0.0.1:${port + 1}`, '127.0.0.1', '100.64.1.2:8788']) {
        const reply = await call('/api/meta', { host, cookie });
        assert.equal(reply.status, 403, host);
      }
      assert.equal(calls.length, 0);
    });

    it('会改东西的请求带了别的站的 Origin 就拒绝；没带或带自己的放行', async () => {
      const { cookie } = await pairPhone();
      const port = gate.status().port;
      const post = (origin?: string) => call('/api/sessions', { method: 'POST', cookie, ...(origin ? { origin } : {}), body: {} });

      assert.equal((await post('http://evil.example')).status, 403);
      assert.equal((await post('null')).status, 403);
      assert.equal((await post(`http://127.0.0.1:${port}`)).status, 200);
      assert.equal((await post()).status, 200);
    });

    it('配对接口同样检查 Origin', async () => {
      const { code } = gate.createPairing();
      const reply = await call('/remote/pair', { method: 'POST', origin: 'http://evil.example', body: { code } });
      assert.equal(reply.status, 403);
      // 码没被消耗：被拒的请求没动它。
      const ok = await call('/remote/pair', { method: 'POST', body: { code } });
      assert.equal(ok.status, 200);
    });
  });

  describe('配对', () => {
    it('配对成功：设 HttpOnly、SameSite=Strict 的 cookie；之后 /remote/me 认得出', async () => {
      const { code } = gate.createPairing();
      const paired = await call('/remote/pair', { method: 'POST', body: { code, name: '我的手机' } });
      assert.equal(paired.status, 200);
      const setCookie = String(paired.headers['set-cookie']);
      assert.match(setCookie, /^xiaohei_device=[A-Za-z0-9_-]{43};/);
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Strict/);
      assert.ok(!paired.text.includes(setCookie.split(';')[0]!.split('=')[1]!), '令牌不出现在响应正文里');

      const me = await call('/remote/me', { cookie: setCookie.split(';')[0]! });
      assert.equal(me.status, 200);
      assert.deepEqual(me.json().device.name, '我的手机');
      assert.equal(me.json().confirmCodeSet, false);
    });

    it('码只能用一次、错的不行、过期的不行', async () => {
      const first = gate.createPairing();
      assert.equal((await call('/remote/pair', { method: 'POST', body: { code: 'AAAAAAAA' } })).status, 403);
      assert.equal((await call('/remote/pair', { method: 'POST', body: { code: first.code } })).status, 200);
      assert.equal((await call('/remote/pair', { method: 'POST', body: { code: first.code } })).status, 403);

      const stale = gate.createPairing();
      clock += 2 * 60 * 1000 + 1;
      assert.equal((await call('/remote/pair', { method: 'POST', body: { code: stale.code } })).status, 403);
    });

    it('连着输错：第 5 次起 429，对的码也进不来，电脑上重新生成后恢复', async () => {
      const { code } = gate.createPairing();
      for (let index = 0; index < 4; index++) {
        assert.equal((await call('/remote/pair', { method: 'POST', body: { code: 'WRONGWRONG' } })).status, 403);
      }
      assert.equal((await call('/remote/pair', { method: 'POST', body: { code: 'WRONGWRONG' } })).status, 429);
      assert.equal((await call('/remote/pair', { method: 'POST', body: { code } })).status, 429);

      const fresh = gate.createPairing();
      assert.equal((await call('/remote/pair', { method: 'POST', body: { code: fresh.code } })).status, 200);
    });

    it('请求体不是对象、没有 code、太大都不会配对成功，也不会崩', async () => {
      gate.createPairing();
      assert.equal((await call('/remote/pair', { method: 'POST', body: { name: 'x' } })).status, 403);
      assert.equal((await call('/remote/pair', { method: 'POST', body: { code: 123 } })).status, 403);
      assert.equal((await call('/remote/pair', { method: 'POST', body: { code: 'x'.repeat(5000) } })).status, 413);
      assert.equal(gate.store.devices().length, 0);
    });

    it('生成配对码给出能直接扫的地址：码放在 # 后面', () => {
      const pairing = gate.createPairing();
      assert.equal(pairing.pairUrl, `${pairing.url}/#pair=${pairing.code}`);
      assert.ok(Date.parse(pairing.expiresAt) > clock);
    });

    it('没开远程时不给配对码', async () => {
      await gate.configure({ enabled: false });
      assert.throws(() => gate.createPairing(), /没有开启/);
    });
  });

  describe('认人', () => {
    it('没有 cookie、cookie 不对：除了配对和说明页，什么都是 401', async () => {
      for (const target of ['/api/meta', '/api/sessions', '/remote/me', '/index.html', '/api/remote']) {
        assert.equal((await call(target)).status, 401, target);
        assert.equal((await call(target, { cookie: 'xiaohei_device=forged' })).status, 401, target);
      }
      assert.equal((await call('/')).status, 200, '说明页不用登录');
      assert.equal(calls.length, 0);
    });

    it('桌面本机口的 cookie 在这里没用', async () => {
      assert.equal((await call('/api/meta', { cookie: 'xiaohei_session=abc' })).status, 401);
    });

    it('退出登录：令牌作废，cookie 被清', async () => {
      const { cookie } = await pairPhone();
      const out = await call('/remote/logout', { method: 'POST', cookie });
      assert.equal(out.status, 200);
      assert.match(String(out.headers['set-cookie']), /Max-Age=0/);
      assert.equal((await call('/remote/me', { cookie })).status, 401);
    });

    it('在电脑上移除设备：令牌马上失效', async () => {
      const { cookie, deviceId } = await pairPhone();
      assert.equal((await call('/api/meta', { cookie })).status, 200);
      await gate.revokeDevice(deviceId);
      assert.equal((await call('/api/meta', { cookie })).status, 401);
      await assert.rejects(gate.revokeDevice(deviceId), /没有这台设备/);
    });

    it('移除设备时，它开着的长连接（事件流）当场被掐断', async () => {
      const streaming = await openGate(
        {
          handleApi: async (_req, res) => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(': hi\n\n');
            // 不结束：模拟一条一直开着的事件流。
          },
        },
        await mkdtemp(path.join(tmpdir(), 'xh-remote-gate5-')),
      );
      await streaming.configure({ enabled: true });
      const { code } = streaming.createPairing();
      const url = streaming.status().url!;
      const paired = await fetch(`${url}/remote/pair`, { method: 'POST', body: JSON.stringify({ code }) });
      const cookie = paired.headers.get('set-cookie')!.split(';')[0]!;
      const deviceId = ((await paired.json()) as { device: { id: string } }).device.id;

      const stream = await fetch(`${url}/api/runs/r1/events`, { headers: { cookie } });
      const reader = stream.body!.getReader();
      await reader.read();

      await streaming.revokeDevice(deviceId);
      const ended = await Promise.race([
        reader.read().then(
          () => 'ended',
          () => 'ended',
        ),
        new Promise((resolve) => setTimeout(() => resolve('still open'), 1000)),
      ]);
      assert.equal(ended, 'ended');
    });
  });

  describe('白名单', () => {
    it('手机要用的接口放行，并且带着认出来的设备交给处理函数', async () => {
      const { cookie } = await pairPhone('测试机');
      const allowed: [string, string][] = [
        ['GET', '/api/meta'],
        ['GET', '/api/models'],
        ['GET', '/api/prefs'],
        ['GET', '/api/workspaces'],
        ['GET', '/api/approval-rules'],
        ['DELETE', '/api/approval-rules/rule-1'],
        ['GET', '/api/sessions'],
        ['POST', '/api/sessions'],
        ['PATCH', '/api/sessions/s-1'],
        ['GET', '/api/sessions/s-1/messages'],
        ['GET', '/api/sessions/s-1/messages?turns=5&before=user-1&images=ref'],
        ['GET', '/api/sessions/s-1/images/user-1733812345678-2/0?size=thumb'],
        ['POST', '/api/sessions/s-1/chat'],
        ['GET', '/api/runs/run-1/events?after=3'],
        ['GET', '/api/runs/run-1/memory'],
        ['POST', '/api/runs/run-1/cancel'],
        ['POST', '/api/runs/run-1/steer'],
        ['POST', '/api/runs/run-1/approvals/approval-1'],
      ];
      for (const [method, target] of allowed) {
        const reply = await call(target, { method, cookie, ...(method === 'GET' ? {} : { body: {} }) });
        assert.equal(reply.status, 200, `${method} ${target}`);
      }
      assert.equal(calls.length, allowed.length);
      assert.ok(calls.every((item) => item.access.kind === 'remote' && item.access.device.name === '测试机'));
    });

    it('改权限、改配置、碰文件、管 MCP、绑仓库、删会话、配对和设备管理，手机一律 403，处理函数根本没被调到', async () => {
      const { cookie } = await pairPhone();
      const blocked: [string, string][] = [
        ['PUT', '/api/prefs'],
        ['GET', '/api/remote'],
        ['PUT', '/api/remote'],
        ['POST', '/api/remote/pairing'],
        ['DELETE', '/api/remote/devices/dev-1'],
        ['PUT', '/api/remote/confirm-code'],
        ['POST', '/api/remote/unlock'],
        // 白名单只能看和删；直接加一条不行（加只走确认卡片上的「以后都允许」，要确认码）。
        ['POST', '/api/approval-rules'],
        ['PUT', '/api/approval-rules'],
        ['PATCH', '/api/approval-rules/rule-1'],
        ['GET', '/api/approval-rules/rule-1'],
        ['GET', '/api/mcp'],
        ['POST', '/api/mcp/servers'],
        ['GET', '/api/files/raw?path=/etc/passwd'],
        ['GET', '/api/files/list'],
        ['GET', '/api/schedules'],
        ['POST', '/api/schedules'],
        ['POST', '/api/workspaces'],
        ['DELETE', '/api/sessions/s-1'],
        ['GET', '/api/sessions/s-1'],
        // 图片接口只放「会话 / 条目 / 一到三位数字下标」这一种形状的 GET。
        ['GET', '/api/sessions/s-1/images/user-1/abc'],
        ['GET', '/api/sessions/s-1/images/user-1/1234'],
        ['GET', '/api/sessions/s-1/images/user-1/0/extra'],
        ['GET', '/api/sessions/s-1/images/user-1'],
        ['POST', '/api/sessions/s-1/images/user-1/0'],
        ['DELETE', '/api/sessions/s-1/images/user-1/0'],
        ['POST', '/api/quick'],
        ['GET', '/api/context'],
        ['GET', '/api/context/source'],
        ['GET', '/api/skills'],
        ['POST', '/api/sessions/s-1/memory/m-1/undo'],
        ['POST', '/api/runs/run-1/memory'],
        ['GET', '/api/runs/run-1/cancel'],
        ['PUT', '/api/sessions/s-1'],
        ['GET', '/api/sessions/s-1/chat'],
        ['GET', '/api/runs/run-1/approvals/approval-1'],
        // 路径里夹带的绕过写法。
        ['GET', '/api/meta/../remote'],
        ['GET', '/api/sessions/../remote'],
        ['GET', '/api//remote'],
        ['GET', '/API/meta'],
      ];
      for (const [method, target] of blocked) {
        const reply = await call(target, { method, cookie, ...(method === 'GET' || method === 'DELETE' ? {} : { body: {} }) });
        assert.ok(reply.status === 403 || reply.status === 404, `${method} ${target} 应该被挡住，实际 ${reply.status}`);
      }
      assert.equal(calls.length, 0, '被挡住的请求一个都不能进到处理函数');
    });

    it('不是 /api 也不是 /remote 的地址不提供桌面界面：404', async () => {
      const { cookie } = await pairPhone();
      for (const target of ['/index.html', '/assets/main.js', '/selection.html', '/data/remote.json']) {
        assert.equal((await call(target, { cookie })).status, 404, target);
      }
    });

    describe('响应瘦身', () => {
      const big = { items: Array.from({ length: 100 }, (_, index) => ({ id: `item-${index}`, text: '小黑在这里说了很长的一段话。'.repeat(5) })) };

      it('手机口的 JSON 压缩；内容没变回 304', async () => {
        const lean = await openGate({
          handleApi: async (_req, res) => {
            sendJson(res, 200, big);
          },
        }, await mkdtemp(path.join(tmpdir(), 'xh-remote-gate-lean-')));
        await lean.configure({ enabled: true });
        const { code } = lean.createPairing();
        const port = lean.status().port;
        const paired = await call('/remote/pair', { method: 'POST', body: { code, name: '手机' }, port });
        const cookie = String(paired.headers['set-cookie']).split(';')[0]!;

        const reply = await call('/api/sessions', { cookie, port, headers: { 'accept-encoding': 'gzip' } });
        assert.equal(reply.headers['content-encoding'], 'gzip');
        assert.deepEqual(JSON.parse(gunzipSync(reply.raw).toString('utf8')), big);

        const etag = String(reply.headers.etag);
        const again = await call('/api/sessions', { cookie, port, headers: { 'accept-encoding': 'gzip', 'if-none-match': etag } });
        assert.equal(again.status, 304);
        assert.equal(again.raw.length, 0);
      });

      it('事件流不压缩：压缩会攒包，流式输出就卡住了', async () => {
        const lean = await openGate({
          handleApi: async (_req, res) => {
            openEventStream(res);
            writeEvent(res, { text: '你好'.repeat(2000) });
            res.end();
          },
        }, await mkdtemp(path.join(tmpdir(), 'xh-remote-gate-sse-')));
        await lean.configure({ enabled: true });
        const { code } = lean.createPairing();
        const port = lean.status().port;
        const paired = await call('/remote/pair', { method: 'POST', body: { code, name: '手机' }, port });
        const cookie = String(paired.headers['set-cookie']).split(';')[0]!;

        const reply = await call('/api/runs/abc/events', { cookie, port, headers: { 'accept-encoding': 'gzip' } });
        assert.equal(reply.headers['content-encoding'], undefined);
        assert.match(reply.text, /^data: /);
      });
    });
  });

  describe('手机页面的静态文件', () => {
    let webRoot = '';
    let phonePage: RemoteGate;
    let pageUrl = '';

    beforeEach(async () => {
      webRoot = await mkdtemp(path.join(tmpdir(), 'xh-remote-web-'));
      await mkdir(path.join(webRoot, 'assets'), { recursive: true });
      await writeFile(path.join(webRoot, 'mobile.html'), '<!doctype html><title>手机页</title>');
      await writeFile(path.join(webRoot, 'index.html'), '<!doctype html><title>桌面页</title>');
      await writeFile(path.join(webRoot, 'assets', 'mobile-abc123.js'), 'console.log("m")');
      await writeFile(path.join(webRoot, 'assets', 'mobile-abc123.css'), 'body{}');
      await writeFile(path.join(webRoot, 'assets', 'notes.txt'), 'not a web asset');
      await writeFile(path.join(webRoot, 'secret.js'), 'top secret');
      phonePage = await openGate({ webRoot }, await mkdtemp(path.join(tmpdir(), 'xh-remote-gate7-')));
      await phonePage.configure({ enabled: true });
      pageUrl = phonePage.status().url!;
    });

    afterEach(async () => {
      await rm(webRoot, { recursive: true, force: true });
    });

    it('入口页和带哈希的构建产物不用登录就能取；入口页每次重新校验，构建产物长期缓存', async () => {
      for (const target of ['/', '/mobile.html']) {
        const page = await fetch(`${pageUrl}${target}`);
        assert.equal(page.status, 200, target);
        assert.match(page.headers.get('content-type')!, /^text\/html/);
        assert.equal(page.headers.get('cache-control'), 'no-cache');
        assert.match(await page.text(), /手机页/);
        assert.match(page.headers.get('content-security-policy')!, /script-src 'self'/, '和桌面一样的安全头');
      }
      const script = await fetch(`${pageUrl}/assets/mobile-abc123.js`);
      assert.equal(script.status, 200);
      assert.match(script.headers.get('content-type')!, /^text\/javascript/);
      assert.equal(script.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.equal((await fetch(`${pageUrl}/assets/mobile-abc123.css`)).headers.get('content-type'), 'text/css; charset=utf-8');
    });

    it('桌面的入口页、assets 之外的文件、非网页类的文件、带路径穿越的写法，一律不给', async () => {
      const targets = [
        '/index.html',
        '/secret.js',
        '/assets/notes.txt',
        '/assets/missing-000.js',
        '/assets/sub/mobile-abc123.js',
        '/assets/..%2fsecret.js',
        '/assets/%2e%2e/secret.js',
        '/assets/../secret.js',
        '/assets/mobile-abc123.js%00.png',
        '/assets/',
        '/assets',
      ];
      for (const target of targets) {
        const reply = await fetch(`${pageUrl}${target}`);
        assert.ok(reply.status === 401 || reply.status === 404 || reply.status === 400, `${target} 不该给出文件，实际 ${reply.status}`);
        assert.ok(!(await reply.text()).includes('top secret'), target);
      }
    });

    it('只给 GET / HEAD；POST 一个页面地址不会被当成文件', async () => {
      assert.equal((await fetch(`${pageUrl}/`, { method: 'POST', body: '{}' })).status, 401);
      assert.equal((await fetch(`${pageUrl}/`, { method: 'HEAD' })).status, 200);
    });

    it('手机 App 的安装包：文件在就能从 /xiaohei.apk 下载（不用登录，没配对的手机得先装上 App）；状态里给出下载地址', async () => {
      const apkFile = path.join(webRoot, 'xiaohei.apk');
      await writeFile(apkFile, Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]));
      const withApk = await openGate({ webRoot, apkFile }, await mkdtemp(path.join(tmpdir(), 'xh-remote-gate8-')));
      await withApk.configure({ enabled: true });
      const base = withApk.status().url!;
      assert.equal(withApk.status().appUrl, `${base}/xiaohei.apk`);

      const reply = await fetch(`${base}/xiaohei.apk`);
      assert.equal(reply.status, 200);
      assert.equal(reply.headers.get('content-type'), 'application/vnd.android.package-archive');
      assert.match(reply.headers.get('content-disposition')!, /attachment; filename="xiaohei\.apk"/);
      assert.deepEqual([...new Uint8Array(await reply.arrayBuffer())], [0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
      // 只有这一个路径：别的名字、带路径的都不给。
      for (const target of ['/other.apk', '/assets/xiaohei.apk', '/xiaohei.apk/x', '/XIAOHEI.APK']) {
        assert.notEqual((await fetch(`${base}${target}`)).status, 200, target);
      }
    });

    it('没有安装包（没构建过）：/xiaohei.apk 当不存在，状态里的下载地址是空', async () => {
      const without = await openGate(
        { webRoot, apkFile: path.join(webRoot, 'nope.apk') },
        await mkdtemp(path.join(tmpdir(), 'xh-remote-gate9-')),
      );
      await without.configure({ enabled: true });
      assert.equal(without.status().appUrl, null);
      assert.equal((await fetch(`${without.status().url}/xiaohei.apk`)).status, 401);
      assert.equal(phonePage.status().appUrl, null, '没配置安装包路径时同样没有');
    });

    it('构建产物还没有（没有 mobile.html）：`/` 回一句说明，不报错', async () => {
      await rm(path.join(webRoot, 'mobile.html'));
      const reply = await fetch(`${pageUrl}/`);
      assert.equal(reply.status, 200);
      assert.match(await reply.text(), /远程入口已开启/);
    });
  });

  describe('错误不露细节', () => {
    it('处理函数抛了意料之外的错：手机只看到笼统的话，不带路径和堆栈', async () => {
      const exploding = await openGate(
        {
          handleApi: async () => {
            throw new Error('ENOENT: no such file /Users/zhangguodong/secret/path');
          },
        },
        await mkdtemp(path.join(tmpdir(), 'xh-remote-gate6-')),
      );
      await exploding.configure({ enabled: true });
      const { code } = exploding.createPairing();
      const url = exploding.status().url!;
      const paired = await fetch(`${url}/remote/pair`, { method: 'POST', body: JSON.stringify({ code }) });
      const cookie = paired.headers.get('set-cookie')!.split(';')[0]!;

      const warn = console.warn;
      console.warn = () => undefined;
      try {
        const reply = await fetch(`${url}/api/meta`, { headers: { cookie } });
        assert.equal(reply.status, 500);
        const text = await reply.text();
        assert.ok(!text.includes('/Users/'), text);
      } finally {
        console.warn = warn;
      }
    });
  });
});
