// 把桌面客户端打包成 Windows 版：release/小黑-win32-<arch>/，用法：npm run desktop:pack:win（会先跑 desktop:build）。
// 加 --no-install：只打包给应用内更新用，产物放到 release/update-app/小黑-win32-<arch>/，
// 不碰 release/小黑-win32-<arch>（用户可能正从那儿运行 Xiaohei.exe，Windows 下文件被占用会删不掉）。
// 在 Windows 上直接跑；在 macOS / Linux 上交叉打也可以（改 exe 图标和版本信息用的是纯 JS 的 resedit，不需要 wine），
// 只是打出来要在 Windows 上验证。不签名（自用）：首次运行 SmartScreen 可能提示「未知发布者」，点「仍要运行」即可。
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { packager } from '@electron/packager';
import { APP_NAME, assertBuilt, electronVersion, ignoreFilter, releaseDir, root } from './pack-common.ts';
import { writeIcoFromPng } from './png-ico.ts';

// 默认打 x64（最常见的 Windows 机器）；npm run desktop:pack:win -- --arm64 或 arm64 的 Windows 上按 arm64 打。
const arch = process.argv.includes('--arm64') || (process.platform === 'win32' && process.arch === 'arm64') ? 'arm64' : 'x64';
const noInstall = process.argv.includes('--no-install');

await assertBuilt();
// 应用内更新（--no-install）输出到独立目录：不覆盖 release/小黑-win32-<arch>，避免正在运行时的文件锁。
const outBase = noInstall ? path.join(releaseDir, 'update-app') : releaseDir;
const outDir = path.join(outBase, `${APP_NAME}-win32-${arch}`);
await rm(outDir, { recursive: true, force: true });

const electron = await electronVersion();
const icon = path.join(releaseDir, `${APP_NAME}.ico`);
await mkdir(releaseDir, { recursive: true });
await mkdir(outBase, { recursive: true });
// ICO 最大只能 256×256；public/logo-app.png 是 1024 的，用官网那份 256 的图标来转。
await writeIcoFromPng(path.join(root, 'public', 'site', 'icon.png'), icon);

const [appDir] = await packager({
  dir: root,
  out: outBase,
  name: APP_NAME,
  executableName: 'Xiaohei',
  platform: 'win32',
  arch,
  electronVersion: electron,
  icon,
  overwrite: true,
  // 不打 asar：Agent Host（UtilityProcess）直接从磁盘读页面文件和原生模块，少一层不确定性。
  asar: false,
  // devDependencies 已经由 shouldIgnore 按 package.json 排掉，不用再让 packager 遍历一遍去 prune。
  prune: false,
  ignore: ignoreFilter(),
  quiet: true,
  appCopyright: '小黑',
  win32metadata: {
    FileDescription: '小黑',
    ProductName: '小黑',
  },
});
if (!appDir) throw new Error('打包没有产出');
const exe = path.join(appDir, 'Xiaohei.exe');
try {
  await stat(exe);
} catch {
  throw new Error(`包里没有 XIAOHEI.exe：${exe}`);
}
console.log(`已打包：${appDir}`);
// 应用内更新解析这一行找产物（desktop/app-update.ts 的 parseBuiltApp）。
console.log(`built-app: ${appDir}`);
console.log(`运行 ${exe} 即可（整个目录一起拷走）。`);
