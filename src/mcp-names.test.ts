import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SERVER_NAME, suggestServerName } from './mcp-names.ts';

describe('suggestServerName', () => {
  it('网址取域名里有意义的那一段', () => {
    assert.equal(suggestServerName('https://mcp.sentry.dev/mcp'), 'sentry');
    assert.equal(suggestServerName('https://api.githubcopilot.com/mcp/'), 'githubcopilot');
    assert.equal(suggestServerName('http://127.0.0.1:8080/mcp'), 'local');
    assert.equal(suggestServerName('http://localhost:3000/mcp'), 'local');
    assert.equal(suggestServerName('https://docs.example.com/mcp'), 'docs');
  });

  it('命令取包名或程序名，去掉 server- / mcp- 前后缀，跳过选项和路径', () => {
    assert.equal(suggestServerName('npx -y @modelcontextprotocol/server-filesystem ~/Code'), 'filesystem');
    assert.equal(suggestServerName('npx -y mcp-server-fetch'), 'fetch');
    assert.equal(suggestServerName('uvx notes-mcp'), 'notes');
    assert.equal(suggestServerName('my-server'), 'my-server');
    assert.equal(suggestServerName('/usr/local/bin/my-tool --flag'), 'my-tool');
    assert.equal(suggestServerName('node ./a.js'), 'node');
  });

  it('猜不出来、不合法的返回空', () => {
    assert.equal(suggestServerName(''), '');
    assert.equal(suggestServerName('   '), '');
    assert.equal(suggestServerName('https://'), '');
    assert.equal(suggestServerName('-y'), '');
  });

  it('猜出来的名字都过得了校验', () => {
    for (const target of ['https://mcp.sentry.dev/mcp', 'npx -y @scope/server-x', 'uvx a.b.c', 'node ./a.js']) {
      const name = suggestServerName(target);
      assert.ok(name === '' || SERVER_NAME.test(name), `${target} → ${name}`);
    }
  });
});

describe('SERVER_NAME', () => {
  it('不能以 - 开头，不含空格和点', () => {
    assert.ok(SERVER_NAME.test('a-b_c1'));
    assert.ok(!SERVER_NAME.test('-l'));
    assert.ok(!SERVER_NAME.test('a b'));
    assert.ok(!SERVER_NAME.test('a.b'));
    assert.ok(!SERVER_NAME.test(''));
  });
});
