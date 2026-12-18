import qrcode from 'qrcode-generator';

export type QrCode = {
  /** 每边多少个格子（不含四周留白）。 */
  size: number;
  /** 把所有深色格子画成一条 SVG 路径（相邻的合成一横条），坐标单位是一个格子。 */
  path: string;
};

/**
 * 把文字编码成二维码。纠错等级 M：屏幕上扫够用，格子比 H 少，手机离远一点也扫得到。
 * 自己拼 SVG 路径而不是用库给的 HTML 字符串：页面的 CSP 不放行内联样式，也犯不着往页面里塞一段不是自己写的 HTML。
 */
export function encodeQr(text: string): QrCode {
  const qr = qrcode(0, 'M');
  qr.addData(text, 'Byte');
  qr.make();
  const size = qr.getModuleCount();
  let path = '';
  for (let row = 0; row < size; row++) {
    let col = 0;
    while (col < size) {
      if (!qr.isDark(row, col)) {
        col++;
        continue;
      }
      const start = col;
      while (col < size && qr.isDark(row, col)) col++;
      path += `M${start} ${row}h${col - start}v1h-${col - start}z`;
    }
  }
  return { size, path };
}
