import { execFile } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { writeIcoFromPng } from './png-ico.ts';
import { automaticVersion } from '../src/desktop/app-version.ts';
import { computeWorktreeHash } from '../src/desktop/worktree-hash.ts';

const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');
const outDir = path.join(root, 'dist', 'desktop');

await rm(outDir, { recursive: true, force: true });

await build({
  entryPoints: {
    main: path.join(root, 'desktop', 'main.ts'),
    host: path.join(root, 'desktop', 'host.ts'),
    // OCR 服务：utilityProcess 的入口，跑 PP-OCR，不占主进程。
    'ocr-host': path.join(root, 'desktop', 'ocr-host.ts'),
  },
  outdir: outDir,
  bundle: true,
  // host.ts 是个引导壳，靠动态 import 加载 host-main.ts；不开拆包的话重依赖会被提成壳的顶层 import，
  // 「先报 starting 再加载模块」就白做了。
  splitting: true,
  packages: 'external',
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  define: { 'process.env.NODE_ENV': '"production"' },
});

// sandbox 下的 preload 只能是 CommonJS。
for (const name of ['preload', 'selection-preload', 'capture-preload', 'pin-preload']) {
  await build({
    entryPoints: [path.join(root, 'desktop', `${name}.ts`)],
    outfile: path.join(outDir, `${name}.cjs`),
    bundle: true,
    external: ['electron'],
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    sourcemap: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
}

console.log('桌面进程已构建');

// Windows 的图标：exe 资源和窗口/任务栏都用这张多尺寸 ico，跟着 dist 一起进安装包。
// 源图用官网那份 256 的满版图标（logo-app.png 是 mac 的，四周留了透明边距，Windows 上会显小）。
await writeIcoFromPng(path.join(root, 'public', 'site', 'icon.png'), path.join(outDir, 'xiaohei.ico'));

await writeBuildInfo();

async function writeBuildInfo(): Promise<void> {
  const builtAt = new Date().toISOString();
  const git = async (args: string[]): Promise<string | undefined> => {
    try {
      const { stdout } = await execFileAsync('git', ['-C', root, ...args], {
        timeout: 5000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  };
  const gitRaw = async (args: string[]): Promise<string> => {
    const { stdout } = await execFileAsync('git', ['-C', root, ...args], {
      timeout: 5000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout;
  };
  const [commit, commitFull, status, commitCountText] = await Promise.all([
    git(['rev-parse', '--short', 'HEAD']),
    git(['rev-parse', 'HEAD']),
    git(['status', '--porcelain']),
    git(['rev-list', '--count', 'HEAD']),
  ]);
  // 把工作区改动指纹写进构建信息：重启后和当前工作区比对，一致说明改动已经打进这个构建。
  const worktreeHash = status?.trim()
    ? await computeWorktreeHash(root, gitRaw).catch(() => undefined)
    : undefined;
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')) as { version?: string };
  const baseVersion = pkg.version?.trim() || '0.0.0';
  const parsedCount = Number.parseInt(commitCountText ?? '', 10);
  const commitCount = Number.isInteger(parsedCount) && parsedCount >= 0 ? parsedCount : undefined;
  const info = {
    builtAt,
    version: automaticVersion(baseVersion, commitCount),
    baseVersion,
    ...(commitCount !== undefined ? { commitCount } : {}),
    ...(commit ? { commit } : {}),
    ...(commitFull ? { commitFull } : {}),
    ...(status !== undefined ? { dirty: status.length > 0 } : {}),
    ...(worktreeHash ? { worktreeHash } : {}),
  };
  await writeFile(path.join(outDir, 'build-info.json'), `${JSON.stringify(info, null, 2)}\n`, 'utf8');
}
