// 把桌面客户端打包成 小黑.app 并装到 /Applications。用法：npm run desktop:pack（会先跑 desktop:build）。
// 加 --no-install 只打包、不安装（应用内更新会先打包，等小黑退出后再由独立进程替换安装）。
// 本机自用：用钥匙串里的「Xiaohei Local Signing」自签名证书签名（npm run desktop:cert 创建），不做公证。
// 签名身份固定，辅助功能授权和钥匙串访问才能跨版本保留；证书不存在时退回 ad-hoc，每次打包后都要重新授权。
import { execFile } from 'node:child_process';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { packager } from '@electron/packager';
import { APP_NAME, assertBuilt, builtVersion, electronVersion as readElectronVersion, ignoreFilter, releaseDir, root } from './pack-common.ts';

const exec = promisify(execFile);
/** 只打包，不安装到 /Applications：应用内更新（desktop/app-update.ts）靠这个拿产物。 */
const noInstall = process.argv.includes('--no-install');
const BUNDLE_ID = 'local.xiaohei.desktop';
const installPath = path.join('/Applications', `${APP_NAME}.app`);
/** 和 scripts/make-signing-cert.sh 里的证书名一致。 */
const SIGNING_NAME = 'Xiaohei Local Signing';

if (process.platform !== 'darwin') throw new Error('只支持在 macOS 上打包');
await assertBuilt();
const appVersion = await builtVersion();

const electronVersion = await readElectronVersion();
const icon = await makeIcns(path.join(root, 'public', 'logo-app.png'));

const [appDir] = await packager({
  dir: root,
  out: releaseDir,
  name: APP_NAME,
  executableName: 'Xiaohei',
  appBundleId: BUNDLE_ID,
  appCategoryType: 'public.app-category.developer-tools',
  platform: 'darwin',
  arch: process.arch === 'arm64' ? 'arm64' : 'x64',
  electronVersion,
  ...(appVersion ? { appVersion } : {}),
  icon,
  overwrite: true,
  // 不打 asar：Agent Host（UtilityProcess）直接从磁盘读页面文件和原生模块，少一层不确定性。
  asar: false,
  // devDependencies 已经由 shouldIgnore 按 package.json 排掉，不用再让 packager 遍历一遍去 prune。
  prune: false,
  ignore: ignoreFilter(),
  quiet: true,
});
if (!appDir) throw new Error('打包没有产出');
const builtApp = path.join(appDir, `${APP_NAME}.app`);

// packager 会把 CFBundleDisplayName 写成可执行名（Xiaohei），Cmd+Tab 里就显示 "Xiaohei"。
// 改成应用名，切换器和访达里才是「小黑」。
await exec('plutil', [
  '-replace',
  'CFBundleDisplayName',
  '-string',
  APP_NAME,
  path.join(builtApp, 'Contents', 'Info.plist'),
]);

// packager 改了 Info.plist，原来的签名失效；Apple 芯片上未签名的应用无法启动，必须重新签名。
// ad-hoc 签名的 designated requirement 是 cdhash，每次打包都变，系统会把新版本当成没授权过的应用。
// 用固定证书签名后 requirement 变成「identifier + 证书哈希」，重新打包也不变。
const identity = await signingIdentity();
await exec('codesign', ['--force', '--deep', '--sign', identity ?? '-', builtApp]);
await exec('codesign', ['--verify', '--deep', '--strict', builtApp]);
console.log(`已打包：${builtApp}（${identity ? `签名证书 ${SIGNING_NAME}` : 'ad-hoc 签名'}）`);
if (!identity) {
  console.warn(
    `没找到签名证书「${SIGNING_NAME}」，用了 ad-hoc 签名：辅助功能授权会失效，需要在系统设置里删掉「小黑」再重新授权。` +
      `运行一次 npm run desktop:cert 创建证书后就不用每次重新授权。`,
  );
}

if (noInstall) {
  // 应用内更新（desktop/app-update.ts 的 parseBuiltApp）按这一行找打包产物路径。
  console.log(`built-app: ${builtApp}`);
} else {
  await install(builtApp);
  console.log(`已安装：${installPath}`);
}

/**
 * 钥匙串里自签名证书的 SHA-1。按哈希签名，避免同名证书有多个时 codesign 报 ambiguous。
 * 自签名证书不受系统信任（find-identity 标 CSSMERR_TP_NOT_TRUSTED），不影响 codesign 签名和本机 TCC 识别，所以不加 -v。
 */
async function signingIdentity(): Promise<string | undefined> {
  const { stdout } = await exec('security', ['find-identity', '-p', 'codesigning']).catch(() => ({ stdout: '' }));
  const hashes = new Set(
    stdout
      .split('\n')
      .map((line) => line.match(/^\s*\d+\)\s+([0-9A-F]{40})\s+"(.+?)"/))
      .filter((match): match is RegExpMatchArray => Boolean(match) && match![2] === SIGNING_NAME)
      .map((match) => match[1]),
  );
  if (hashes.size > 1) throw new Error(`钥匙串里有 ${hashes.size} 个「${SIGNING_NAME}」证书，删到只剩一个再打包`);
  return [...hashes][0];
}

async function makeIcns(png: string): Promise<string> {
  const iconset = path.join(releaseDir, `${APP_NAME}.iconset`);
  const output = path.join(releaseDir, `${APP_NAME}.icns`);
  await rm(iconset, { recursive: true, force: true });
  await mkdir(iconset, { recursive: true });
  for (const size of [16, 32, 128, 256, 512]) {
    await exec('sips', ['-z', String(size), String(size), png, '--out', path.join(iconset, `icon_${size}x${size}.png`)]);
    await exec('sips', ['-z', String(size * 2), String(size * 2), png, '--out', path.join(iconset, `icon_${size}x${size}@2x.png`)]);
  }
  await exec('iconutil', ['-c', 'icns', iconset, '-o', output]);
  await rm(iconset, { recursive: true, force: true });
  return output;
}

async function install(source: string): Promise<void> {
  // 锚定开头：只认可执行文件本身在这个路径下的进程，命令行参数里碰巧带这个路径的 shell 不算。
  const running = await exec('pgrep', ['-f', `^${installPath}/Contents/`]).then(
    () => true,
    () => false,
  );
  if (running) throw new Error(`小黑正在运行，先退出（⌘Q）再重新执行 npm run desktop:pack`);

  let exists = true;
  try {
    await stat(installPath);
  } catch {
    exists = false;
  }
  if (exists) {
    // 只覆盖自己装过的那个，别误删同名的其他应用。
    const { stdout } = await exec('plutil', ['-extract', 'CFBundleIdentifier', 'raw', path.join(installPath, 'Contents', 'Info.plist')]);
    if (stdout.trim() !== BUNDLE_ID) {
      throw new Error(`${installPath} 不是这个项目装的（CFBundleIdentifier=${stdout.trim()}），没有覆盖`);
    }
    await rm(installPath, { recursive: true, force: true });
  }
  await exec('ditto', [source, installPath]);
}
