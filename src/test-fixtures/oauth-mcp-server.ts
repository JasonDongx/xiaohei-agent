// 本机假的「要 OAuth 登录的 MCP 服务」，给登录流程的端到端测试用。
// 做的事和真服务一样：没带 token 的请求回 401 并指向受保护资源元数据 → 授权服务器元数据 → 动态注册客户端
// → /authorize（PKCE，直接 302 回调用方的回调地址）→ /token（校验 code_verifier）→ 带 token 的 /mcp 才放行。
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const OAUTH_TOKEN = 'at_test_token';

export type FakeOAuthServer = {
  /** MCP 地址，例如 http://127.0.0.1:PORT/mcp */
  url: string;
  /** 走完登录的次数（/token 成功换出 token）。 */
  logins: () => number;
  /** 带着有效 token 调用过 MCP 的次数。 */
  authorizedCalls: () => number;
  close: () => Promise<void>;
};

const tools = [
  {
    name: 'echo',
    description: '原样返回',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    annotations: { readOnlyHint: true },
  },
];

export async function fakeOAuthMcpServer(): Promise<FakeOAuthServer> {
  let origin = '';
  let logins = 0;
  let authorizedCalls = 0;
  /** code → 授权时给的 code_challenge */
  const codes = new Map<string, string>();
  let server: Server;

  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const readBody = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  };

  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', origin);
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      return json(res, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
    }
    if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
      return json(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    }
    if (url.pathname === '/register' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req)) as { redirect_uris?: string[]; client_name?: string };
      return json(res, 201, { client_id: `client-${randomUUID()}`, redirect_uris: body.redirect_uris ?? [], token_endpoint_auth_method: 'none' });
    }
    if (url.pathname === '/authorize') {
      const redirect = url.searchParams.get('redirect_uri');
      const challenge = url.searchParams.get('code_challenge');
      if (!redirect || !challenge) return json(res, 400, { error: 'invalid_request' });
      const code = `code-${randomUUID()}`;
      codes.set(code, challenge);
      const back = new URL(redirect);
      back.searchParams.set('code', code);
      const state = url.searchParams.get('state');
      if (state) back.searchParams.set('state', state);
      back.searchParams.set('iss', origin);
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      const challenge = codes.get(form.get('code') ?? '');
      const verifier = form.get('code_verifier') ?? '';
      const expected = createHash('sha256').update(verifier).digest('base64url');
      if (form.get('grant_type') !== 'authorization_code' || !challenge || challenge !== expected) {
        return json(res, 400, { error: 'invalid_grant' });
      }
      codes.delete(form.get('code') ?? '');
      logins += 1;
      return json(res, 200, { access_token: OAUTH_TOKEN, token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt_test' });
    }
    if (url.pathname === '/mcp') {
      if (req.headers.authorization !== `Bearer ${OAUTH_TOKEN}`) {
        return json(res, 401, { error: 'unauthorized' }, { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` });
      }
      if (req.method !== 'POST') {
        res.writeHead(405);
        return res.end();
      }
      authorizedCalls += 1;
      const message = JSON.parse(await readBody(req)) as { id?: number; method: string; params?: { protocolVersion?: string; name?: string; arguments?: { text?: string } } };
      if (message.id === undefined) {
        res.writeHead(202);
        return res.end();
      }
      const reply = (result: unknown) => json(res, 200, { jsonrpc: '2.0', id: message.id, result }, message.method === 'initialize' ? { 'mcp-session-id': 'sess-1' } : {});
      if (message.method === 'initialize') {
        return reply({ protocolVersion: message.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-oauth', version: '0.0.0' } });
      }
      if (message.method === 'tools/list') return reply({ tools });
      if (message.method === 'tools/call') return reply({ content: [{ type: 'text', text: `echo:${message.params?.arguments?.text ?? ''}` }] });
      return json(res, 200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } });
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `${origin}/mcp`,
    logins: () => logins,
    authorizedCalls: () => authorizedCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
