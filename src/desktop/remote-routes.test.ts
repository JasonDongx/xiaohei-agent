import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { HttpError, sendJson } from './http-utils.ts';
import { RemoteGate, type Access } from './remote-gate.ts';
import { routeRemoteAdmin } from './remote-routes.ts';

// 直接对着管理接口测，不经过手机口的白名单：白名单是第一道，这里的来路核对是第二道，各自都要管用。
describe('电脑上管理手机远程访问的接口', () => {
  let dir = '';
  let gate: RemoteGate;
  let server: Server;
  let origin = '';
  let access: Access = { kind: 'local' };

  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'xh-remote-routes-'));
    gate = await RemoteGate.open({
      dataDir: dir,
      address: () => '127.0.0.1',
      allowPeer: () => true,
      port: 0,
      reconcileMs: 3_600_000,
      handleApi: async () => undefined,
    });
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      routeRemoteAdmin(req, res, url, gate, access).catch((error: unknown) => {
        sendJson(res, error instanceof HttpError ? error.status : 500, { error: String(error) });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await gate.close();
    await gate.store.idle();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  const call = (method: string, pathname: string, body?: unknown) =>
    fetch(`${origin}${pathname}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('从手机口进来的请求（access 是 remote），每个管理接口都是 403，什么也没改', async () => {
    access = { kind: 'remote', device: { id: 'dev-x', name: '手机' } };
    const all: [string, string, unknown?][] = [
      ['GET', '/api/remote'],
      ['PUT', '/api/remote', { enabled: true }],
      ['POST', '/api/remote/pairing'],
      ['DELETE', '/api/remote/devices/dev-1'],
      ['PUT', '/api/remote/confirm-code', { code: '123456' }],
      ['POST', '/api/remote/unlock'],
    ];
    for (const [method, target, body] of all) {
      assert.equal((await call(method, target, body)).status, 403, `${method} ${target}`);
    }
    assert.equal(gate.status().enabled, false);
    assert.equal(gate.status().confirmCodeSet, false);
  });

  it('本机口：状态、开关、端口', async () => {
    access = { kind: 'local' };
    const status = (await (await call('GET', '/api/remote')).json()) as { remote: { enabled: boolean; port: number } };
    assert.equal(status.remote.enabled, false);

    const on = (await (await call('PUT', '/api/remote', { enabled: true, port: 9123 })).json()) as {
      remote: { enabled: boolean; port: number };
    };
    assert.equal(on.remote.enabled, true);
    assert.equal(gate.store.port, 9123);
  });

  it('开关和端口的参数要对：不是布尔、端口不是 1024 到 65535 的整数都是 400，什么也没改', async () => {
    access = { kind: 'local' };
    for (const body of [{ enabled: 'yes' }, { enabled: 1 }, { port: 80 }, { port: 70000 }, { port: 8788.5 }, { port: '8788' }, { port: null }]) {
      assert.equal((await call('PUT', '/api/remote', body)).status, 400, JSON.stringify(body));
    }
    assert.equal(gate.store.port, 9123);
  });

  it('确认码只收 6 位数字；设了之后状态里是已设置', async () => {
    access = { kind: 'local' };
    for (const code of ['12345', '1234567', 'abcdef', '', 123456, null]) {
      assert.equal((await call('PUT', '/api/remote/confirm-code', { code })).status, 400, String(code));
    }
    assert.equal(gate.status().confirmCodeSet, false);
    assert.equal((await call('PUT', '/api/remote/confirm-code', { code: '123456' })).status, 200);
    assert.equal(gate.status().confirmCodeSet, true);
  });

  it('生成配对码：返回码、地址和过期时间；移除不存在的设备是 404；解锁是 200；不认识的地址是 404', async () => {
    access = { kind: 'local' };
    // 测试里端口固定成 0（系统挑空闲的），开了就一定监听得起来。
    await gate.configure({ enabled: true });
    assert.equal(gate.status().listening, true);
    const pairing = await call('POST', '/api/remote/pairing');
    assert.equal(pairing.status, 201);
    const { pairing: body } = (await pairing.json()) as { pairing: { code: string; pairUrl: string; expiresAt: string } };
    assert.match(body.code, /^[A-Z2-9]{8}$/);
    assert.ok(body.pairUrl.endsWith(`/#pair=${body.code}`));
    assert.ok(Date.parse(body.expiresAt) > Date.now());
    assert.equal((await call('DELETE', '/api/remote/devices/dev-none')).status, 404);
    assert.equal((await call('POST', '/api/remote/unlock')).status, 200);
    assert.equal((await call('GET', '/api/remote/nothing')).status, 404);
    assert.equal((await call('PATCH', '/api/remote')).status, 404);
  });
});
