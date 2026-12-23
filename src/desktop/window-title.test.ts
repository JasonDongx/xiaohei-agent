import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cleanWindowTitle } from './window-title.ts';

describe('cleanWindowTitle', () => {
  it('去掉 Chrome 塞在标题前的零宽字符', () => {
    const raw = '\u200c\u200b\u2061\u2064\u200b\ufeff\u200d\u200c\ufeff\u2063接入指南 | UPS调研场景配置 - 飞书云文档\n';
    assert.equal(cleanWindowTitle(raw), '接入指南 | UPS调研场景配置 - 飞书云文档');
  });

  it('把换行、制表符和连续空格压成一个空格', () => {
    assert.equal(cleanWindowTitle('  文档\n\t标题  '), '文档 标题');
  });

  it('截到 300 个字符，不切坏代理对', () => {
    const title = cleanWindowTitle('😀'.repeat(400));
    assert.equal([...title].length, 300);
    assert.equal(title.includes('\uFFFD'), false);
  });

  it('只有不可见字符时是空串', () => {
    assert.equal(cleanWindowTitle('\u200b\ufeff \n'), '');
  });
});
