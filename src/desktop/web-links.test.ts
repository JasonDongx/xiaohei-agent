import assert from 'node:assert/strict';
import test from 'node:test';
import { parseWebUrl } from './web-links.ts';

test('parseWebUrl 认完整的 http(s) 地址，原样返回', () => {
  const url = 'https://files.example.com/vendor/userInfo?orderId=123456&inquirySupplyId=789';
  assert.equal(parseWebUrl(url), url);
  assert.equal(parseWebUrl('http://localhost:3000/#/x'), 'http://localhost:3000/#/x');
  assert.equal(parseWebUrl('  https://example.com  '), 'https://example.com');
  assert.equal(parseWebUrl('HTTPS://EXAMPLE.COM/A?B=1'), 'HTTPS://EXAMPLE.COM/A?B=1');
});

test('parseWebUrl 不认裸域名、文件路径和别的协议', () => {
  assert.equal(parseWebUrl('files.example.com/vendor'), null);
  assert.equal(parseWebUrl('www.example.com'), null);
  assert.equal(parseWebUrl('src/desktop/files.ts'), null);
  assert.equal(parseWebUrl('package.json'), null);
  assert.equal(parseWebUrl('mailto:a@b.com'), null);
  assert.equal(parseWebUrl('file:///etc/hosts'), null);
  assert.equal(parseWebUrl('javascript:alert(1)'), null);
});

test('parseWebUrl 不认带空白、没有主机名和超长的', () => {
  assert.equal(parseWebUrl('https://example.com/a b'), null);
  assert.equal(parseWebUrl('https://example.com/a\nb'), null);
  assert.equal(parseWebUrl('https://'), null);
  assert.equal(parseWebUrl(`https://example.com/${'a'.repeat(2048)}`), null);
});
