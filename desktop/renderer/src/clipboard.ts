// 复制到剪贴板。navigator.clipboard 只在安全上下文（https、localhost、Electron）里有；
// 手机通过局域网 HTTP 地址打开时它是 undefined，退回 textarea + execCommand 的老办法。
// 返回有没有真的复制成功：调用方据此决定显示「已复制」还是「复制失败」，不假装成功。
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 没给权限或被拒：继续试老办法。
  }
  return legacyCopy(text);
}

function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  // 放在视口里但看不见：iOS 只认看得见的输入框。
  area.style.position = 'fixed';
  area.style.top = '0';
  area.style.left = '0';
  area.style.width = '1px';
  area.style.height = '1px';
  area.style.padding = '0';
  area.style.border = 'none';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  area.setSelectionRange(0, text.length);
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}
