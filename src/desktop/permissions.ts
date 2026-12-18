// 网页权限的口径：Electron 不设权限处理函数时会自动批准所有权限请求（摄像头、麦克风、定位、通知、读剪贴板、读本机字体……）。
// 浏览器卡片和「浏览器」页打开的外部网站一律拒绝；应用自己的页面（主窗口、划词浮窗）只放行白名单里的三个权限。
// 判定写成纯函数方便单测，把 handler 装到 session 上在 desktop/main.ts。

/** 应用自己的页面（主窗口、划词浮窗）用到的权限，别的一个都不放。 */
export const APP_PERMISSIONS: readonly string[] = [
  'notifications', // 窗口不在前台时的系统通知
  'local-fonts', // 设置里读本机字体
  'clipboard-sanitized-write', // 页面里的复制按钮
];

/**
 * 这个权限请求该不该放行：来源得是应用自己的页面（同 hostOrigin、不是 <webview>），权限在白名单里。
 * url 用请求方页面的地址；解析不出 origin 的都算外部（about:blank、data:、file: 的 origin 是 null）。
 */
export function pagePermissionAllowed(permission: string, url: string | undefined, hostOrigin: string, webview: boolean): boolean {
  if (!hostOrigin || webview || !APP_PERMISSIONS.includes(permission)) return false;
  if (!url) return false;
  try {
    const origin = new URL(url).origin;
    return origin !== 'null' && origin === new URL(hostOrigin).origin;
  } catch {
    return false;
  }
}
