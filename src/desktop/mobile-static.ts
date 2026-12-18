import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { send } from './http-utils.ts';

const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/**
 * 手机口只提供手机页面要的静态文件：入口 mobile.html，和 assets 里带哈希的构建产物。
 * 名字里不许有斜杠，所以走不出 assets 目录；桌面的 index.html 和别的文件手机口都不给。
 */
const ASSET = /^\/assets\/([A-Za-z0-9_.-]+\.(?:js|css|png|svg|ico|woff2?))$/;

/**
 * 手机页面本身不含任何秘密，不用登录就能取：没配对的手机得先看到配对页才配得了对。
 * 带哈希的文件内容永远不变，让浏览器长期缓存：手机经中继的往返有 0.2 秒，第二次打开不该再下载一遍。
 * 返回 true 表示已经回应；false 表示这个地址不是手机页面的文件，调用方继续往下走。
 */
export async function serveMobileApp(
  res: ServerResponse,
  webRoot: string,
  pathname: string,
  /** 手机 App 的安装包（android/ 构建出来的），有就让手机从 /xiaohei.apk 下载。 */
  apkFile?: string,
): Promise<boolean> {
  if (pathname === '/xiaohei.apk') return apkFile ? serveApk(res, apkFile) : false;
  let file: string;
  let cache: string;
  if (pathname === '/' || pathname === '/mobile.html') {
    file = 'mobile.html';
    cache = 'no-cache';
  } else {
    const match = ASSET.exec(pathname);
    if (!match) return false;
    file = `assets/${match[1]}`;
    cache = 'public, max-age=31536000, immutable';
  }
  let body: Buffer;
  try {
    body = await readFile(path.join(webRoot, file));
  } catch {
    return false;
  }
  send(res, 200, body, TYPES[path.extname(file)] ?? 'application/octet-stream', { 'cache-control': cache });
  return true;
}

/**
 * 安装包不含秘密，也得让还没配对的手机下载，所以和页面一样不用登录。
 * 完整性靠安装时的签名校验：换了别的包，签名对不上，覆盖安装会被系统拒绝。
 */
async function serveApk(res: ServerResponse, apkFile: string): Promise<boolean> {
  let body: Buffer;
  try {
    body = await readFile(apkFile);
  } catch {
    return false;
  }
  send(res, 200, body, 'application/vnd.android.package-archive', {
    'cache-control': 'no-cache',
    'content-disposition': 'attachment; filename="xiaohei.apk"',
  });
  return true;
}
