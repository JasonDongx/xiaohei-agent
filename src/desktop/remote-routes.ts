import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError, readJson, sendJson } from './http-utils.ts';
import { RemoteStoreError } from './remote-store.ts';
import type { Access, RemoteGate } from './remote-gate.ts';

/**
 * 电脑上管理手机远程访问的接口：开关、配对码、设备列表、确认码、解锁。
 * 只给本机口用：手机口的白名单里没有 /api/remote，这里再核对一次来路，白名单将来被改错也不会让手机自己加设备。
 */
export async function routeRemoteAdmin(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  gate: RemoteGate,
  access: Access,
): Promise<void> {
  if (access.kind !== 'local') throw new HttpError(403, '这个操作只能在电脑上做');
  const method = req.method ?? 'GET';

  if (url.pathname === '/api/remote' && method === 'GET') {
    sendJson(res, 200, { remote: gate.status() });
    return;
  }
  if (url.pathname === '/api/remote' && method === 'PUT') {
    const body = await readJson(req);
    const patch: { enabled?: boolean; port?: number } = {};
    if ('enabled' in body) {
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled 要是 true 或 false');
      patch.enabled = body.enabled;
    }
    if ('port' in body) {
      const port = body.port;
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new HttpError(400, '端口要是 1024 到 65535 之间的整数');
      }
      patch.port = port;
    }
    sendJson(res, 200, { remote: await gate.configure(patch) });
    return;
  }
  if (url.pathname === '/api/remote/pairing' && method === 'POST') {
    sendJson(res, 201, { pairing: gate.createPairing() });
    return;
  }
  const device = url.pathname.match(/^\/api\/remote\/devices\/([A-Za-z0-9_-]+)$/);
  if (device && method === 'DELETE') {
    await gate.revokeDevice(device[1]!);
    sendJson(res, 200, { remote: gate.status() });
    return;
  }
  if (url.pathname === '/api/remote/confirm-code' && method === 'PUT') {
    const body = await readJson(req);
    try {
      await gate.store.setConfirmCode(typeof body.code === 'string' ? body.code : '');
    } catch (error) {
      if (error instanceof RemoteStoreError) throw new HttpError(400, error.message);
      throw error;
    }
    sendJson(res, 200, { remote: gate.status() });
    return;
  }
  if (url.pathname === '/api/remote/unlock' && method === 'POST') {
    await gate.store.unlock();
    sendJson(res, 200, { remote: gate.status() });
    return;
  }
  throw new HttpError(404, '找不到这个地址');
}
