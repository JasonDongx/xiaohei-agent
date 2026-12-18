// 设置页的 MCP 管理：读写配置、查连接状态、OAuth 登录和退出登录。
// 状态、登录、退出登录都交给 pi 自带的 `pi mcp list --json / login / logout`：
// 它们是 pi 公开的命令行接口，登录用的 PKCE、客户端注册、token 刷新和 mcp-auth.json 都由它负责，
// 会话里的 MCP 扩展下一问读同一份凭证，不用小黑再实现一遍 OAuth。
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubEnv } from '../agent.ts';
import {
  importMcpServers,
  listMcpServers,
  patchMcpServer,
  removeMcpServer,
  saveMcpServer,
  SERVER_NAME,
  type McpServerSummary,
} from '../mcp-config.ts';
import type { McpContextItem, McpImportResult, McpListView, McpLoginView, McpServerStatus, McpServerView } from './protocol.ts';
import { HttpError } from './http-utils.ts';

/** `pi mcp list` 要真连每个服务，npx 第一次下载包可能很慢；超过这么久就当连不上。 */
const CHECK_TIMEOUT_MS = 90_000;
/** 登录整体时限，和 pi 的默认值（300 秒）一致，再留一点收尾的时间。 */
const LOGIN_TIMEOUT_SECONDS = 300;
/** 点「登录」后等多久：要么拿到授权网址，要么已经登录过 / 失败了。 */
const LOGIN_START_WAIT_MS = 20_000;
const OUTPUT_LIMIT = 200_000;

// ---- 跑 pi 命令行 ----

/** pi CLI 入口。包的 exports 不开放子路径，所以从主入口的位置往旁边找。 */
export function piCliPath(): string {
  const entry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
  return path.join(path.dirname(entry), 'bundle', 'cli.js');
}

export type PiRun = { code: number | null; stdout: string; stderr: string; timedOut: boolean };

type PiProcess = { child: ChildProcess; done: Promise<PiRun> };

/**
 * 起一个 `pi mcp …`。用 Host 自己的可执行文件当 node（Electron 里靠 ELECTRON_RUN_AS_NODE），
 * 环境变量是去掉密钥以后的：pi 在这个进程里连本地服务时，服务拿不到网关 key，和会话里一致。
 * cwd 用没有仓库的空目录：pi 只会读用户级的 mcp.json，不会去看某个仓库里的 .pi/mcp.json。
 */
export function startPi(
  args: string[],
  options: { agentDir: string; cwd: string; timeoutMs: number; onStdout?: (text: string) => void },
): PiProcess {
  const env = { ...scrubEnv(process.env), PI_CODING_AGENT_DIR: options.agentDir, ELECTRON_RUN_AS_NODE: '1', NO_COLOR: '1' };
  const child = spawn(process.execPath, [piCliPath(), 'mcp', ...args], { cwd: options.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (stdout.length < OUTPUT_LIMIT) stdout += chunk;
    options.onStdout?.(chunk);
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    if (stderr.length < OUTPUT_LIMIT) stderr += chunk;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 2000).unref();
  }, options.timeoutMs);
  const done = new Promise<PiRun>((resolve) => {
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}`, timedOut });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
  return { child, done };
}

/** `pi mcp list --json` 的输出里我们要的部分。 */
export function parseListOutput(stdout: string): { servers: Map<string, McpServerStatus>; errors: string[] } {
  const value = JSON.parse(stdout) as { servers?: unknown; errors?: unknown };
  const servers = new Map<string, McpServerStatus>();
  for (const item of Array.isArray(value.servers) ? value.servers : []) {
    if (!item || typeof item !== 'object') continue;
    const record = item as { name?: unknown; state?: unknown; tools?: unknown; error?: unknown };
    if (typeof record.name !== 'string') continue;
    servers.set(record.name, {
      state: typeof record.state === 'string' ? record.state : 'failed',
      tools: Array.isArray(record.tools) ? record.tools.filter((tool): tool is string => typeof tool === 'string') : [],
      ...(typeof record.error === 'string' && record.error ? { error: record.error } : {}),
      checkedAt: new Date().toISOString(),
    });
  }
  const errors = Array.isArray(value.errors) ? value.errors.filter((error): error is string => typeof error === 'string') : [];
  return { servers, errors };
}

/** pi 登录时打印的授权网址。只认 http(s)，别的当没有。 */
export function authorizationUrlIn(text: string): string | undefined {
  const match = /https?:\/\/\S+/.exec(text);
  return match?.[0];
}

/** 工具名里的服务名：pi 把名字里字母、数字、下划线以外的字符都换成 _。 */
export function toolServerName(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, '_');
}

// ---- 管理器 ----

type LoginJob = { child?: ChildProcess; view: McpLoginView };

export class McpAdmin {
  /** 最近一次 `pi mcp list` 的结果；没查过为 null。改配置后只丢掉受影响的那几个。 */
  #status = new Map<string, McpServerStatus>();
  #configErrors: string[] = [];
  #checking: Promise<void> | undefined;
  #logins = new Map<string, LoginJob>();
  /** 每个工作目录最近一问里，各服务实际连上的工具数。只在内存里。 */
  #lastTools = new Map<string, Record<string, number>>();

  constructor(
    private readonly options: {
      agentDir: string;
      /** 没有仓库的空目录，给 pi 命令行当工作目录。 */
      cwd: string;
    },
  ) {}

  /** 配置和已知的状态，立刻返回，不连服务。 */
  async view(): Promise<McpListView> {
    const { servers, file, fileError } = await listMcpServers(this.options.agentDir);
    return {
      servers: servers.map((server) => this.#toView(server)),
      file,
      ...(fileError ? { fileError } : {}),
      configErrors: this.#configErrors,
      checking: this.#checking !== undefined,
    };
  }

  /** 真连一遍所有启用的服务，慢（几秒到几十秒）。同时来多个请求只跑一次。 */
  async check(): Promise<McpListView> {
    if (!this.#checking) {
      this.#checking = this.#runCheck().finally(() => {
        this.#checking = undefined;
      });
    }
    await this.#checking;
    return this.view();
  }

  async #runCheck(): Promise<void> {
    const run = await (await this.#pi(['list', '--json'], CHECK_TIMEOUT_MS)).done;
    // 有服务连不上时退出码是 1 但照样有 JSON；没有 JSON 才是真出错。
    let parsed: ReturnType<typeof parseListOutput>;
    try {
      parsed = parseListOutput(run.stdout);
    } catch {
      const reason = run.timedOut ? `检查超过 ${CHECK_TIMEOUT_MS / 1000} 秒没有结果` : firstLine(run.stderr) || `pi 命令退出码 ${run.code}`;
      throw new HttpError(502, `检查连接失败：${reason}`);
    }
    this.#status = parsed.servers;
    this.#configErrors = parsed.errors;
  }

  async save(name: string, config: unknown): Promise<McpListView> {
    await saveMcpServer(this.options.agentDir, name, config).catch(badRequest);
    this.#configChanged(name);
    return this.view();
  }

  async import(text: string): Promise<{ result: McpImportResult; view: McpListView }> {
    const result = await importMcpServers(this.options.agentDir, text).catch(badRequest);
    for (const name of [...result.added, ...result.replaced]) this.#configChanged(name);
    return { result, view: await this.view() };
  }

  async patch(name: string, patch: { enabled?: boolean }): Promise<McpListView> {
    await patchMcpServer(this.options.agentDir, name, patch).catch(badRequest);
    this.#configChanged(name);
    return this.view();
  }

  /** 删配置，顺手清掉它的 OAuth 凭证（best effort）。 */
  async remove(name: string): Promise<McpListView> {
    this.cancelLogin(name);
    const { servers } = await listMcpServers(this.options.agentDir);
    const target = servers.find((server) => server.name === name);
    if (!target) throw new HttpError(404, `没有叫「${name}」的服务`);
    if (target.kind === 'http' && !target.error) await this.#logoutQuietly(name);
    await removeMcpServer(this.options.agentDir, name).catch(badRequest);
    this.#configChanged(name);
    return this.view();
  }

  /** 配置变了：这个服务的旧状态不作数；之前各目录记的工具数也不再对得上，等下一问重新记。 */
  #configChanged(name: string): void {
    this.#status.delete(name);
    this.#lastTools.clear();
  }

  async #logoutQuietly(name: string): Promise<void> {
    try {
      await (await this.#pi(['logout', name], 15_000)).done;
    } catch {
      // 凭证清不掉不挡着删配置：它只是 mcp-auth.json 里一条用不上的记录。
    }
  }

  // ---- 登录 ----

  /** 开始 OAuth 登录：pi 会在系统浏览器里打开授权页，这里等拿到网址（兜底给界面显示）或有结果再返回。 */
  async startLogin(name: string): Promise<McpLoginView> {
    const existing = this.#logins.get(name);
    if (existing?.view.status === 'waiting') return existing.view;
    const { servers } = await listMcpServers(this.options.agentDir);
    const target = servers.find((server) => server.name === name);
    if (!target) throw new HttpError(404, `没有叫「${name}」的服务`);
    if (target.kind !== 'http') throw new HttpError(400, '只有远程（网址）服务需要登录');
    if (target.error) throw new HttpError(400, `配置有问题，先改好：${target.error}`);
    if (!target.enabled) throw new HttpError(400, '服务是关着的，先打开');

    // 先占住位置再起进程：起进程前有一次 await，期间再来的「登录」请求会在上面直接拿到这一份。
    const job: LoginJob = { view: { status: 'waiting' } };
    this.#logins.set(name, job);
    let started: PiProcess;
    try {
      started = await this.#pi(['login', name, '--timeout', String(LOGIN_TIMEOUT_SECONDS)], (LOGIN_TIMEOUT_SECONDS + 15) * 1000, (chunk) => {
        const url = authorizationUrlIn(chunk);
        if (url && !job.view.url) job.view = { ...job.view, url };
      });
    } catch (error) {
      this.#logins.delete(name);
      throw error;
    }
    job.child = started.child;
    // 起进程这一瞬间用户已经点了取消：别让它继续等。
    if (this.#logins.get(name) !== job) {
      started.child.kill('SIGTERM');
      return { status: 'idle' };
    }
    void started.done.then((run) => {
      // 被「取消」或服务被删时 job 已经换了，不覆盖。
      if (this.#logins.get(name) !== job) return;
      const url = job.view.url;
      if (run.code === 0) {
        job.view = { status: 'done', message: lastLine(run.stdout) };
        this.#status.delete(name);
      } else {
        const reason = run.timedOut ? '等了太久没完成授权' : lastLine(run.stderr) || lastLine(run.stdout) || `退出码 ${run.code}`;
        job.view = { status: 'failed', error: reason, ...(url ? { url } : {}) };
      }
    });

    // 等到有网址、或者已经结束（已登录过、连不上）。
    const deadline = Date.now() + LOGIN_START_WAIT_MS;
    while (job.view.status === 'waiting' && !job.view.url && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return job.view;
  }

  loginStatus(name: string): McpLoginView {
    return this.#logins.get(name)?.view ?? { status: 'idle' };
  }

  cancelLogin(name: string): McpLoginView {
    const job = this.#logins.get(name);
    if (job?.view.status === 'waiting') {
      this.#logins.delete(name);
      job.child?.kill('SIGTERM');
    }
    return { status: 'idle' };
  }

  async logout(name: string): Promise<McpListView> {
    // 名字会作为命令行参数交给 pi，不合法的一律不放过去。
    if (!SERVER_NAME.test(name)) throw new HttpError(400, `名称「${name}」不合法`);
    const { servers } = await listMcpServers(this.options.agentDir);
    if (!servers.some((server) => server.name === name)) throw new HttpError(404, `没有叫「${name}」的服务`);
    this.cancelLogin(name);
    const run = await (await this.#pi(['logout', name], 15_000)).done;
    if (run.code !== 0) throw new HttpError(502, `退出登录失败：${lastLine(run.stderr) || lastLine(run.stdout) || `退出码 ${run.code}`}`);
    this.#status.delete(name);
    this.#logins.delete(name);
    return this.view();
  }

  /** 关应用时别留着等授权的子进程。 */
  close(): void {
    for (const name of [...this.#logins.keys()]) this.cancelLogin(name);
  }

  // ---- 右栏 ----

  /** 一问跑完后记下这个目录里每个服务连上了几个工具。 */
  recordTools(cwd: string, counts: Record<string, number>): void {
    this.#lastTools.set(cwd, counts);
  }

  /** 右栏显示的：启用的服务，加上这个目录最近一问的工具数（还没问过为 null）和已知状态。 */
  async contextItems(cwd: string): Promise<McpContextItem[]> {
    const { servers } = await listMcpServers(this.options.agentDir);
    const counts = this.#lastTools.get(cwd);
    return servers
      .filter((server) => server.enabled && !server.error && server.exposure !== 'hidden')
      .map((server) => ({
        name: server.name,
        kind: server.kind,
        tools: counts ? (counts[toolServerName(server.name)] ?? 0) : null,
        state: this.#status.get(server.name)?.state ?? null,
      }));
  }

  /**
   * 起 pi 命令。工作目录要先建好：spawn 在 cwd 不存在时报的是「命令 ENOENT」，很误导人；
   * 而这个空目录平时第一次提问才建，全新的数据目录里设置页比它先用到。
   */
  async #pi(args: string[], timeoutMs: number, onStdout?: (text: string) => void): Promise<PiProcess> {
    await mkdir(this.options.cwd, { recursive: true });
    return startPi(args, { ...this.options, timeoutMs, ...(onStdout ? { onStdout } : {}) });
  }

  #toView(server: McpServerSummary): McpServerView {
    const status = this.#status.get(server.name) ?? null;
    return { ...server, status, login: this.loginStatus(server.name) };
  }
}

/** 配置层抛的是普通 Error（校验没过、文件坏了），对界面来说是请求有问题。 */
function badRequest(error: unknown): never {
  if (error instanceof HttpError) throw error;
  throw new HttpError(400, error instanceof Error ? error.message : String(error));
}

function lastLine(text: string): string {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.at(-1) ?? '';
}

function firstLine(text: string): string {
  return text.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
}
