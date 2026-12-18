import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TITLE_LIMIT, cleanTitle } from './session-title.ts';

describe('cleanTitle', () => {
  it('去掉引号和句末标点，只留一行', () => {
    assert.equal(cleanTitle('「修复侧栏滚动条」\n'), '修复侧栏滚动条');
    assert.equal(cleanTitle('“自定义会话标题。”'), '自定义会话标题');
    assert.equal(cleanTitle('1. 把 logo 放大一点！'), '1. 把 logo 放大一点');
  });

  it('多行只取第一行有内容的那行', () => {
    assert.equal(cleanTitle('\n\n  改一下会话标题  \n副标题'), '改一下会话标题');
  });

  it('压缩空白，过长的截断到上限', () => {
    assert.equal(cleanTitle('把   对话框   放宽'), '把 对话框 放宽');
    const long = cleanTitle('一'.repeat(TITLE_LIMIT + 10));
    assert.equal(long.length, TITLE_LIMIT);
    assert.ok(long.endsWith('…'));
  });

  it('空白输出为空字符串，调用方保留原句标题', () => {
    assert.equal(cleanTitle(''), '');
    assert.equal(cleanTitle('   \n  '), '');
    assert.equal(cleanTitle('“”'), '');
  });
});
