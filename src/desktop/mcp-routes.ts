// /api/mcp/*：设置页的「MCP 服务」小节用。业务都在 McpAdmin，这里只管解析请求。
import type { IncomingMessage, ServerResponse } from 'node:http';
import { quickServerConfig } from '../mcp-config.ts';
import { HttpError, readJson, sendJson } from './http-utils.ts';
import type { McpAdmin } from './mcp-admin.ts';

const SERVER_PATH = /^\/api\/mcp\/servers\/([^/]+)(?:\/(login|logout))?$/;
const MAX_NAME_CHARS = 100;

/** 处理 /api/mcp 开头的请求。路径和方法都对不上时抛 404。 */
export async function routeMcp(req: IncomingMessage, res: ServerResponse, url: URL, admin: McpAdmin): Promise<void> {
  const { pathname } = url;
  const method = req.method ?? 'GET';

  if (pathname === '/api/mcp' && method === 'GET') {
    sendJson(res, 200, await admin.view());
    return;
  }
  if (pathname === '/api/mcp/check' && method === 'POST') {
    sendJson(res, 200, await admin.check());
    return;
  }
  if (pathname === '/api/mcp/import' && method === 'POST') {
    // 粘贴来的 JSON 可能不小，放宽一点。
    const body = await readJson(req, 256_000);
    if (typeof body.text !== 'string' || !body.text.trim()) throw new HttpError(400, '没有粘贴内容');
    sendJson(res, 200, await admin.import(body.text));
    return;
  }

  const match = SERVER_PATH.exec(pathname);
  if (match) {
    const name = decodeName(match[1] ?? '');
    const action = match[2];
    if (!action) {
      if (method === 'PUT') {
        // config 是完整配置；target 是「网址或命令行」，由这里拆成配置（设置页的快速添加用）。
        const body = await readJson(req);
        if (typeof body.target === 'string') {
          if (!body.target.trim()) throw new HttpError(400, '没填网址或命令');
          sendJson(res, 200, await admin.save(name, quickServerConfig(body.target)));
          return;
        }
        sendJson(res, 200, await admin.save(name, body.config));
        return;
      }
      if (method === 'PATCH') {
        const body = await readJson(req);
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是 true 或 false');
        sendJson(res, 200, await admin.patch(name, { enabled: body.enabled }));
        return;
      }
      if (method === 'DELETE') {
        sendJson(res, 200, await admin.remove(name));
        return;
      }
    } else if (action === 'login') {
      if (method === 'POST') {
        sendJson(res, 200, { login: await admin.startLogin(name) });
        return;
      }
      if (method === 'GET') {
        sendJson(res, 200, { login: admin.loginStatus(name) });
        return;
      }
      if (method === 'DELETE') {
        sendJson(res, 200, { login: admin.cancelLogin(name) });
        return;
      }
    } else if (action === 'logout' && method === 'POST') {
      sendJson(res, 200, await admin.logout(name));
      return;
    }
  }
  throw new HttpError(404, '找不到这个接口');
}

function decodeName(raw: string): string {
  let name: string;
  try {
    name = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, '服务名不合法');
  }
  if (!name || name.length > MAX_NAME_CHARS) throw new HttpError(400, '服务名不合法');
  return name;
}
