import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeQr } from '../../desktop/renderer/src/remote-qr.ts';

/** 把路径还原成格子，方便按位置检查。 */
function modules(path: string, size: number): boolean[][] {
  const grid = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  for (const match of path.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    const [col, row, width] = [Number(match[1]), Number(match[2]), Number(match[3])];
    for (let offset = 0; offset < width; offset++) grid[row]![col + offset] = true;
  }
  return grid;
}

describe('encodeQr', () => {
  const url = 'http://100.64.1.2:8788/#pair=ABCDEFGH';

  it('同样的内容编出同样的图；不同的内容不一样', () => {
    assert.equal(encodeQr(url).path, encodeQr(url).path);
    assert.notEqual(encodeQr(url).path, encodeQr(`${url}X`).path);
  });

  it('这么长的地址是版本 3（29×29）；格子数符合二维码规范（21 + 4×(版本−1)）', () => {
    const { size } = encodeQr(url);
    assert.equal(size, 29);
    assert.equal((size - 21) % 4, 0);
  });

  it('三个角上有定位图案：7×7 的外框、5×5 的空心、3×3 的实心中心', () => {
    const { size, path } = encodeQr(url);
    const grid = modules(path, size);
    for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]] as const) {
      for (let row = 0; row < 7; row++) {
        for (let col = 0; col < 7; col++) {
          const ring = row === 0 || row === 6 || col === 0 || col === 6;
          const core = row >= 2 && row <= 4 && col >= 2 && col <= 4;
          assert.equal(grid[top + row]![left + col], ring || core, `(${top + row},${left + col})`);
        }
      }
    }
  });

  it('路径只有绘图命令和数字，不含能被当成标记的字符', () => {
    assert.match(encodeQr(url).path, /^[MhvzM0-9 \-]+$/);
  });

  it('更长的内容自动升版本，不会截断或抛错', () => {
    const long = `http://100.64.1.2:8788/#pair=${'A'.repeat(120)}`;
    assert.ok(encodeQr(long).size > 29);
  });
});
