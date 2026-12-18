import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clipLongLines, decodeText, looksBinary, textStats } from './file-text.ts';

const enc = (text: string) => new TextEncoder().encode(text);

describe('looksBinary', () => {
  it('开头 8KB 里有 NUL 就是二进制', () => {
    assert.equal(looksBinary(new Uint8Array([0x50, 0x4b, 0x03, 0x00, 0x14])), true);
    assert.equal(looksBinary(enc('const a = 1;\n')), false);
  });

  it('只看开头，后面再有 NUL 不算', () => {
    const bytes = new Uint8Array(10_000).fill(0x61);
    bytes[9000] = 0;
    assert.equal(looksBinary(bytes), false);
  });

  it('带 UTF-16 BOM 的文本里有 NUL 也不算二进制', () => {
    assert.equal(looksBinary(new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x62, 0x00])), false);
  });
});

describe('decodeText', () => {
  it('UTF-8，含中文', () => {
    assert.deepEqual(decodeText(enc('你好 world')), { text: '你好 world', encoding: 'utf-8' });
  });

  it('去掉 UTF-8 BOM', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...enc('abc')]);
    assert.deepEqual(decodeText(bytes), { text: 'abc', encoding: 'utf-8' });
  });

  it('UTF-16 LE / BE', () => {
    assert.deepEqual(decodeText(new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x62, 0x00])), { text: 'ab', encoding: 'utf-16le' });
    assert.deepEqual(decodeText(new Uint8Array([0xfe, 0xff, 0x00, 0x61, 0x00, 0x62])), { text: 'ab', encoding: 'utf-16be' });
  });

  it('不是合法 UTF-8 时按 GB18030 解（"你好" 的 GBK 字节）', () => {
    const gbk = new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]);
    assert.deepEqual(decodeText(gbk), { text: '你好', encoding: 'gb18030' });
  });

  it('截断的开头一段：末尾切在汉字中间，不会被误判成 GB18030', () => {
    const full = enc('你好世界');
    const cut = full.subarray(0, full.length - 1); // 最后一个字少一个字节
    assert.deepEqual(decodeText(cut, true), { text: '你好世', encoding: 'utf-8' });
    // 没声明截断时，同样的字节是非法 UTF-8。
    assert.equal(decodeText(cut, false).encoding, 'gb18030');
  });

  it('截断时末尾刚好是完整字符，一个字都不丢', () => {
    assert.deepEqual(decodeText(enc('你好'), true), { text: '你好', encoding: 'utf-8' });
    assert.deepEqual(decodeText(enc('abc'), true), { text: 'abc', encoding: 'utf-8' });
  });
});

describe('textStats', () => {
  it('行数和最长行，末尾换行不多算一行', () => {
    assert.deepEqual(textStats(''), { lines: 0, maxLineLength: 0 });
    assert.deepEqual(textStats('a'), { lines: 1, maxLineLength: 1 });
    assert.deepEqual(textStats('a\nbcd\n'), { lines: 2, maxLineLength: 3 });
    assert.deepEqual(textStats('a\n\nb'), { lines: 3, maxLineLength: 1 });
  });
});

describe('clipLongLines', () => {
  it('没有超长行：原样返回同一个字符串', () => {
    const text = 'a\nbb\nccc';
    const result = clipLongLines(text, 5);
    assert.equal(result.clipped, false);
    assert.equal(result.text, text);
  });

  it('有超长行：每个超长的行截断并加省略号，其余行不动', () => {
    const result = clipLongLines(`ok\n${'x'.repeat(20)}\nend`, 5);
    assert.equal(result.clipped, true);
    assert.equal(result.text, 'ok\nxxxxx …\nend');
  });
});
