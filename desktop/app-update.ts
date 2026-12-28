// 应用内检查更新：从本地仓库拉最新代码、重新构建并打包，退出后由独立进程替换安装包再重启
// （macOS 换 /Applications/小黑.app，Windows 换当前 Xiaohei.exe 所在的目录）。
// 不 import electron：路径和平台信息都从外面传，方便单测；git、npm、node 都走子进程。
import { execFile, spawn } from 'node:child_process';
import { constants as fsConstants, readdirSync, readFileSync } from 'node:fs';
import { access, appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { automaticVersion } from '../src/desktop/app-version.ts';
import { appUpdateSignature } from '../src/desktop/app-update-state.ts';
import { computeWorktreeHash } from '../src/desktop/worktree-hash.ts';
import type {
  AppUpdateCheck,
  AppUpdateCommit,
  AppUpdateLastResult,
  AppUpdatePrepareResult,
  AppUpdateProgress,
  AppUpdateView,
} from '../src/desktop/protocol.ts';

const execFileAsync = promisify(execFile);

/** 打包好的小黑在 macOS 固定装在这（和 scripts/pack-mac.ts 的 installPath 一致）。 */
export const INSTALL_PATH = '/Applications/小黑.app';
/** 安装时核对目标应用的 Bundle ID，防误删同名的别的应用。 */
export const BUNDLE_ID = 'local.xiaohei.desktop';
/** 输出最多留这么多字符，超了只留尾部；报错时给用户看的也是这一段。 */
const OUTPUT_LIMIT = 16_000;

/** 本机代理端口经常变（端口实测顺序），都不通时退回直连。 */
const COMMON_PROXIES = [
  'http://127.0.0.1:9697',
  'http://127.0.0.1:7897',
  'http://127.0.0.1:4633',
  'http://127.0.0.1:13878',
  'http://127.0.0.1:7890',
  'http://127.0.0.1:10809',
];
const PROBE_TIMEOUT_MS = 10_000;

/** 要替换的安装位置：macOS 是 /Applications/小黑.app，Windows 是当前运行的 Xiaohei.exe 所在目录。 */
export function defaultInstallPath(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? path.dirname(process.execPath) : INSTALL_PATH;
}

/** 打包版不猜仓库位置：没设置过就留空，由用户在设置里手动选。 */
export function defaultRepoPath(): string {
  return '';
}

export type RunResult = { stdout: string; stderr: string };

export type RunOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

export type RunCommand = (command: string, args: string[], options: RunOptions) => Promise<RunResult>;

/** 跑一个外部命令，收 stdout/stderr（只留尾部）。退出码非 0 或超时都 reject，错误里带最后几行输出。 */
/** 取环境变量：Windows 上 PATH / Path 大小写不敏感，先按原名找，找不到再忽略大小写找。 */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (typeof direct === 'string') return direct;
  const wanted = name.toLowerCase();
  const hit = Object.keys(env).find((key) => key.toLowerCase() === wanted);
  return hit ? env[hit] : undefined;
}

export const runProcess: RunCommand = (command, args, options = {}) =>
  new Promise<RunResult>((resolve, reject) => {
    // Windows 上 npm 是 npm.cmd，Node 不能直接 spawn 批处理，得经过 cmd；引号包住路径，防 Program Files 里的空格。
    const batch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
    const child = spawn(batch ? `"${command}"` : command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(batch ? { shell: true } : {}),
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const label = [path.basename(command), ...args].join(' ');
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve({ stdout, stderr });
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = tail(stdout + chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = tail(stderr + chunk.toString('utf8'));
    });
    child.once('error', (error) => finish(new Error(`执行 ${path.basename(command)} 失败：${error.message}`)));
    child.once('close', (code, signal) => {
      if (code === 0) {
        finish();
        return;
      }
      const output = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n');
      const reason = signal ? `被信号 ${signal} 终止` : `退出码 ${code}`;
      finish(new Error(`${label} 失败（${reason}）${output ? `\n${tail(output, 1200)}` : ''}`));
    });
    if (options.timeoutMs) {
      const limit = options.timeoutMs;
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(new Error(`${label} 超时（${Math.round(limit / 1000)} 秒）`));
      }, limit);
    }
  });

export type NodeTools = { binDir: string; node: string; npm: string };

/**
 * 可以去找 node/npm 的目录，按优先级排。
 * 从 Finder 启动的小黑 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin，找不到 nvm 里的 node，只能自己找。
 */
export function candidateNodeBinDirs(
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const dirs: string[] = [];
  const delimiter = platform === 'win32' ? path.win32.delimiter : path.delimiter;
  for (const dir of (envValue(env, 'PATH') ?? '').split(delimiter)) {
    if (dir) dirs.push(dir);
  }
  if (platform === 'win32') {
    // Windows：官方安装包装在 Program Files\nodejs，Volta 的 shim 在 LocalAppData，nvm-windows 的软链接看 NVM_SYMLINK。
    const winJoin = path.win32.join;
    const programFiles = envValue(env, 'ProgramFiles') ?? 'C:\\Program Files';
    dirs.push(winJoin(programFiles, 'nodejs'));
    const programFilesX86 = envValue(env, 'ProgramFiles(x86)');
    if (programFilesX86) dirs.push(winJoin(programFilesX86, 'nodejs'));
    const localAppData = envValue(env, 'LOCALAPPDATA');
    if (localAppData) {
      dirs.push(winJoin(localAppData, 'Programs', 'nodejs'));
      dirs.push(winJoin(localAppData, 'Volta', 'bin'));
    }
    const nvmSymlink = envValue(env, 'NVM_SYMLINK');
    if (nvmSymlink) dirs.push(nvmSymlink);
    return [...new Set(dirs)];
  }
  const versionsDir = path.join(home, '.nvm', 'versions', 'node');
  let versions: string[] = [];
  try {
    versions = readdirSync(versionsDir).filter((name) => /^v\d/.test(name));
  } catch {
    versions = [];
  }
  if (versions.length > 0) {
    // 先放 alias/default 指向的版本（比如 24 或 v24.15.0），其余按版本号从新到旧。
    const alias = readFileSync(path.join(home, '.nvm', 'alias', 'default'), 'utf8').trim();
    const wanted = alias
      ? versions.filter((name) => name === alias || name === `v${alias}` || name.startsWith(`v${alias}.`))
      : [];
    const ordered = [
      ...wanted.sort(compareNodeVersions).reverse(),
      ...versions.slice().sort(compareNodeVersions).reverse(),
    ];
    for (const version of new Set(ordered)) dirs.push(path.join(versionsDir, version, 'bin'));
  }
  dirs.push('/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local', 'bin'));
  return [...new Set(dirs)];
}

export function compareNodeVersions(a: string, b: string): number {
  const parse = (value: string) => value.replace(/^v/, '').split('.').map((part) => Number.parseInt(part, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function isExecutable(file: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  return await access(file, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK).then(
    () => true,
    () => false,
  );
}

export async function resolveNodeTools(
  options: { env?: NodeJS.ProcessEnv; home?: string; shellFallback?: boolean; platform?: NodeJS.Platform } = {},
): Promise<NodeTools> {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const nodeName = platform === 'win32' ? 'node.exe' : 'node';
  const npmName = platform === 'win32' ? 'npm.cmd' : 'npm';
  for (const dir of candidateNodeBinDirs(env, home, platform)) {
    const node = path.join(dir, nodeName);
    const npm = path.join(dir, npmName);
    if ((await isExecutable(node, platform)) && (await isExecutable(npm, platform))) return { binDir: dir, node, npm };
  }
  if (options.shellFallback !== false) {
    const found = platform === 'win32' ? await findNodeViaCmd(env) : await findNodeViaLoginShell(env);
    if (found) return found;
  }
  throw new Error('找不到 node 和 npm。确认本机装了 Node（>= 22.19），或把 node 所在目录加到 PATH 后再试。');
}

/** Windows 兜底：让 cmd 自己按 PATH（可能含注册表里的路径）报 node / npm 在哪。 */
async function findNodeViaCmd(env: NodeJS.ProcessEnv): Promise<NodeTools | undefined> {
  try {
    const shell = envValue(env, 'ComSpec') ?? 'cmd.exe';
    const { stdout } = await execFileAsync(shell, ['/d', '/s', '/c', 'where node & where npm'], {
      timeout: 4000,
      env: { ...definedEnv(env), NO_COLOR: '1' },
      windowsHide: true,
    });
    const paths = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => path.isAbsolute(line));
    const node = paths.find((line) => path.basename(line).toLowerCase() === 'node.exe');
    const npm = paths.find((line) => path.basename(line).toLowerCase() === 'npm.cmd');
    if (!node || !npm || path.dirname(node) !== path.dirname(npm)) return undefined;
    return { binDir: path.dirname(node), node, npm };
  } catch {
    return undefined;
  }
}

/** 登录 shell 兜底：node 装在别处时，从 Finder 启动的小黑只能问一遍用户的 shell。 */
async function findNodeViaLoginShell(env: NodeJS.ProcessEnv): Promise<NodeTools | undefined> {
  const shell = envValue(env, 'SHELL');
  const shellPath = shell && path.isAbsolute(shell) ? shell : '/bin/zsh';
  try {
    const { stdout } = await execFileAsync(shellPath, ['-lc', 'command -v node; command -v npm'], {
      timeout: 4000,
      env: { ...definedEnv(env), NO_COLOR: '1' },
    });
    const paths = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => path.isAbsolute(line));
    const node = paths.find((line) => path.basename(line) === 'node');
    const npm = paths.find((line) => path.basename(line) === 'npm');
    if (!node || !npm || path.dirname(node) !== path.dirname(npm)) return undefined;
    return { binDir: path.dirname(node), node, npm };
  } catch {
    return undefined;
  }
}

/** 把找到的 node/npm 目录放到 PATH 最前面：npm 脚本里的 tsx / vite 都要从 PATH 找 node。 */
export function nodeToolsEnv(tools: NodeTools, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const base = definedEnv(env);
  // Windows 上可能是 Path 而不是 PATH：改原来那个键，别留两份。
  const pathKey = Object.keys(base).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  for (const key of Object.keys(base)) {
    if (key !== pathKey && key.toLowerCase() === 'path') delete base[key];
  }
  const fallback = process.platform === 'win32' ? '' : '/usr/bin:/bin:/usr/sbin:/sbin';
  const current = base[pathKey] ?? fallback;
  base[pathKey] = current ? `${tools.binDir}${path.delimiter}${current}` : tools.binDir;
  return {
    ...base,
    NO_COLOR: '1',
  };
}

export function parseAheadBehind(text: string): { ahead: number; behind: number } {
  const [left, right] = text.trim().split(/\s+/);
  const ahead = Number.parseInt(left ?? '', 10);
  const behind = Number.parseInt(right ?? '', 10);
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) throw new Error(`解析 git 提交计数失败：${text.trim()}`);
  return { ahead, behind };
}

export function parseCommitLog(text: string): AppUpdateCommit[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [sha, ...subject] = line.split('\t');
      return { sha: (sha ?? '').trim(), subject: subject.join('\t').trim() };
    })
    .filter((commit) => commit.sha);
}

/** 从 pack-mac.ts --no-install 的输出里找产物路径。 */
export function parseBuiltApp(output: string): string | undefined {
  for (const line of output.split('\n')) {
    const match = /^built-app:\s*(.+)$/.exec(line.trim());
    if (match) return match[1].trim();
  }
  return undefined;
}

type StoredRemoteCheck = {
  repoPath: string;
  upstream: string;
  at: string;
};

type StoredAppUpdate = {
  version: 1;
  repoPath?: string;
  lastUpdate?: AppUpdateLastResult;
  /** 最后一次成功 fetch 的仓库、上游和时间；按自然日限制自动检查，手动检查不受限。 */
  lastRemoteCheck?: StoredRemoteCheck;
  /** 用户关掉左下角更新提示时的那次状态签名；状态变了签名不同，会重新提示。 */
  dismissed?: { signature: string; at?: string };
};

export type AppUpdateServiceOptions = {
  /** 应用数据目录，app-update.json 和日志写在这。 */
  userDataDir: string;
  /** 是不是打包好的应用；只有打包版能替换安装包。 */
  packaged: boolean;
  /** 没设置仓库时的默认路径；打包版默认留空由用户手动选，开发模式用当前目录。 */
  defaultRepoPath?: string;
  /** 要替换的应用路径，默认按平台取（macOS /Applications/小黑.app，Windows 当前 Xiaohei.exe 所在目录）。 */
  installPath?: string;
  /** 当前正在运行的小黑构建时对应的提交号（短号或完整 sha），用来判断本地/远端是否领先运行版本。 */
  runningCommit?: string;
  /** 当前运行构建的自动版本号（build-info.json 里的快照）。 */
  runningVersion?: string;
  /** 当前运行构建是否带未提交改动。 */
  runningDirty?: boolean;
  /** 当前运行构建打包时的工作区改动指纹（build-info.json 里的 worktreeHash）。 */
  runningWorktreeHash?: string;
  /** 当前进程 pid，安装脚本等它退出再替换。 */
  pid?: number;
  /** 跑外部命令，测试时可以换成假的。 */
  run?: RunCommand;
  /** 找 node/npm，测试时可以换成假的。 */
  nodeTools?: () => Promise<NodeTools>;
  now?: () => Date;
};

export class AppUpdateService {
  private readonly userDataDir: string;
  private readonly packaged: boolean;
  private readonly fallbackRepoPath: string;
  readonly installPath: string;
  private readonly runningCommit: string | undefined;
  private readonly runningVersion: string | undefined;
  private readonly runningDirty: boolean | undefined;
  private readonly runningWorktreeHash: string | undefined;
  private readonly pid: number;
  private readonly run: RunCommand;
  private readonly findTools: () => Promise<NodeTools>;
  private readonly now: () => Date;
  private preparing = false;
  private prepared: { builtApp: string; commit: string; repo: string; version?: string } | undefined;
  private networkEnv: Record<string, string> | undefined;
  private networkPromise: Promise<Record<string, string>> | undefined;
  /** 同一个仓库的并发 fetch 共用一次，避免启动检查和手动检查撞在一起。 */
  private remoteFetch: { key: string; promise: Promise<StoredRemoteCheck> } | undefined;
  /** StrictMode 或窗口重建同时发起每日检查时，共用同一轮（包括最前面的本地 git 读取）。 */
  private dailyCheck: Promise<AppUpdateCheck> | undefined;

  constructor(options: AppUpdateServiceOptions) {
    this.userDataDir = options.userDataDir;
    this.packaged = options.packaged;
    this.fallbackRepoPath = options.defaultRepoPath ?? defaultRepoPath();
    this.installPath = options.installPath ?? defaultInstallPath();
    this.runningCommit = options.runningCommit?.trim() || undefined;
    this.runningVersion = options.runningVersion?.trim() || undefined;
    this.runningDirty = options.runningDirty;
    this.runningWorktreeHash = options.runningWorktreeHash?.trim() || undefined;
    this.pid = options.pid ?? process.pid;
    this.run = options.run ?? runProcess;
    this.findTools = options.nodeTools ?? (() => resolveNodeTools());
    this.now = options.now ?? (() => new Date());
  }

  async view(): Promise<AppUpdateView> {
    const stored = await this.loadStored();
    const repoPath = stored.repoPath ?? this.fallbackRepoPath;
    const inspected = await inspectRepo(repoPath);
    const shortRunning = this.runningCommit ? this.runningCommit.slice(0, 7) : undefined;
    const base: AppUpdateView = {
      packaged: this.packaged,
      repoPath,
      defaultRepoPath: this.fallbackRepoPath,
      repoValid: !('error' in inspected),
      installPath: this.installPath,
      ...(shortRunning ? { appCommit: shortRunning } : {}),
      ...(this.runningVersion ? { appVersion: this.runningVersion } : {}),
      ...(this.runningDirty !== undefined ? { appDirty: this.runningDirty } : {}),
      ...(stored.lastUpdate ? { lastUpdate: stored.lastUpdate } : {}),
    };
    if ('error' in inspected) return { ...base, repoProblem: inspected.error };
    const branch = await this.gitOptional(inspected.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const head = await this.gitOptional(inspected.repoPath, ['rev-parse', '--short', 'HEAD']);
    const fullHead = await this.gitOptional(inspected.repoPath, ['rev-parse', 'HEAD']);
    const status = await this.gitOptional(inspected.repoPath, ['status', '--porcelain']);
    const dirtyFiles = status ? status.split('\n').filter((line) => line.trim()).length : 0;
    const dirty = dirtyFiles > 0;
    const worktreeHash = dirty ? await this.currentWorktreeHash(inspected.repoPath) : undefined;
    const appInfo = fullHead ? await this.inspectAppCommit(inspected.repoPath, fullHead, undefined, worktreeHash) : {};
    return {
      ...base,
      repoPath: inspected.repoPath,
      ...(branch ? { branch } : {}),
      ...(head ? { head } : {}),
      ...(status !== undefined ? { dirty, dirtyFiles } : {}),
      ...(worktreeHash ? { worktreeHash } : {}),
      ...appInfo,
    };
  }

  async setRepo(input: string): Promise<AppUpdateView> {
    const trimmed = typeof input === 'string' ? input.trim() : '';
    if (!trimmed) throw new Error('仓库路径不能为空');
    const inspected = await inspectRepo(trimmed);
    if ('error' in inspected) throw new Error(inspected.error);
    const stored = await this.loadStored();
    await this.saveStored({
      ...stored,
      repoPath: inspected.repoPath,
      ...(stored.lastRemoteCheck?.repoPath === inspected.repoPath ? {} : { lastRemoteCheck: undefined }),
    });
    return await this.view();
  }

  /** 设置页进入时只重算本地与已有远端引用，不访问网络。 */
  async checkLocal(): Promise<AppUpdateCheck> {
    return await this.check({ remote: 'never' });
  }

  /** 记住用户关掉的这次更新提示；状态变了签名不同，会重新提示。 */
  async dismiss(signature: string): Promise<void> {
    const trimmed = typeof signature === 'string' ? signature.trim() : '';
    if (!trimmed) throw new Error('缺少更新状态，先重新检查一次');
    const stored = await this.loadStored();
    await this.saveStored({ ...stored, dismissed: { signature: trimmed, at: this.now().toISOString() } });
  }

  /** 每个自然日最多自动 fetch 一次；是否拉过看持久化的成功时间，重启不重复。 */
  async checkDaily(): Promise<AppUpdateCheck> {
    if (this.dailyCheck) return await this.dailyCheck;
    const promise = this.check({ remote: 'daily' });
    this.dailyCheck = promise;
    try {
      return await promise;
    } finally {
      if (this.dailyCheck === promise) this.dailyCheck = undefined;
    }
  }

  /**
   * 比对本地、已有远端引用和当前运行版本。默认强制 fetch（手动「检查更新」）；
   * daily 只在今天还没成功拉过时联网，never 完全只读本地。
   */
  async check(options: { remote?: 'always' | 'daily' | 'never' } = {}): Promise<AppUpdateCheck> {
    const remoteMode = options.remote ?? 'always';
    const { repo, stored } = await this.repoOrThrow();
    const branch = (await this.git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    if (!branch || branch === 'HEAD') throw new Error('仓库现在是游离 HEAD 状态，先切到一个分支再检查更新');
    const upstream = await this.upstreamOf(repo, branch);
    const remote = upstream.split('/')[0];
    let remoteCheck =
      stored.lastRemoteCheck?.repoPath === repo && stored.lastRemoteCheck.upstream === upstream
        ? stored.lastRemoteCheck
        : undefined;
    const shouldFetch =
      remoteMode === 'always' ||
      (remoteMode === 'daily' && (!remoteCheck || localDay(new Date(remoteCheck.at)) !== localDay(this.now())));
    if (remote && shouldFetch) remoteCheck = await this.fetchRemote(repo, upstream, remote);
    const head = (await this.git(repo, ['rev-parse', '--short', 'HEAD'])).trim();
    const fullHead = (await this.git(repo, ['rev-parse', 'HEAD'])).trim();
    const { ahead, behind } = parseAheadBehind(
      await this.git(repo, ['rev-list', '--left-right', '--count', 'HEAD...@{u}']),
    );
    const commits =
      behind > 0
        ? parseCommitLog(await this.git(repo, ['log', '--format=%h%x09%s', '-n', '20', 'HEAD..@{u}']))
        : [];
    const status = await this.git(repo, ['status', '--porcelain']);
    const dirtyFiles = status.split('\n').filter((line) => line.trim()).length;
    const dirty = dirtyFiles > 0;
    const worktreeHash = dirty ? await this.currentWorktreeHash(repo) : undefined;
    const appInfo = await this.inspectAppCommit(repo, fullHead, '@{u}', worktreeHash);
    const targetVersion = await this.targetVersion(repo, upstream, ahead, behind);
    const result: Omit<AppUpdateCheck, 'signature' | 'dismissed'> = {
      repoPath: repo,
      branch,
      head,
      upstream,
      behind,
      ahead,
      commits,
      ...appInfo,
      ...(targetVersion ? { targetVersion } : {}),
      dirty,
      dirtyFiles,
      ...(worktreeHash ? { worktreeHash } : {}),
      checkedAt: this.now().toISOString(),
      ...(remoteCheck ? { remoteCheckedAt: remoteCheck.at } : {}),
    };
    const signature = appUpdateSignature(result);
    const dismissed = stored.dismissed?.signature === signature;
    return { ...result, signature, ...(dismissed ? { dismissed: true } : {}) };
  }

  /** 按这次检查的目标估算自动版本：落后远端时按变基后的提交数，否则按本地 HEAD。 */
  private async targetVersion(
    repo: string,
    upstream: string,
    ahead: number,
    behind: number,
  ): Promise<string | undefined> {
    const localBase = await packageVersion(path.join(repo, 'package.json'));
    if (behind <= 0) {
      const count = parseCommitCount(await this.gitOptional(repo, ['rev-list', '--count', 'HEAD']));
      return localBase && count !== undefined ? automaticVersion(localBase, count) : undefined;
    }
    const upstreamText = await this.gitOptional(repo, ['show', `${upstream}:package.json`]);
    const upstreamBase = parsePackageVersion(upstreamText) ?? localBase;
    const upstreamCount = parseCommitCount(await this.gitOptional(repo, ['rev-list', '--count', upstream]));
    return upstreamBase && upstreamCount !== undefined
      ? automaticVersion(upstreamBase, upstreamCount + ahead)
      : undefined;
  }

  /** 成功 fetch 后才记时间；写记录失败不影响这次展示，但下次启动还会补查。 */
  private async fetchRemote(repo: string, upstream: string, remote: string): Promise<StoredRemoteCheck> {
    const key = `${repo}\0${upstream}`;
    if (this.remoteFetch?.key === key) return await this.remoteFetch.promise;
    const promise = (async (): Promise<StoredRemoteCheck> => {
      await this.ensureNetwork(repo);
      try {
        await this.git(repo, ['fetch', '--prune', remote], 60_000);
      } catch (error) {
        throw new Error(`连不上远端仓库：${errorText(error)}`);
      }
      const checked = { repoPath: repo, upstream, at: this.now().toISOString() };
      try {
        const stored = await this.loadStored();
        await this.saveStored({ ...stored, lastRemoteCheck: checked });
      } catch (error) {
        await this.log(`记录远端检查时间失败：${errorText(error)}`);
      }
      return checked;
    })();
    this.remoteFetch = { key, promise };
    try {
      return await promise;
    } finally {
      if (this.remoteFetch?.promise === promise) this.remoteFetch = undefined;
    }
  }

  /** 拉最新代码、构建、打包；不安装。安装交给 install()，由独立进程在应用退出后完成。 */
  async prepare(onProgress: (progress: AppUpdateProgress) => void): Promise<AppUpdatePrepareResult> {
    if (!this.packaged) {
      throw new Error('开发模式不走安装包更新；改完代码直接用 npm run desktop 或 npm run desktop:pack 就行');
    }
    if (this.preparing) throw new Error('已经在更新了，等这一轮跑完');
    this.preparing = true;
    const report = (progress: AppUpdateProgress) => {
      try {
        onProgress(progress);
      } catch {
        // 页面可能已经关了，进度推不出去不影响更新
      }
    };
    try {
      const { repo } = await this.repoOrThrow();
      await this.ensureNetwork(repo);
      // npm run 会往上找最近一份 package.json，仓库不对的话连 pull 都不该动它。
      const scriptsBefore = await packageScripts(path.join(repo, 'package.json'));
      if (!scriptsBefore.includes('desktop:build')) {
        throw new Error(`这个仓库不像小黑：${path.join(repo, 'package.json')} 里没有 desktop:build 脚本`);
      }

      const statusBefore = await this.git(repo, ['status', '--porcelain']);
      const dirtyFiles = statusBefore.split('\n').filter((line) => line.trim()).length;
      // 本地没提交的 package.json / lock 改动也要装依赖（stash 恢复后工作区才有）。
      const localDepsChanged =
        dirtyFiles > 0 &&
        (await this.git(repo, ['status', '--porcelain', '--', 'package.json', 'package-lock.json'])).trim() !== '';
      const branch = (await this.git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
      if (!branch || branch === 'HEAD') throw new Error('仓库现在是游离 HEAD 状态，先切到一个分支再更新');
      const upstream = await this.upstreamOf(repo, branch);
      const previousHead = (await this.git(repo, ['rev-parse', 'HEAD'])).trim();

      // 本地有未提交的改动不拦着更新：先暂存（stash）起来，拉完再放回去，
      // 开源用户本地改了点东西也能直接点更新，打包时自己的改动也在。
      let stashed = false;
      if (dirtyFiles > 0) {
        report({ phase: 'stash', state: 'running', detail: `${dirtyFiles} 个未提交的改动` });
        const stashBefore = await this.gitOptional(repo, ['rev-parse', '-q', '--verify', 'refs/stash']);
        try {
          await this.git(
            repo,
            ['stash', 'push', '--include-untracked', '-m', `xiaohei-update ${this.now().toISOString()}`],
            60_000,
          );
        } catch (error) {
          report({ phase: 'stash', state: 'failed', error: errorText(error) });
          throw new Error(`暂存本地改动失败：${errorText(error)}`);
        }
        const stashAfter = await this.gitOptional(repo, ['rev-parse', '-q', '--verify', 'refs/stash']);
        // 真是我们刚存的那条才弹：没有东西可暂存时 stash 不会新建，别把用户之前的 stash 弹了。
        stashed = stashAfter !== undefined && stashAfter !== stashBefore;
        report(
          stashed
            ? { phase: 'stash', state: 'done' }
            : { phase: 'stash', state: 'skipped', detail: '没有可以暂存的改动' },
        );
      }

      // 先按最保守的 --ff-only 拉；拉不动且确实是本地提交和远端分叉，就把本地提交变基到远端后面再拉。
      let rebasedAhead = 0;
      report({ phase: 'pull', state: 'running' });
      try {
        await this.git(repo, ['pull', '--ff-only'], 60_000);
      } catch (ffError) {
        let ahead = 0;
        let behind = 0;
        try {
          const counts = await this.git(repo, ['rev-list', '--left-right', '--count', 'HEAD...@{u}']);
          ({ ahead, behind } = parseAheadBehind(counts));
        } catch {
          // 算不出领先落后就按普通拉取失败处理
        }
        if (!(ahead > 0 && behind > 0)) {
          report({ phase: 'pull', state: 'failed', error: errorText(ffError) });
          // 拉取失败也要把本地改动放回去，别让工作区空着。
          if (stashed) {
            await this.restoreStash(repo, report, '拉取失败，本地改动已恢复').catch(() => undefined);
          }
          throw new Error(`拉取最新代码失败：${errorText(ffError)}`);
        }
        report({
          phase: 'pull',
          state: 'running',
          detail: `把本地 ${ahead} 个提交变基到 ${upstream} 后面`,
        });
        try {
          await this.git(repo, ['pull', '--rebase'], 120_000);
        } catch (rebaseError) {
          report({ phase: 'pull', state: 'failed', error: errorText(rebaseError) });
          if (await this.inRebase(repo)) {
            // rebase 停在中途时不能动 stash，留给用户解决完再手动 pop。
            const conflicts = await this.conflictFiles(repo);
            throw new Error(rebaseConflictMessage(conflicts, stashed));
          }
          if (stashed) {
            await this.restoreStash(repo, report, '拉取失败，本地改动已恢复').catch(() => undefined);
          }
          throw new Error(`拉取最新代码失败：${errorText(rebaseError)}`);
        }
        rebasedAhead = ahead;
      }
      const fullCommit = (await this.git(repo, ['rev-parse', 'HEAD'])).trim();
      const moved =
        Number.parseInt((await this.git(repo, ['rev-list', '--count', `${previousHead}..${fullCommit}`])).trim(), 10) ||
        0;
      // rebase 后 previousHead..fullCommit 会把重放的本地提交也算进去，减掉才是真正拉来的远端提交数。
      const pulled = Math.max(0, moved - rebasedAhead);
      report({
        phase: 'pull',
        state: 'done',
        detail:
          rebasedAhead > 0
            ? `拉取了 ${pulled} 个提交，本地 ${rebasedAhead} 个提交已变基`
            : pulled > 0
              ? `拉取了 ${pulled} 个提交`
              : '远端没有新提交',
      });
      const scripts = await packageScripts(path.join(repo, 'package.json'));
      if (!scripts.includes('desktop:build') || !scripts.includes('desktop:pack:app')) {
        if (stashed) await this.restoreStash(repo, report).catch(() => undefined);
        throw new Error(
          `拉下来的代码里没有 desktop:build 和 desktop:pack:app 脚本（${path.join(repo, 'package.json')}），先确认仓库对不对`,
        );
      }

      if (stashed) await this.restoreStash(repo, report);

      const changedFiles =
        pulled > 0
          ? (await this.git(repo, ['diff', '--name-only', `${previousHead}..${fullCommit}`])).split('\n').filter(Boolean)
          : [];
      // 如果当前运行的小黑落后于本地提交，也检查从运行版本到当前目标代码之间是否改过依赖文件。
      let appDepsChanged = false;
      if (!localDepsChanged && this.runningCommit) {
        const resolvedRunning = await this.gitOptional(repo, ['rev-parse', '--verify', `${this.runningCommit}^{commit}`]);
        if (resolvedRunning && resolvedRunning !== fullCommit) {
          const appChanged = await this.gitOptional(repo, [
            'diff',
            '--name-only',
            resolvedRunning,
            fullCommit,
            '--',
            'package.json',
            'package-lock.json',
          ]);
          appDepsChanged = Boolean(appChanged);
        }
      }
      const depsChanged =
        localDepsChanged ||
        appDepsChanged ||
        changedFiles.some((file) => file === 'package.json' || file === 'package-lock.json');
      const hasModules = await stat(path.join(repo, 'node_modules')).then(
        (info) => info.isDirectory(),
        () => false,
      );
      const tools = await this.findTools();
      const env = nodeToolsEnv(tools);

      if (depsChanged || !hasModules) {
        report({
          phase: 'deps',
          state: 'running',
          detail: depsChanged
            ? localDepsChanged
              ? '本地 package.json 有改动'
              : '依赖有变化'
            : '还没有 node_modules',
        });
        try {
          await this.runLogged(tools.npm, ['install', '--no-audit', '--no-fund'], {
            cwd: repo,
            env,
            timeoutMs: 300_000,
          });
        } catch (error) {
          report({ phase: 'deps', state: 'failed', error: errorText(error) });
          throw new Error(`安装依赖失败：${errorText(error)}`);
        }
        report({ phase: 'deps', state: 'done' });
      } else {
        report({ phase: 'deps', state: 'skipped', detail: 'package.json 没变，跳过' });
      }

      report({ phase: 'build', state: 'running' });
      try {
        await this.runLogged(tools.npm, ['run', 'desktop:build'], { cwd: repo, env, timeoutMs: 300_000 });
      } catch (error) {
        report({ phase: 'build', state: 'failed', error: errorText(error) });
        throw new Error(`构建失败：${errorText(error)}`);
      }
      report({ phase: 'build', state: 'done' });

      report({ phase: 'pack', state: 'running' });
      let builtApp = '';
      try {
        const result = await this.runLogged(tools.npm, ['run', 'desktop:pack:app', '--', '--no-install'], {
          cwd: repo,
          env,
          timeoutMs: 600_000,
        });
        builtApp = parseBuiltApp(result.stdout) ?? parseBuiltApp(result.stderr) ?? '';
      } catch (error) {
        report({ phase: 'pack', state: 'failed', error: errorText(error) });
        throw new Error(`打包失败：${errorText(error)}`);
      }
      if (!builtApp) throw new Error('打包跑完了，但没在输出里找到 built-app 路径');
      const info = await stat(builtApp).catch(() => undefined);
      if (!info?.isDirectory()) throw new Error(`打包产物不存在：${builtApp}`);
      report({ phase: 'pack', state: 'done', detail: path.basename(builtApp) });

      const commit = fullCommit.slice(0, 7);
      const versionBase = await packageVersion(path.join(repo, 'package.json'));
      const versionCount = parseCommitCount(await this.gitOptional(repo, ['rev-list', '--count', 'HEAD']));
      const version =
        versionBase && versionCount !== undefined ? automaticVersion(versionBase, versionCount) : undefined;
      this.prepared = { builtApp, commit, repo, ...(version ? { version } : {}) };
      return { commit, pulled, builtApp, ...(version ? { version } : {}) };
    } catch (error) {
      await this.recordFailure(errorText(error));
      throw error;
    } finally {
      this.preparing = false;
    }
  }

  /** 启动独立的安装进程：它等这个小黑退出，替换安装包，再打开新版本。调用方随后退出应用。 */
  async install(): Promise<void> {
    if (!this.packaged) throw new Error('开发模式下不能安装更新');
    const prepared = this.prepared;
    if (!prepared) throw new Error('还没有准备好的版本，请先点「更新并重启」');
    const script = path.join(prepared.repo, 'scripts', 'install-update.mjs');
    const scriptInfo = await stat(script).catch(() => undefined);
    if (!scriptInfo?.isFile()) throw new Error(`仓库里找不到安装脚本：${script}`);
    const tools = await this.findTools();
    const child = spawn(
      tools.node,
      [
        script,
        '--new-app',
        prepared.builtApp,
        '--install-app',
        this.installPath,
        '--pid',
        String(this.pid),
        '--state-file',
        this.stateFile(),
        '--log',
        this.logFile(),
        '--commit',
        prepared.commit,
        ...(prepared.version ? ['--version', prepared.version] : []),
      ],
      { cwd: prepared.repo, env: nodeToolsEnv(tools), detached: true, stdio: 'ignore', windowsHide: true },
    );
    await new Promise<void>((resolve, reject) => {
      child.once('error', (error) => reject(new Error(`启动安装进程失败：${error.message}`)));
      child.once('spawn', () => resolve());
    });
    child.unref();
    await this.log(`等待退出后安装 ${prepared.builtApp} → ${this.installPath}`);
    this.prepared = undefined;
  }

  private async repoOrThrow(): Promise<{ repo: string; stored: StoredAppUpdate }> {
    const stored = await this.loadStored();
    const input = stored.repoPath ?? this.fallbackRepoPath;
    const inspected = await inspectRepo(input);
    if ('error' in inspected) throw new Error(inspected.error);
    return { repo: inspected.repoPath, stored };
  }

  /** 把刚才暂存的本地改动放回去。冲突时保留 stash、告诉用户去终端解决，并停下这次更新。 */
  private async restoreStash(
    repo: string,
    report: (progress: AppUpdateProgress) => void,
    doneDetail = '本地改动已恢复',
  ): Promise<void> {
    report({ phase: 'restore', state: 'running' });
    try {
      await this.git(repo, ['stash', 'pop'], 60_000);
      report({ phase: 'restore', state: 'done', detail: doneDetail });
    } catch (error) {
      const conflicts = await this.conflictFiles(repo);
      const where = conflicts.length > 0 ? `冲突文件：${conflicts.join('、')}` : errorText(error);
      report({ phase: 'restore', state: 'failed', error: where });
      throw new Error(
        `本地改动和上游更新冲突了（${where}）。上游代码已经拉下来，本地改动在 git stash 里还留着一份；` +
          '去终端把冲突解决掉（git status 会列出来），再回来点更新。',
      );
    }
  }

  private async conflictFiles(repo: string): Promise<string[]> {
    try {
      const output = await this.git(repo, ['diff', '--name-only', '--diff-filter=U']);
      return output
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /** git 是不是正停在 rebase 半路（变基冲突了，要用户去终端收尾）。 */
  private async inRebase(repo: string): Promise<boolean> {
    try {
      const gitDir = (await this.git(repo, ['rev-parse', '--absolute-git-dir'])).trim();
      const rebaseMerge = await stat(path.join(gitDir, 'rebase-merge')).catch(() => undefined);
      const rebaseApply = await stat(path.join(gitDir, 'rebase-apply')).catch(() => undefined);
      return Boolean(rebaseMerge || rebaseApply);
    } catch {
      return false;
    }
  }

  private async upstreamOf(repo: string, branch: string): Promise<string> {
    try {
      const value = (
        await this.git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
      ).trim();
      if (value) return value;
    } catch {
      // 下面统一给出更清楚的提示
    }
    throw new Error(`当前分支 ${branch} 没有关联远端分支，先在终端 git push -u 绑定一下`);
  }

  /**
   * 对比当前运行的小黑版本（runningCommit）和本地 HEAD / upstream：
   * 本地或远端领先小黑、或不在同一提交线上时，界面都应该明确提示可以更新。
   */
  private async inspectAppCommit(
    repo: string,
    fullHead: string,
    upstreamRef?: string,
    worktreeHash?: string,
  ): Promise<{
    appCommit?: string;
    appBehindLocal?: number;
    appBehindUpstream?: number;
    appDiverged?: boolean;
    appCommits?: AppUpdateCommit[];
    appVersion?: string;
    appDirty?: boolean;
    worktreeSameAsBuild?: boolean;
  }> {
    const runningMeta = {
      ...(this.runningVersion ? { appVersion: this.runningVersion } : {}),
      ...(this.runningDirty !== undefined ? { appDirty: this.runningDirty } : {}),
    };
    if (!this.runningCommit) return runningMeta;
    const resolved = await this.gitOptional(repo, ['rev-parse', '--verify', `${this.runningCommit}^{commit}`]);
    if (!resolved) {
      return { ...runningMeta, appCommit: this.runningCommit.slice(0, 7) };
    }
    const appCommit = (await this.gitOptional(repo, ['rev-parse', '--short', resolved])) ?? resolved.slice(0, 7);
    // 运行构建就是当前 HEAD，且工作区指纹和打包时一致：这些改动已经打进运行版本，不算新更新。
    const worktreeSameAsBuild =
      resolved === fullHead && worktreeHash && this.runningWorktreeHash
        ? worktreeHash === this.runningWorktreeHash
        : undefined;
    let appBehindLocal = 0;
    let appDiverged = false;
    let appCommits: AppUpdateCommit[] = [];
    if (resolved !== fullHead) {
      if (await this.isAncestor(repo, resolved, 'HEAD')) {
        const count = await this.gitOptional(repo, ['rev-list', '--count', `${resolved}..HEAD`]);
        appBehindLocal = Number.parseInt(count ?? '', 10) || 0;
        if (appBehindLocal > 0) {
          const logText = await this.gitOptional(repo, [
            'log',
            '--format=%h%x09%s',
            '-n',
            '20',
            `${resolved}..HEAD`,
          ]);
          if (logText) appCommits = parseCommitLog(logText);
        }
      } else {
        appDiverged = true;
      }
    }

    let appBehindUpstream: number | undefined;
    if (upstreamRef) {
      const fullUpstream = await this.gitOptional(repo, ['rev-parse', upstreamRef]);
      if (fullUpstream) {
        if (resolved === fullUpstream) {
          appBehindUpstream = 0;
        } else if (await this.isAncestor(repo, resolved, upstreamRef)) {
          const count = await this.gitOptional(repo, ['rev-list', '--count', `${resolved}..${upstreamRef}`]);
          appBehindUpstream = Number.parseInt(count ?? '', 10) || 0;
        }
      }
    }

    return {
      ...runningMeta,
      appCommit,
      appBehindLocal,
      ...(appBehindUpstream !== undefined ? { appBehindUpstream } : {}),
      appDiverged,
      ...(worktreeSameAsBuild !== undefined ? { worktreeSameAsBuild } : {}),
      ...(appCommits.length > 0 ? { appCommits } : {}),
    };
  }

  /** 当前工作区改动指纹；算不出来时返回 undefined，调用方退化为按 dirty 判断。 */
  private async currentWorktreeHash(repo: string): Promise<string | undefined> {
    try {
      return await computeWorktreeHash(repo, (args) => this.git(repo, args));
    } catch {
      return undefined;
    }
  }

  private async isAncestor(repo: string, ancestor: string, descendant: string): Promise<boolean> {
    try {
      await this.git(repo, ['merge-base', '--is-ancestor', ancestor, descendant], 8000);
      return true;
    } catch {
      return false;
    }
  }

  /** 联网前实测代理通道，结果通过 GIT_CONFIG_* 注入后续所有 git 命令。 */
  private async ensureNetwork(repo: string): Promise<void> {
    if (this.networkEnv) return;
    if (!this.networkPromise) {
      this.networkPromise = detectGitProxy(repo, this.run)
        .then((env) => {
          this.networkEnv = env;
          return env;
        })
        .finally(() => {
          this.networkPromise = undefined;
        });
    }
    await this.networkPromise;
  }

  private gitEnv(): Record<string, string> {
    return { ...definedEnv(), GIT_TERMINAL_PROMPT: '0', ...this.networkEnv };
  }

  private async git(repo: string, args: string[], timeoutMs = 15_000): Promise<string> {
    const { stdout } = await this.run('git', ['-C', repo, ...args], {
      env: this.gitEnv(),
      timeoutMs,
    });
    return stdout;
  }

  private async gitOptional(repo: string, args: string[]): Promise<string | undefined> {
    try {
      const value = (await this.git(repo, args, 8000)).trim();
      return value || undefined;
    } catch {
      return undefined;
    }
  }

  private async runLogged(command: string, args: string[], options: RunOptions): Promise<RunResult> {
    await this.log(`$ ${[command, ...args].join(' ')}${options.cwd ? ` (cwd: ${options.cwd})` : ''}`);
    try {
      const result = await this.run(command, args, options);
      const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
      if (output) await this.log(tail(output, 4000));
      return result;
    } catch (error) {
      await this.log(`✗ ${errorText(error)}`);
      throw error;
    }
  }

  private stateFile(): string {
    return path.join(this.userDataDir, 'app-update.json');
  }

  private logFile(): string {
    return path.join(this.userDataDir, 'app-update.log');
  }

  private async loadStored(): Promise<StoredAppUpdate> {
    try {
      const parsed = JSON.parse(await readFile(this.stateFile(), 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const stored: StoredAppUpdate = { version: 1 };
        if (typeof record.repoPath === 'string' && record.repoPath.trim()) stored.repoPath = record.repoPath.trim();
        const remote = record.lastRemoteCheck;
        if (remote && typeof remote === 'object' && !Array.isArray(remote)) {
          const item = remote as Record<string, unknown>;
          if (
            typeof item.repoPath === 'string' &&
            item.repoPath.trim() &&
            typeof item.upstream === 'string' &&
            item.upstream.trim() &&
            typeof item.at === 'string' &&
            !Number.isNaN(Date.parse(item.at))
          ) {
            stored.lastRemoteCheck = {
              repoPath: item.repoPath.trim(),
              upstream: item.upstream.trim(),
              at: item.at,
            };
          }
        }
        const dismissed = record.dismissed;
        if (dismissed && typeof dismissed === 'object' && !Array.isArray(dismissed)) {
          const item = dismissed as Record<string, unknown>;
          if (typeof item.signature === 'string' && item.signature.trim()) {
            stored.dismissed = {
              signature: item.signature.trim(),
              ...(typeof item.at === 'string' && !Number.isNaN(Date.parse(item.at)) ? { at: item.at } : {}),
            };
          }
        }
        const last = record.lastUpdate;
        if (last && typeof last === 'object' && !Array.isArray(last)) {
          const item = last as Record<string, unknown>;
          if ((item.status === 'installed' || item.status === 'failed') && typeof item.at === 'string') {
            stored.lastUpdate = {
              status: item.status,
              at: item.at,
              ...(typeof item.commit === 'string' ? { commit: item.commit } : {}),
              ...(typeof item.version === 'string' && item.version.trim() ? { version: item.version.trim() } : {}),
              ...(typeof item.message === 'string' ? { message: item.message } : {}),
            };
          }
        }
        return stored;
      }
    } catch {
      // 文件不存在或坏了都当没设置过
    }
    return { version: 1 };
  }

  private async saveStored(value: StoredAppUpdate): Promise<void> {
    await mkdir(this.userDataDir, { recursive: true });
    const temporary = `${this.stateFile()}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await rename(temporary, this.stateFile());
  }

  private async recordFailure(message: string): Promise<void> {
    const stored = await this.loadStored().catch((): StoredAppUpdate => ({ version: 1 }));
    await this.saveStored({
      ...stored,
      lastUpdate: { status: 'failed', message: tail(message, 500), at: this.now().toISOString() },
    }).catch(() => undefined);
  }

  private async log(line: string): Promise<void> {
    try {
      await mkdir(this.userDataDir, { recursive: true });
      await appendFile(this.logFile(), `[${this.now().toISOString()}] ${line}\n`, 'utf8');
    } catch {
      // 日志写不进去不该拖垮更新
    }
  }
}

type RepoInspection = { repoPath: string } | { error: string };

async function packageVersion(file: string): Promise<string | undefined> {
  try {
    return parsePackageVersion(await readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function parsePackageVersion(text: string | undefined): string | undefined {
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const version = (parsed as Record<string, unknown>).version;
    return typeof version === 'string' && version.trim() ? version.trim() : undefined;
  } catch {
    return undefined;
  }
}

function parseCommitCount(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const value = Number.parseInt(text.trim(), 10);
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** package.json 里 scripts 的名字；读不到、不是对象就当空。 */
async function packageScripts(file: string): Promise<string[]> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const scripts = (parsed as Record<string, unknown>).scripts;
    if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return [];
    return Object.keys(scripts as Record<string, unknown>);
  } catch {
    return [];
  }
}

/** 校验路径：存在、是目录、是 git 仓库（子目录归到仓库根）。 */
async function inspectRepo(input: string): Promise<RepoInspection> {
  const expanded = expandHome(input);
  if (!expanded) return { error: '还没填仓库路径' };
  if (!path.isAbsolute(expanded)) return { error: '仓库路径要写成绝对路径（可以用 ~/…）' };
  const info = await stat(expanded).catch(() => undefined);
  if (!info?.isDirectory()) return { error: `目录不存在：${expanded}` };
  try {
    const { stdout } = await execFileAsync('git', ['-C', expanded, 'rev-parse', '--show-toplevel'], {
      timeout: 8000,
      env: { ...definedEnv(), GIT_TERMINAL_PROMPT: '0' },
    });
    const repoPath = stdout.trim();
    return repoPath ? { repoPath } : { error: `这个目录不是 git 仓库：${expanded}` };
  } catch {
    return { error: `这个目录不是 git 仓库：${expanded}` };
  }
}

function expandHome(input: string): string {
  const trimmed = input.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2));
  return trimmed;
}

/** 用本机时区的自然日判断每日检查，避免 UTC 在午夜前后把两天算反。 */
function localDay(date: Date): string {
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function definedEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

/** 实测代理通道：环境变量 → 常见端口 → 直连，返回注入 git 的 GIT_CONFIG_* 环境。 */
export async function detectGitProxy(
  repo: string,
  run: RunCommand,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string>> {
  const proxies = [
    env.HTTPS_PROXY,
    env.https_proxy,
    env.HTTP_PROXY,
    env.http_proxy,
    ...COMMON_PROXIES,
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  const candidates = [...new Set(proxies.map((value) => value.trim()))];
  candidates.push('');
  const gitEnv = { ...definedEnv(env), GIT_TERMINAL_PROMPT: '0' };
  for (const proxy of candidates) {
    try {
      await run(
        'git',
        ['-C', repo, '-c', `http.proxy=${proxy}`, '-c', `https.proxy=${proxy}`, 'ls-remote', 'origin'],
        { env: gitEnv, timeoutMs: PROBE_TIMEOUT_MS },
      );
      return proxyEnv(proxy);
    } catch {
      // 这个通道不通，试下一个
    }
  }
  return proxyEnv('');
}

/** 用 GIT_CONFIG_* 覆盖环境变量里的代理（空串代表强制直连）。 */
function proxyEnv(proxy: string): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'http.proxy',
    GIT_CONFIG_VALUE_0: proxy,
    GIT_CONFIG_KEY_1: 'https.proxy',
    GIT_CONFIG_VALUE_1: proxy,
  };
}

function tail(text: string, limit = OUTPUT_LIMIT): string {
  return text.length > limit ? text.slice(-limit) : text;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 本地提交变基时冲突了：rebase 停在中途，要用户去终端收尾；未提交的改动还在 stash 里。 */
function rebaseConflictMessage(conflicts: string[], stashed: boolean): string {
  const where = conflicts.length > 0 ? `冲突文件：${conflicts.join('、')}` : 'git status 会列出冲突文件';
  return (
    `本地提交和上游更新冲突了，git rebase 停在中途（${where}）。` +
    '去终端解决冲突后运行 git rebase --continue，或者运行 git rebase --abort 回到更新前；' +
    (stashed ? '你未提交的改动还在 git stash 里，处理完 rebase 后记得 git stash pop。' : '') +
    '处理完再回来点更新。'
  );
}
