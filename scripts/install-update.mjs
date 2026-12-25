#!/usr/bin/env node
// 安装应用内更新：等小黑退出，把新打好的包装替换到安装位置，再启动它。
// macOS 换 /Applications/小黑.app（先核对 CFBundleIdentifier）；Windows 换 Xiaohei.exe 所在的目录（先确认里面是 Xiaohei.exe）。
// 由主进程以 detached 方式启动，所以不依赖 electron，只用 Node 标准库。
// 用法：
//   node scripts/install-update.mjs --new-app <path> --install-app <path> --pid <pid>
//     --state-file <app-update.json> --log <app-update.log> --commit <sha> [--version <x.y.z>] [--no-open]
// 先在终端里跑 npm run desktop:pack 做的也是同一件事，只是那里在打包脚本里同步安装。
import { execFile, spawn } from 'node:child_process';
import { appendFile, cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** 和 scripts/pack-mac.ts、desktop/app-update.ts 里的保持一致。 */
export const BUNDLE_ID = 'local.xiaohei.desktop';
/** 等旧进程退出的最长时间；退出之后一般一两秒内就退了。 */
const WAIT_EXIT_MS = 30_000;
/** 旧进程退出后再缓一下，让 Chromium 的 Helper 进程也收完尾（Windows 上文件锁放开得晚一点）。 */
const IS_WINDOWS = process.platform === 'win32';
const SETTLE_MS = IS_WINDOWS ? 800 : 400;

export function parseArgs(argv) {
  const args = { open: true };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--no-open') {
      args.open = false;
      continue;
    }
    if (!key.startsWith('--')) continue;
    const name = key.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`参数 ${key} 缺少值`);
    args[name] = value;
    index += 1;
  }
  return args;
}

/** 读 .app 的 Bundle ID，确认要覆盖的确实是小黑。 */
export async function bundleId(appPath) {
  const { stdout } = await exec('/usr/bin/plutil', [
    '-extract',
    'CFBundleIdentifier',
    'raw',
    path.join(appPath, 'Contents', 'Info.plist'),
  ]);
  return stdout.trim();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function waitForExit(pid, log) {
  const deadline = Date.now() + WAIT_EXIT_MS;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) break;
    await delay(150);
  }
  if (isAlive(pid)) {
    await log(`等了 ${Math.round(WAIT_EXIT_MS / 1000)} 秒，小黑（pid ${pid}）还没退出，这次更新取消`);
    return false;
  }
  await delay(SETTLE_MS);
  return true;
}

/** 更新 app-update.json 里的 lastUpdate，保留 repoPath 等其它字段。先写临时文件再改名，不留半截文件。 */
export async function updateState(file, lastUpdate) {
  let data = {};
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
  } catch {
    data = {};
  }
  const next = { ...data, version: 1, lastUpdate };
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await rename(temporary, file);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const required = ['newApp', 'installApp', 'stateFile', 'log', 'commit'];
  for (const name of required) {
    if (!args[name]) throw new Error(`缺少参数 --${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`);
  }
  const stateFile = args.stateFile;
  const logFile = args.log;
  const commit = args.commit;
  const version = typeof args.version === 'string' && args.version.trim() ? args.version.trim() : undefined;
  const log = async (line) => {
    try {
      await mkdir(path.dirname(logFile), { recursive: true });
      await appendFile(logFile, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
    } catch {
      // 日志写不进去不影响安装
    }
  };

  try {
    const newInfo = await stat(args.newApp).catch(() => undefined);
    if (!newInfo?.isDirectory()) throw new Error(`新版本不存在：${args.newApp}`);
    if (IS_WINDOWS) {
      const exe = await stat(path.join(args.newApp, 'Xiaohei.exe')).catch(() => undefined);
      if (!exe?.isFile()) throw new Error(`新版本里没有 Xiaohei.exe：${args.newApp}`);
    }
    const exited = await waitForExit(Number(args.pid), log);
    if (!exited) throw new Error('小黑没有退出，这次更新取消');

    const installPath = args.installApp;
    const existing = await stat(installPath).catch(() => undefined);
    if (existing) {
      if (IS_WINDOWS) {
        // Windows 没有 Bundle ID：核对目录里确实是 Xiaohei.exe，防误删同名目录。
        const exe = await stat(path.join(installPath, 'Xiaohei.exe')).catch(() => undefined);
        if (!exe?.isFile()) {
          throw new Error(`${installPath} 里没有 Xiaohei.exe，不像是小黑装的，没有覆盖`);
        }
      } else {
        const id = await bundleId(installPath).catch(() => '');
        if (id !== BUNDLE_ID) {
          throw new Error(`${installPath} 不是小黑装的（CFBundleIdentifier=${id || '未知'}），没有覆盖`);
        }
      }
    }
    await log(`替换 ${installPath} ← ${args.newApp}`);
    await rm(installPath, { recursive: true, force: true });
    await mkdir(path.dirname(installPath), { recursive: true });
    if (IS_WINDOWS) await cp(args.newApp, installPath, { recursive: true });
    else await exec('/usr/bin/ditto', [args.newApp, installPath]);
    await log('复制完成');

    const installed = await stat(installPath).catch(() => undefined);
    if (!installed?.isDirectory()) throw new Error(`复制后找不到 ${installPath}`);
    await updateState(stateFile, {
      status: 'installed',
      commit,
      ...(version ? { version } : {}),
      at: new Date().toISOString(),
    });

    if (args.open) {
      if (IS_WINDOWS) {
        const child = spawn(path.join(installPath, 'Xiaohei.exe'), [], { detached: true, stdio: 'ignore' });
        child.unref();
      } else {
        await exec('/usr/bin/open', [installPath]);
      }
      await log('已启动新版本');
    } else {
      await log('测试模式：不启动新版本');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await log(`更新失败：${message}`);
    await updateState(stateFile, {
      status: 'failed',
      message,
      commit,
      ...(version ? { version } : {}),
      at: new Date().toISOString(),
    }).catch(
      () => undefined,
    );
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  await main();
}
