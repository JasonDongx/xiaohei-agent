// 把一张正方形 PNG 包成 Windows 的 .ico：里面按常见尺寸各放一张（16~256），
// Windows 任务栏、资源管理器、高 DPI 屏各取所需。
// 直接用仓库里的 PNG 原尺寸塞进去不行：1024×1024 的 HICON 任务栏认不了，会退回默认白纸图标。
// 每张都是 PNG 压缩的 ICO 条目（Vista 起支持），缩放用 sharp（已经是运行依赖）。
import { readFile, writeFile } from 'node:fs/promises';
import sharp from 'sharp';

const HEADER_SIZE = 6;
const ENTRY_SIZE = 16;
/** ICO 目录项里宽高是 1 字节，0 表示 256；再大就不合法了。 */
const MAX_ICO_EDGE = 256;
const SIZES = [16, 24, 32, 48, 64, 128, 256];

async function pngEntries(png: Buffer): Promise<{ size: number; data: Buffer }[]> {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG 文件');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width !== height || width < 1) throw new Error(`ICO 需要正方形 PNG，现在是 ${width}×${height}`);
  const sizes = SIZES.filter((size) => size <= Math.min(width, MAX_ICO_EDGE));
  return Promise.all(
    sizes.map(async (size) => ({
      size,
      data: await sharp(png)
        .resize(size, size, { fit: 'fill' })
        .png({ compressionLevel: 9 })
        .toBuffer(),
    })),
  );
}

/** 多张 PNG 打包成 ICO：6 字节文件头 + 每张 16 字节目录项 + 各自的数据。 */
async function pngToIco(png: Buffer): Promise<Buffer> {
  const entries = await pngEntries(png);
  const header = Buffer.alloc(HEADER_SIZE + ENTRY_SIZE * entries.length);
  // ICONDIR：reserved=0，type=1（图标），count。
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  let offset = header.length;
  entries.forEach(({ size, data }, index) => {
    if (size > MAX_ICO_EDGE) throw new Error(`ICO 最大只能 ${MAX_ICO_EDGE}×${MAX_ICO_EDGE}`);
    const at = HEADER_SIZE + ENTRY_SIZE * index;
    // ICONDIRENTRY：宽高（0 表示 256）、调色板数 0、保留 0、色平面 1、位深 32、字节数、数据偏移。
    header.writeUInt8(size === 256 ? 0 : size, at);
    header.writeUInt8(size === 256 ? 0 : size, at + 1);
    header.writeUInt8(0, at + 2);
    header.writeUInt8(0, at + 3);
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(data.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...entries.map((entry) => entry.data)]);
}

export async function writeIcoFromPng(pngFile: string, icoFile: string): Promise<void> {
  await writeFile(icoFile, await pngToIco(await readFile(pngFile)));
}
