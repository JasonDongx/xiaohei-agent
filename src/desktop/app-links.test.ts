import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isHttpUrl, linkHttpUrl } from './app-links.ts';

describe('linkHttpUrl', () => {
  it('http / https 地址原样规范化返回', () => {
    assert.equal(linkHttpUrl('https://example.com/a?b=1#c'), 'https://example.com/a?b=1#c');
    assert.equal(linkHttpUrl('http://localhost:5173/'), 'http://localhost:5173/');
    assert.equal(linkHttpUrl('  HTTPS://Example.com/x  '), 'https://example.com/x');
  });

  it('中文路径和查询串不丢', () => {
    assert.equal(linkHttpUrl('https://example.com/文档?q=测试'), 'https://example.com/%E6%96%87%E6%A1%A3?q=%E6%B5%8B%E8%AF%95');
  });

  it('相对地址、锚点和其它协议不归链接规则管', () => {
    for (const href of [
      '',
      '   ',
      '/relative/path',
      'src/a.ts#L12',
      '#anchor',
      'mailto:a@b.com',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<b>x</b>',
      'about:blank',
      'ftp://example.com',
      'https://',
    ]) {
      assert.equal(linkHttpUrl(href), null, `${href} 不该当成网页链接`);
    }
    assert.equal(linkHttpUrl(null), null);
    assert.equal(linkHttpUrl(undefined), null);
  });
});

describe('isHttpUrl', () => {
  it('只认 http / https', () => {
    assert.equal(isHttpUrl('https://example.com'), true);
    assert.equal(isHttpUrl('http://127.0.0.1:8787/x'), true);
    assert.equal(isHttpUrl('ftp://example.com'), false);
    assert.equal(isHttpUrl('javascript:alert(1)'), false);
    assert.equal(isHttpUrl('不是网址'), false);
  });
});
