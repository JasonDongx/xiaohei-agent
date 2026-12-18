import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * 手机远程访问的持久状态：开关、端口、已配对的设备、确认码。存在 `<数据目录>/remote.json`，权限 0600。
 * 设备令牌和确认码都只存哈希：文件泄露也拿不到能直接用的令牌。
 */

export type RemoteDevice = {
  id: string;
  name: string;
  /** 令牌的 sha256（十六进制）。令牌本身只在配对成功时给手机一次，Host 不留。 */
  tokenHash: string;
  createdAt: string;
  lastSeenAt: string;
};

/** 给界面看的设备信息，不含令牌哈希。 */
export type RemoteDeviceView = Pick<RemoteDevice, 'id' | 'name' | 'createdAt' | 'lastSeenAt'>;

type ConfirmRecord = { salt: string; hash: string };

type RemoteFile = {
  version: 1;
  enabled: boolean;
  port: number;
  devices: RemoteDevice[];
  confirm?: ConfirmRecord;
  /** 确认码连续输错的次数，输对了清零。落盘：重启 Host 不能当成解锁。 */
  failures: number;
  /** 输错到上限后锁定，只有在电脑上解锁。 */
  locked: boolean;
};

export const DEFAULT_REMOTE_PORT = 8788;
/** 确认码连续输错几次就锁定。 */
export const MAX_CONFIRM_FAILURES = 5;
/** 最多配对几台设备。 */
export const MAX_DEVICES = 8;
/** 设备多久没来过就作废，要重新配对。 */
export const DEVICE_IDLE_EXPIRY_MS = 60 * 24 * 60 * 60 * 1000;
/** 「最近在线」最多这么久写一次盘，免得每个请求都落盘。 */
const SEEN_WRITE_INTERVAL_MS = 60_000;
const NAME_LIMIT = 40;
const CONFIRM_CODE = /^\d{6}$/;

export type ConfirmCheck =
  | { result: 'ok' }
  | { result: 'unset' }
  | { result: 'locked' }
  /** remaining：还能错几次；用完这次就锁定。 */
  | { result: 'wrong'; remaining: number };

export class RemoteStore {
  readonly #file: string;
  readonly #now: () => number;
  #data: RemoteFile;
  #chain: Promise<void> = Promise.resolve();
  /** 设备最近一次写「最近在线」的时刻。 */
  readonly #seenWritten = new Map<string, number>();

  private constructor(
    private readonly dataDir: string,
    data: RemoteFile,
    now: () => number,
  ) {
    this.#file = path.join(dataDir, 'remote.json');
    this.#data = data;
    this.#now = now;
  }

  static async open(dataDir: string, now: () => number = Date.now): Promise<RemoteStore> {
    const file = path.join(dataDir, 'remote.json');
    let data = emptyFile();
    try {
      data = cleanFile(JSON.parse(await readFile(file, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // 文件坏了：留着给人看，不覆盖。设备要重新配对，确认码要重设。
        await rename(file, path.join(dataDir, 'remote.bad.json')).catch(() => undefined);
        console.warn('[remote] remote.json 读不了，已改名为 remote.bad.json，按没有配置处理');
      }
    }
    return new RemoteStore(dataDir, data, now);
  }

  get enabled(): boolean {
    return this.#data.enabled;
  }

  get port(): number {
    return this.#data.port;
  }

  get confirmCodeSet(): boolean {
    return this.#data.confirm !== undefined;
  }

  get locked(): boolean {
    return this.#data.locked;
  }

  /** 等排队的写盘都落完。测试清理目录前用；正常运行不需要。 */
  idle(): Promise<void> {
    return this.#chain;
  }

  devices(): RemoteDeviceView[] {
    return this.#data.devices.map(({ id, name, createdAt, lastSeenAt }) => ({ id, name, createdAt, lastSeenAt }));
  }

  async setConfig(patch: { enabled?: boolean; port?: number }): Promise<void> {
    await this.#update((data) => {
      if (patch.enabled !== undefined) data.enabled = patch.enabled;
      if (patch.port !== undefined) data.port = patch.port;
    });
  }

  /** 配对成功后登记一台设备。返回的令牌只此一次，调用方交给手机。 */
  async addDevice(name: string): Promise<{ device: RemoteDeviceView; token: string }> {
    const token = randomBytes(32).toString('base64url');
    const stamp = new Date(this.#now()).toISOString();
    const device: RemoteDevice = {
      id: `dev-${randomUUID().replaceAll('-', '').slice(0, 12)}`,
      name: cleanName(name),
      tokenHash: hashToken(token),
      createdAt: stamp,
      lastSeenAt: stamp,
    };
    await this.#update((data) => {
      if (data.devices.length >= MAX_DEVICES) {
        throw new RemoteStoreError('device-limit', `最多配对 ${MAX_DEVICES} 台设备，先在电脑上移除不用的`);
      }
      data.devices.push(device);
    });
    return { device: view(device), token };
  }

  /**
   * 凭令牌认出设备。没见过、被撤销、太久没来都是 undefined。
   * 同步查内存：每个请求都要过这一关，不碰磁盘。「最近在线」顺带更新，隔一阵才落盘。
   */
  authenticate(token: string): RemoteDeviceView | undefined {
    if (!token) return undefined;
    const presented = Buffer.from(hashToken(token));
    const device = this.#data.devices.find((candidate) => {
      const stored = Buffer.from(candidate.tokenHash);
      return stored.length === presented.length && timingSafeEqual(stored, presented);
    });
    if (!device) return undefined;
    const now = this.#now();
    if (now - Date.parse(device.lastSeenAt) > DEVICE_IDLE_EXPIRY_MS) {
      void this.revoke(device.id).catch(() => undefined);
      return undefined;
    }
    device.lastSeenAt = new Date(now).toISOString();
    if (now - (this.#seenWritten.get(device.id) ?? 0) > SEEN_WRITE_INTERVAL_MS) {
      this.#seenWritten.set(device.id, now);
      void this.#update(() => undefined).catch(() => undefined);
    }
    return view(device);
  }

  async revoke(id: string): Promise<boolean> {
    let removed = false;
    await this.#update((data) => {
      const before = data.devices.length;
      data.devices = data.devices.filter((device) => device.id !== id);
      removed = data.devices.length < before;
    });
    this.#seenWritten.delete(id);
    return removed;
  }

  /** 设置确认码，同时清掉错误次数和锁定：能设码的只有电脑上的人。 */
  async setConfirmCode(code: string): Promise<void> {
    if (!CONFIRM_CODE.test(code)) throw new RemoteStoreError('bad-code', '确认码要是 6 位数字');
    const salt = randomBytes(16).toString('hex');
    await this.#update((data) => {
      data.confirm = { salt, hash: hashCode(code, salt) };
      data.failures = 0;
      data.locked = false;
    });
  }

  async unlock(): Promise<void> {
    await this.#update((data) => {
      data.failures = 0;
      data.locked = false;
    });
  }

  /**
   * 核对确认码。输错累计，到上限就锁定（落盘），锁定后输对了也不行，得回电脑解锁。
   * 次数是全局的，不分设备：攻击者换设备也换不来新的机会。
   * 计数在内存里同步完成、磁盘异步跟上：一批并发请求挤进来，每个都在自己那一步同步判断「锁了没有」，
   * 所以最多只会核对 MAX_CONFIRM_FAILURES 次，不会因为前一次的落盘还没完成就多放几个进来。
   */
  async checkConfirmCode(code: string): Promise<ConfirmCheck> {
    const record = this.#data.confirm;
    if (!record) return { result: 'unset' };
    if (this.#data.locked) return { result: 'locked' };
    const wellFormed = CONFIRM_CODE.test(code);
    const expected = Buffer.from(record.hash, 'hex');
    // 格式不对的输入也走一遍哈希，耗时和格式对的差不多。
    const given = Buffer.from(hashCode(wellFormed ? code : '000000', record.salt), 'hex');
    if (wellFormed && expected.length === given.length && timingSafeEqual(expected, given)) {
      if (this.#data.failures > 0) {
        this.#data.failures = 0;
        await this.#flush();
      }
      return { result: 'ok' };
    }
    this.#data.failures += 1;
    if (this.#data.failures >= MAX_CONFIRM_FAILURES) this.#data.locked = true;
    const outcome: ConfirmCheck = this.#data.locked
      ? { result: 'locked' }
      : { result: 'wrong', remaining: MAX_CONFIRM_FAILURES - this.#data.failures };
    await this.#flush();
    return outcome;
  }

  /**
   * 改内存里的数据，马上生效（同步），再排队落盘。改动函数抛错就整个回滚、不落盘。
   * 状态判断和修改都在同一个同步段里，并发的请求不会互相穿插；磁盘只是慢一点跟上。
   */
  #update(change: (data: RemoteFile) => void): Promise<void> {
    const before = structuredClone(this.#data);
    try {
      change(this.#data);
    } catch (error) {
      this.#data = before;
      return Promise.reject(error);
    }
    return this.#flush();
  }

  /** 把当前内存状态写盘。串行写，后一次写的永远是最新的状态。 */
  #flush(): Promise<void> {
    const run = this.#chain.then(async () => {
      await mkdir(this.dataDir, { recursive: true });
      const temporary = `${this.#file}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(this.#data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, this.#file);
    });
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export class RemoteStoreError extends Error {
  constructor(
    readonly kind: 'device-limit' | 'bad-code',
    message: string,
  ) {
    super(message);
  }
}

function emptyFile(): RemoteFile {
  return { version: 1, enabled: false, port: DEFAULT_REMOTE_PORT, devices: [], failures: 0, locked: false };
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function hashCode(code: string, salt: string): string {
  return scryptSync(code, Buffer.from(salt, 'hex'), 32).toString('hex');
}

function view(device: RemoteDevice): RemoteDeviceView {
  return { id: device.id, name: device.name, createdAt: device.createdAt, lastSeenAt: device.lastSeenAt };
}

/** 设备名：去掉控制字符、压空白、限长；空的用「手机」。 */
export function cleanName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_LIMIT);
  return name || '手机';
}

/** 读文件时逐项检查：不合格的设备直接丢掉，端口不合法用默认值。手改出来的坏数据不能让令牌校验出岔子。 */
function cleanFile(value: unknown): RemoteFile {
  if (!value || typeof value !== 'object') throw new Error('not an object');
  const record = value as Partial<Record<keyof RemoteFile, unknown>>;
  const devices = Array.isArray(record.devices) ? record.devices : [];
  const clean: RemoteDevice[] = [];
  for (const item of devices) {
    if (!item || typeof item !== 'object') continue;
    const device = item as Partial<Record<keyof RemoteDevice, unknown>>;
    if (
      typeof device.id === 'string' &&
      typeof device.name === 'string' &&
      typeof device.tokenHash === 'string' &&
      /^[0-9a-f]{64}$/.test(device.tokenHash) &&
      typeof device.createdAt === 'string' &&
      typeof device.lastSeenAt === 'string' &&
      Number.isFinite(Date.parse(device.lastSeenAt)) &&
      !clean.some((existing) => existing.id === device.id)
    ) {
      clean.push({
        id: device.id,
        name: cleanName(device.name),
        tokenHash: device.tokenHash,
        createdAt: device.createdAt,
        lastSeenAt: device.lastSeenAt,
      });
    }
  }
  const confirm = record.confirm as Partial<ConfirmRecord> | undefined;
  const validConfirm =
    confirm &&
    typeof confirm.salt === 'string' &&
    /^[0-9a-f]{32}$/.test(confirm.salt) &&
    typeof confirm.hash === 'string' &&
    /^[0-9a-f]{64}$/.test(confirm.hash);
  const port = record.port;
  return {
    version: 1,
    enabled: record.enabled === true,
    port: typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_REMOTE_PORT,
    devices: clean.slice(0, MAX_DEVICES),
    ...(validConfirm ? { confirm: { salt: confirm.salt as string, hash: confirm.hash as string } } : {}),
    failures:
      typeof record.failures === 'number' && Number.isInteger(record.failures) && record.failures >= 0
        ? Math.min(record.failures, MAX_CONFIRM_FAILURES)
        : 0,
    locked: record.locked === true,
  };
}
