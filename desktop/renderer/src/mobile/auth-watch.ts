/**
 * 任何请求收到 401 都说明这台设备已经不被认了（在电脑上被移除、令牌过期）：通知 App 回到配对页。
 * 复用桌面界面那套 api.ts 的请求函数，它们各自抛错，不方便都改一遍，所以在 fetch 这一层统一看一眼。
 * 只管本站的请求；配对接口本身的 401/403 是「配对码不对」，不算掉线（它不会返回 401）。
 */
export function watchUnpaired(onUnpaired: () => void): () => void {
  const original = window.fetch;
  window.fetch = async (input, init) => {
    const response = await original.call(window, input, init);
    if (response.status === 401) onUnpaired();
    return response;
  };
  return () => {
    window.fetch = original;
  };
}
