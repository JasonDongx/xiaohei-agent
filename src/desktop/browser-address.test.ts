import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SEARCH_URL, displayAddress, pageAddressForModel, resolveAddress } from './browser-address.ts';

function kindOf(input: string): string {
  const result = resolveAddress(input);
  return result.ok ? result.kind : 'error';
}

function urlOf(input: string): string {
  const result = resolveAddress(input);
  assert.equal(result.ok, true, `${input} 应该能打开`);
  return result.ok ? result.url : '';
}

describe('resolveAddress', () => {
  it('带协议的网址原样打开', () => {
    assert.equal(urlOf('https://example.com/a?b=1#c'), 'https://example.com/a?b=1#c');
    assert.equal(urlOf('  HTTP://Example.com  '), 'http://example.com/');
  });

  it('域名补 https，路径和查询串保留', () => {
    assert.equal(urlOf('example.com'), 'https://example.com/');
    assert.equal(urlOf('www.example.com/a/b?x=1'), 'https://www.example.com/a/b?x=1');
    assert.equal(urlOf('例子.中国'), 'https://xn--fsqu00a.xn--fiqs8s/');
  });

  it('本机、IP、单段内网主机名补 http', () => {
    assert.equal(urlOf('localhost:3000'), 'http://localhost:3000/');
    assert.equal(urlOf('127.0.0.1:8899/x'), 'http://127.0.0.1:8899/x');
    assert.equal(urlOf('192.168.1.2'), 'http://192.168.1.2/');
    assert.equal(urlOf('myhost:8080'), 'http://myhost:8080/');
  });

  it('不像网址的当搜索词', () => {
    const result = resolveAddress('how to cook rice');
    assert.deepEqual(result, { ok: true, url: `${SEARCH_URL}how%20to%20cook%20rice`, kind: 'search' });
    assert.equal(kindOf('小黑'), 'search');
    // 单个词没有点也没有端口，不猜成主机名。
    assert.equal(kindOf('hello'), 'search');
    // 带空格的不是网址，哪怕开头像域名。
    assert.equal(kindOf('example.com 怎么读'), 'search');
  });

  it('只放行 http 和 https', () => {
    for (const input of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<b>x</b>',
      'about:blank',
      'chrome://settings',
      'ftp://example.com',
      'view-source:https://example.com',
    ]) {
      assert.equal(resolveAddress(input).ok, false, `${input} 不该放行`);
    }
  });

  it('空输入和残缺的网址给出提示', () => {
    assert.equal(resolveAddress('   ').ok, false);
    assert.equal(resolveAddress('http://').ok, false);
  });
});

describe('displayAddress', () => {
  it('空白页不显示地址', () => {
    assert.equal(displayAddress(''), '');
    assert.equal(displayAddress('about:blank'), '');
    assert.equal(displayAddress('https://example.com/'), 'https://example.com/');
  });
});

describe('pageAddressForModel', () => {
  it('去掉查询串和 # 后面的部分', () => {
    assert.equal(pageAddressForModel('https://a.com/p/q?token=abc#frag'), 'https://a.com/p/q');
    assert.equal(pageAddressForModel('http://localhost:3000/'), 'http://localhost:3000/');
  });

  it('不是网页的地址不外发', () => {
    assert.equal(pageAddressForModel('about:blank'), '');
    assert.equal(pageAddressForModel('file:///etc/passwd'), '');
    assert.equal(pageAddressForModel('not a url'), '');
  });
});
