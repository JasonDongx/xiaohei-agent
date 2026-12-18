// 把一张 256×256 的 PNG 包成 Windows 的 .ico。
// 单张 256 的 PNG 压缩图标（Vista 起支持），Windows 会自己缩放到任务栏、桌面这些小尺寸。
// 不需要额外依赖：ICO 就是 6 字节文件头 + 16 字节目录项 + PNG 原样字节。
import { readFile, writeFile } from 'node:fs/promises';

const HEADER_SIZE = 6;
const ENTRY_SIZE = 16;
/** ICO 目录项里宽高是 1 字节，0 表示 256。 */
const MAX_ICO_EDGE = 256;

export function pngToIco(png: Buffer): Buffer {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG 文件');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width !== height || width < 1 || width > MAX_ICO_EDGE) {
    throw new Error(`ICO 需要正方形且不超过 ${MAX_ICO_EDGE} 的 PNG，现在是 ${width}×${height}`);
  }
  const header = Buffer.alloc(HEADER_SIZE + ENTRY_SIZE);
  // ICONDIR：reserved=0，type=1（图标），count=1。
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  // ICONDIRENTRY：宽高（0 表示 256）、调色板数 0、保留 0、色平面 1、位深 32、字节数、数据偏移。
  header.writeUInt8(width === 256 ? 0 : width, 6);
  header.writeUInt8(height === 256 ? 0 : height, 7);
  header.writeUInt8(0, 8);
  header.writeUInt8(0, 9);
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(png.length, 14);
  header.writeUInt32LE(header.length, 18);
  return Buffer.concat([header, png]);
}

export async function writeIcoFromPng(pngFile: string, icoFile: string): Promise<void> {
  await writeFile(icoFile, pngToIco(await readFile(pngFile)));
}
