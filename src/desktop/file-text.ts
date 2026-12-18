// 把读到的字节变成文本：识别二进制、BOM、UTF-8，失败再按 GB18030 试（国内仓库里常有）。纯函数。

export type TextEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030';

export type DecodedText = { text: string; encoding: TextEncoding };

/** 嗅探二进制只看开头这么多字节。 */
const SNIFF_BYTES = 8192;

/** 开头有 UTF-16 的 BOM 时，文本里本来就有 NUL，不算二进制。 */
export function looksBinary(bytes: Uint8Array): boolean {
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
    return false;
  }
  const end = Math.min(bytes.length, SNIFF_BYTES);
  for (let index = 0; index < end; index++) {
    if (bytes[index] === 0) return true;
  }
  return false;
}

/**
 * 解码。truncated 为 true 表示字节是被截断的开头一段：
 * 末尾可能切在一个多字节字符中间，先把它去掉，免得 UTF-8 严格解码失败后被误判成 GB18030。
 */
export function decodeText(bytes: Uint8Array, truncated = false): DecodedText {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: decodeUtf8(bytes.subarray(3), truncated), encoding: 'utf-8' };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), encoding: 'utf-16le' };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), encoding: 'utf-16be' };
  }
  try {
    return { text: decodeUtf8(bytes, truncated), encoding: 'utf-8' };
  } catch {
    return { text: new TextDecoder('gb18030').decode(bytes), encoding: 'gb18030' };
  }
}

function decodeUtf8(bytes: Uint8Array, truncated: boolean): string {
  const whole = truncated ? bytes.subarray(0, completeUtf8Length(bytes)) : bytes;
  return new TextDecoder('utf-8', { fatal: true }).decode(whole);
}

/** 末尾不完整的 UTF-8 序列之前的长度。最多回看 3 个字节。 */
function completeUtf8Length(bytes: Uint8Array): number {
  const length = bytes.length;
  for (let back = 1; back <= Math.min(3, length); back++) {
    const byte = bytes[length - back]!;
    if ((byte & 0xc0) === 0x80) continue; // 续字节，接着往前找起始字节
    const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return needed > back ? length - back : length;
  }
  return length;
}

/** 行数和最长一行的长度，一次扫描。末尾换行不多算一行。 */
export function textStats(text: string): { lines: number; maxLineLength: number } {
  if (text.length === 0) return { lines: 0, maxLineLength: 0 };
  let lines = 0;
  let maxLineLength = 0;
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf('\n', start);
    const stop = end < 0 ? text.length : end;
    lines += 1;
    if (stop - start > maxLineLength) maxLineLength = stop - start;
    if (end < 0) break;
    start = end + 1;
  }
  return { lines, maxLineLength };
}

/**
 * 有一行超过 limit 时，把每行都截到 limit 个字符再显示：几百 KB 的单行（压缩过的 JS）
 * 会让编辑器的布局卡上好几百毫秒。没有超长行时原样返回，不复制。
 */
export function clipLongLines(text: string, limit: number): { text: string; clipped: boolean } {
  if (textStats(text).maxLineLength <= limit) return { text, clipped: false };
  const lines = text.split('\n').map((line) => (line.length > limit ? `${line.slice(0, limit)} …` : line));
  return { text: lines.join('\n'), clipped: true };
}
