import { rm } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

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
