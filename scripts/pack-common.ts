// mac / win 打包共用：应用名、要打进包的文件（shouldIgnore）、构建产物检查和图标生成。
import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export const root = path.resolve(import.meta.dirname, '..');
export const releaseDir = path.join(root, 'release');
export const APP_NAME = '小黑';

/** 路径始终用 / 分隔的包名：`/node_modules/@scope/pkg/x.js` → `@scope/pkg`。 */
function packageNameOf(file: string): string {
  const parts = file.slice('/node_modules/'.length).split('/');
  return parts[0]?.startsWith('@') ? `${parts[0]}/${parts[1] ?? ''}` : (parts[0] ?? '');
}

/**
 * 只带运行时需要的：dist/、图标、生产依赖和 package.json。data/、源码、开发依赖一律不进安装包。
 * 开发依赖按 node_modules/.package-lock.json 里的 dev 标记排：直接把 devDependencies 的传递依赖
 * （vite 的 esbuild、packager 的 @electron/*）也排掉，不用让 packager 的 prune 遍历整棵 node_modules。
 */
export function ignoreFilter(): (file: string) => boolean {
  const devPackages = new Set<string>();
  try {
    const lock = JSON.parse(readFileSync(path.join(root, 'node_modules', '.package-lock.json'), 'utf8')) as {
      packages?: Record<string, { dev?: boolean }>;
    };
    for (const [key, value] of Object.entries(lock.packages ?? {})) {
      if (value?.dev && key.startsWith('node_modules/')) devPackages.add(packageNameOf(`/${key}`));
    }
  } catch {
    // 没有 lock 文件（比如手工清过 node_modules）就只按名字排掉 electron 和 .bin。
  }

  return (file: string): boolean => {
    if (!file || file === '/package.json') return false;
    if (file === '/dist' || file.startsWith('/dist/')) return false;
    if (file === '/public' || file === '/public/logo-app.png') return false;
    if (file === '/node_modules') return false;
    if (file.startsWith('/node_modules/')) {
      const rest = file.slice('/node_modules/'.length);
      // 目录本身永远保留，交给下一步判断里面的包；点开头的缓存文件不用带。
      if (rest.startsWith('.') && rest !== '.') return true;
      // 用了自定义 ignore 函数后 packager 不再默认排除 electron，自己补上。
      if (/^electron(-nightly)?(\/|$)/.test(rest)) return true;
      // 被 vite 打进 dist/renderer 的 React 和图标库，运行时用不到（lucide-react 一个就 50MB）。
      if (/^(react|react-dom|scheduler|lucide-react)(\/|$)/.test(rest)) return true;
      return devPackages.has(packageNameOf(file));
    }
    return true;
  };
}

export async function electronVersion(): Promise<string> {
  const text = await readFile(path.join(root, 'node_modules', 'electron', 'package.json'), 'utf8');
  return (JSON.parse(text) as { version: string }).version;
}

export async function assertBuilt(): Promise<void> {
  for (const file of ['dist/desktop/main.js', 'dist/desktop/host.js', 'dist/desktop/xiaohei.ico', 'dist/renderer/index.html']) {
    try {
      await stat(path.join(root, file));
    } catch {
      throw new Error(`缺少 ${file}，请用 npm run desktop:pack（会先构建）`);
    }
  }
}

/** 构建脚本已经自动算好 0.1.<提交数>，写进应用包元数据，app.getVersion() 和访达里看到的都是它。 */
export async function builtVersion(): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path.join(root, 'dist', 'desktop', 'build-info.json'), 'utf8')) as {
      version?: unknown;
    };
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : undefined;
  } catch {
    return undefined;
  }
}
