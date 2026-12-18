import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { HttpError, readJson, send, sendJson, useLeanTransfer } from './http-utils.ts';
import { serveMobileApp } from './mobile-static.ts';
import type { RemotePairingView, RemoteStatusView } from './protocol.ts';
import { RemoteStore, RemoteStoreError, type RemoteDeviceView } from './remote-store.ts';

/**
 * 手机远程访问的「门」：另开一个监听口，只在 Tailscale 网卡的地址上，只放已配对的手机，只放白名单里的接口。
 *
 * 和桌面界面用的本机口完全分开：本机口的规矩（只认 127.0.0.1、Electron 里的 cookie）一个字没动。
 * 能改权限、改配置、碰文件、管 MCP 的接口都不在白名单里，从这个口进来一律 403，只能在电脑上做。
 */

/** 一个请求是从哪进来的。本机口的请求是 local；手机口的请求带着认出来的设备。 */
export type Access = { kind: 'local' } | { kind: 'remote'; device: Pick<RemoteDeviceView, 'id' | 'name'> };

export const LOCAL_ACCESS: Access = { kind: 'local' };

export type RemoteGateOptions = {
  dataDir: string;
  /** 手机页面的构建产物目录（里面有 mobile.html）。没给或文件不在，`/` 只回一句说明。 */
  webRoot?: string;
  /** 手机 App 的安装包。文件在，手机就能从 /xiaohei.apk 下载。 */
  apkFile?: string;
  /** 把一个已通过检查的 /api/ 请求交给真正的处理函数。 */
  handleApi: (req: IncomingMessage, res: ServerResponse, url: URL, access: Access) => Promise<void>;
  /** 监听哪个地址。默认找 Tailscale 网卡的 100.x；返回 undefined 表示现在没有可监听的地址。测试里换成 127.0.0.1。 */
  address?: () => string | undefined;
  /** 放哪些对端连进来。默认只放 Tailscale 的地址段。测试里放开。 */
  allowPeer?: (ip: string | undefined) => boolean;
  /** 盖掉已存的端口。0 让系统挑一个空闲的（测试用）。 */
  port?: number;
  now?: () => number;
  /** 多久看一次 Tailscale 地址变没变、该不该起或停监听。 */
  reconcileMs?: number;
};

export const DEVICE_COOKIE = 'xiaohei_device';
/** 浏览器 cookie 最长能活 400 天。设备作废由 Host 这边的「多久没来」和撤销决定，不靠 cookie 过期。 */
const COOKIE_MAX_AGE_S = 400 * 24 * 60 * 60;
const PAIRING_TTL_MS = 2 * 60 * 1000;
/** 配对码连续输错几次就先停一阵。 */
const PAIRING_MAX_FAILURES = 5;
const PAIRING_LOCK_MS = 10 * 60 * 1000;
/** 没有 I/O 易混淆的字符（0/O、1/I/L），念出来或抄下来不容易错。 */
const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PAIRING_LENGTH = 8;
const RECONCILE_MS = 10_000;

/**
 * 手机能碰的接口，写死在这里。新增接口默认是电脑专用，要给手机用得在这里显式加一行。
 * 配对、设备、确认码、模式、白名单、MCP、文件、定时任务、绑定仓库这些都不在里面。
 */
const ID = '[A-Za-z0-9_-]+';
const REMOTE_API: readonly (readonly [method: string, path: RegExp])[] = [
  ['GET', /^\/api\/meta$/],
  ['GET', /^\/api\/models$/],
  ['GET', /^\/api\/prefs$/],
  ['GET', /^\/api\/workspaces$/],
  // 命令白名单：能看、能删（删只会让小黑更爱问，方向是安全的）；加只走确认卡片上的「以后都允许」，要确认码。
  ['GET', /^\/api\/approval-rules$/],
  ['DELETE', new RegExp(`^/api/approval-rules/${ID}$`)],
  ['GET', /^\/api\/sessions$/],
  ['POST', /^\/api\/sessions$/],
  ['PATCH', new RegExp(`^/api/sessions/${ID}$`)],
  ['GET', new RegExp(`^/api/sessions/${ID}/messages$`)],
  ['GET', new RegExp(`^/api/sessions/${ID}/images/${ID}/\\d{1,3}$`)],
  ['POST', new RegExp(`^/api/sessions/${ID}/chat$`)],
  ['GET', new RegExp(`^/api/runs/${ID}/events$`)],
  ['GET', new RegExp(`^/api/runs/${ID}/memory$`)],
  ['POST', new RegExp(`^/api/runs/${ID}/(cancel|steer)$`)],
  ['POST', new RegExp(`^/api/runs/${ID}/approvals/${ID}$`)],
];

/** Tailscale 分配的地址都在 100.64.0.0/10。 */
export function isTailnetAddress(ip: string | undefined): boolean {
  if (!ip) return false;
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const match = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(v4);
  if (!match) return false;
  const second = Number(match[2]);
  return Number(match[1]) === 100 && second >= 64 && second <= 127;
}

/** 本机 Tailscale 网卡上的 IPv4 地址。多个时优先 utun / tailscale 开头的网卡。没开 Tailscale 就是 undefined。 */
export function findTailscaleAddress(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string | undefined {
  let fallback: string | undefined;
  for (const [name, list] of Object.entries(interfaces)) {
    for (const item of list ?? []) {
      if (item.family !== 'IPv4' || item.internal || !isTailnetAddress(item.address)) continue;
      if (/^(utun|tailscale)/i.test(name)) return item.address;
      fallback ??= item.address;
    }
  }
  return fallback;
}

/**
 * 一次性配对码。只存在内存里，同一时间只有一个，2 分钟有效，用掉就作废。
 * 输错太多次先整个停一阵：配对码不对是唯一的入口门槛，不能让人无限试。
 */
export class PairingCodes {
  #current: { code: string; expiresAt: number } | undefined;
  #failures = 0;
  #lockedUntil = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** 生成新码，旧的作废。坐在电脑前主动点「添加手机」，也就顺手解开了因输错而起的暂停。 */
  create(): { code: string; expiresAt: number } {
    const bytes = randomBytes(PAIRING_LENGTH);
    let code = '';
    for (const byte of bytes) code += PAIRING_ALPHABET[byte % PAIRING_ALPHABET.length];
    this.#current = { code, expiresAt: this.now() + PAIRING_TTL_MS };
    this.#failures = 0;
    this.#lockedUntil = 0;
    return this.#current;
  }

  consume(input: string): 'ok' | 'invalid' | 'locked' {
    const now = this.now();
    if (now < this.#lockedUntil) return 'locked';
    const current = this.#current;
    const given = Buffer.from(input.toUpperCase().replace(/[\s-]/g, ''));
    const valid =
      current !== undefined &&
      now <= current.expiresAt &&
      given.length === current.code.length &&
      timingSafeEqual(given, Buffer.from(current.code));
    if (valid) {
      this.#current = undefined;
      this.#failures = 0;
      return 'ok';
    }
    // 没有可用的码时的尝试也算：攻击者不知道此刻有没有。
    this.#failures += 1;
    if (this.#failures >= PAIRING_MAX_FAILURES) {
      this.#current = undefined;
      this.#failures = 0;
      this.#lockedUntil = now + PAIRING_LOCK_MS;
      return 'locked';
    }
    return 'invalid';
  }
}

export type RemoteStatus = RemoteStatusView;

type Listening = { server: Server; address: string; port: number };

export class RemoteGate {
  readonly store: RemoteStore;
  readonly pairing: PairingCodes;
  readonly #options: RemoteGateOptions;
  #listening: Listening | undefined;
  #error: string | undefined;
  #timer: NodeJS.Timeout | undefined;
  #serial: Promise<void> = Promise.resolve();
  /** 每台设备现在开着的响应（含事件流）。撤销设备时一并掐掉。 */
  readonly #open = new Map<string, Set<ServerResponse>>();

  private constructor(options: RemoteGateOptions, store: RemoteStore) {
    this.#options = options;
    this.store = store;
    this.pairing = new PairingCodes(options.now);
  }

  static async open(options: RemoteGateOptions): Promise<RemoteGate> {
    const store = await RemoteStore.open(options.dataDir, options.now);
    const gate = new RemoteGate(options, store);
    await gate.reconcile();
    gate.#timer = setInterval(() => void gate.reconcile().catch(() => undefined), options.reconcileMs ?? RECONCILE_MS);
    gate.#timer.unref();
    return gate;
  }

  status(): RemoteStatus {
    const listening = this.#listening;
    return {
      enabled: this.store.enabled,
      port: listening?.port ?? this.#wantedPort(),
      address: this.#currentAddress() ?? null,
      listening: listening !== undefined,
      url: listening ? `http://${listening.address}:${listening.port}` : null,
      appUrl: listening && this.#options.apkFile && existsSync(this.#options.apkFile) ? `http://${listening.address}:${listening.port}/xiaohei.apk` : null,
      error: this.#error ?? null,
      devices: this.store.devices(),
      confirmCodeSet: this.store.confirmCodeSet,
      locked: this.store.locked,
    };
  }

  /** 开关、改端口。立刻按新配置起或停监听。 */
  async configure(patch: { enabled?: boolean; port?: number }): Promise<RemoteStatus> {
    await this.store.setConfig(patch);
    await this.reconcile();
    return this.status();
  }

  /** 生成一个配对码和手机该打开的地址。没在监听时给不出可用的地址，直接说原因。 */
  createPairing(): RemotePairingView {
    const listening = this.#listening;
    if (!listening) {
      throw new HttpError(409, this.store.enabled ? (this.#error ?? '远程访问还没起来') : '远程访问没有开启');
    }
    const { code, expiresAt } = this.pairing.create();
    const url = `http://${listening.address}:${listening.port}`;
    // 配对码放在 # 后面：浏览器不会把它发给服务器，也不进日志和 Referer。
    return { code, expiresAt: new Date(expiresAt).toISOString(), url, pairUrl: `${url}/#pair=${code}` };
  }

  /**
   * 移除一台设备：令牌作废，它开着的连接（含事件流）马上断掉。
   * 设备自己点「退出登录」时，保留正在回这个请求的那条连接，否则连「好了」都回不去。
   */
  async revokeDevice(id: string, keep?: ServerResponse): Promise<void> {
    if (!(await this.store.revoke(id))) throw new HttpError(404, '没有这台设备');
    this.#dropConnections(id, keep);
    console.log(`[remote] 已移除设备 ${id}`);
  }

  async close(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#serial.catch(() => undefined);
    await this.#stop();
  }

  /** 看一眼该不该监听、监听在哪，不一致就改过来。串行执行，开关和定时检查不会撞车。 */
  reconcile(): Promise<void> {
    const run = this.#serial.then(() => this.#reconcileNow());
    this.#serial = run.catch(() => undefined);
    return run;
  }

  #wantedPort(): number {
    return this.#options.port ?? this.store.port;
  }

  #currentAddress(): string | undefined {
    return this.#options.address ? this.#options.address() : findTailscaleAddress();
  }

  async #reconcileNow(): Promise<void> {
    const address = this.store.enabled ? this.#currentAddress() : undefined;
    const port = this.#wantedPort();
    const current = this.#listening;
    if (current && (address !== current.address || (port !== 0 && port !== current.port))) await this.#stop();
    if (!this.#listening && address) await this.#start(address, port);
    if (!this.store.enabled) this.#error = undefined;
    else if (!address) this.#error = '没找到 Tailscale 地址，Tailscale 开着吗？';
    else if (this.#listening) this.#error = undefined;
  }

  async #start(address: string, port: number): Promise<void> {
    const server = createServer((req, res) => {
      void this.#handle(req, res, address).catch((error) => respondError(res, error));
    });
    // 手机和电脑之间走中继时每次握手要多等一个来回，连接留久一点复用。
    server.keepAliveTimeout = 60_000;
    server.maxConnections = 64;
    // 第一道：只放 Tailscale 地址段的对端。绑在 100.x 上不等于只有 Tailscale 能连进来
    // （发往这个地址的包从别的网卡进来，本机也可能收），所以连上就看一眼对端是谁。
    const allowPeer = this.#options.allowPeer ?? isTailnetAddress;
    server.on('connection', (socket) => {
      if (!allowPeer(socket.remoteAddress)) socket.destroy();
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, address, () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const message = code === 'EADDRINUSE' ? `端口 ${port} 被占用了` : `监听失败：${(error as Error).message}`;
      // 每 10 秒会重试一次，同一个原因只说一遍。
      if (this.#error !== message) console.warn(`[remote] ${message}`);
      this.#error = message;
      return;
    }
    // 运行期的 socket 错误不能把 Host 带崩。
    server.on('error', (error) => console.warn(`[remote] 监听出错：${error.message}`));
    this.#listening = { server, address, port: (server.address() as AddressInfo).port };
    console.log(`[remote] 手机远程入口已开启 http://${address}:${this.#listening.port}`);
  }

  async #stop(): Promise<void> {
    const current = this.#listening;
    this.#listening = undefined;
    if (!current) return;
    current.server.closeAllConnections();
    await new Promise<void>((resolve) => current.server.close(() => resolve()));
    this.#open.clear();
    console.log('[remote] 手机远程入口已关闭');
  }

  #dropConnections(deviceId: string, keep?: ServerResponse): void {
    for (const res of this.#open.get(deviceId) ?? []) {
      if (res !== keep) res.destroy();
    }
  }

  async #handle(req: IncomingMessage, res: ServerResponse, address: string): Promise<void> {
    const listening = this.#listening;
    // Host 头必须正好是 http://<这个监听地址>:<端口> 里的那一段。只认 IP 字面量：
    // 用域名访问的请求不放行，DNS 重绑定打不进来。
    if (!listening || req.headers.host !== `${address}:${listening.port}`) throw new HttpError(403, '拒绝未知来源');
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    const method = req.method ?? 'GET';
    const reads = method === 'GET' || method === 'HEAD';
    // 会改东西的请求，浏览器带了 Origin 就必须是自己这个页面。和 SameSite=Strict 的 cookie 互为双保险。
    if (!reads && req.headers.origin !== undefined && req.headers.origin !== `http://${req.headers.host}`) {
      throw new HttpError(403, '拒绝跨站请求');
    }
    // 走中继的手机口：文本类响应压缩，内容没变就回 304。
    useLeanTransfer(req, res);

    // 不用登录就能碰的只有两样：配对（要有配对码）和一句说明。
    if (url.pathname === '/remote/pair' && method === 'POST') {
      await this.#pair(req, res);
      return;
    }
    // 手机页面本身不含秘密，不用登录就能取：没配对的手机得先看到配对页。
    if (reads && this.#options.webRoot && (await serveMobileApp(res, this.#options.webRoot, url.pathname, this.#options.apkFile))) return;
    if (url.pathname === '/' && reads) {
      send(res, 200, '小黑的远程入口已开启。手机界面还在做。', 'text/plain; charset=utf-8');
      return;
    }

    const device = this.#authenticate(req);
    if (!device) throw new HttpError(401, '这台设备还没配对，或者已经被移除');
    this.#track(device.id, res);

    if (url.pathname === '/remote/me' && reads) {
      sendJson(res, 200, {
        device: { id: device.id, name: device.name },
        confirmCodeSet: this.store.confirmCodeSet,
        locked: this.store.locked,
      });
      return;
    }
    if (url.pathname === '/remote/logout' && method === 'POST') {
      await this.revokeDevice(device.id, res);
      res.setHeader('set-cookie', `${DEVICE_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      if (!REMOTE_API.some(([allowed, path]) => allowed === method && path.test(url.pathname))) {
        throw new HttpError(403, '这个操作只能在电脑上做');
      }
      await this.#options.handleApi(req, res, url, { kind: 'remote', device: { id: device.id, name: device.name } });
      return;
    }
    throw new HttpError(404, '找不到这个地址');
  }

  async #pair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req, 2_000);
    const result = this.pairing.consume(typeof body.code === 'string' ? body.code : '');
    if (result === 'locked') throw new HttpError(429, '试得太多了。请在电脑上重新点「添加手机」生成新的配对码');
    if (result !== 'ok') throw new HttpError(403, '配对码不对，或者已经过期');
    let paired;
    try {
      paired = await this.store.addDevice(typeof body.name === 'string' ? body.name : '');
    } catch (error) {
      if (error instanceof RemoteStoreError) throw new HttpError(409, error.message);
      throw error;
    }
    console.log(`[remote] 已配对设备「${paired.device.name}」(${paired.device.id})`);
    res.setHeader(
      'set-cookie',
      `${DEVICE_COOKIE}=${paired.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_MAX_AGE_S}`,
    );
    sendJson(res, 200, { device: { id: paired.device.id, name: paired.device.name } });
  }

  #authenticate(req: IncomingMessage): RemoteDeviceView | undefined {
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (name === DEVICE_COOKIE) return this.store.authenticate(rest.join('='));
    }
    return undefined;
  }

  #track(deviceId: string, res: ServerResponse): void {
    let set = this.#open.get(deviceId);
    if (!set) this.#open.set(deviceId, (set = new Set()));
    set.add(res);
    res.once('close', () => {
      set.delete(res);
      if (set.size === 0 && this.#open.get(deviceId) === set) this.#open.delete(deviceId);
    });
  }
}

function respondError(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  if (error instanceof HttpError) {
    sendJson(res, error.status, { error: error.message });
    return;
  }
  // 手机上不露内部细节（路径、堆栈），详情留在电脑的日志里。
  console.warn(`[remote] 请求处理出错：${error instanceof Error ? error.message : String(error)}`);
  sendJson(res, 500, { error: '服务出错了，详情看电脑上的日志' });
}
