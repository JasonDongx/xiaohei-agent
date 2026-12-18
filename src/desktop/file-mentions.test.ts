import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseFileHref, parseFileMention } from './file-mentions.ts';

describe('parseFileMention', () => {
  it('仓库里的相对路径、文件名、点文件、目录', () => {
    assert.deepEqual(parseFileMention('src/desktop/files.ts'), { path: 'src/desktop/files.ts' });
    assert.deepEqual(parseFileMention('package.json'), { path: 'package.json' });
    assert.deepEqual(parseFileMention('.env'), { path: '.env' });
    assert.deepEqual(parseFileMention('.tmp/'), { path: '.tmp/' });
    assert.deepEqual(parseFileMention('报告.pdf'), { path: '报告.pdf' });
  });

  it('绝对路径和 ~/ 开头的可以带空格', () => {
    assert.deepEqual(parseFileMention('~/Library/Application Support/小黑/agent-data/pi-agent/mcp-auth.json'), {
      path: '~/Library/Application Support/小黑/agent-data/pi-agent/mcp-auth.json',
    });
    assert.deepEqual(parseFileMention('/Applications/小黑.app'), { path: '/Applications/小黑.app' });
    assert.deepEqual(parseFileMention('../other/README.md'), { path: '../other/README.md' });
  });

  it('末尾的行号：:行、:行:列、:起-止、#L行', () => {
    assert.deepEqual(parseFileMention('desktop/main.ts:68'), { path: 'desktop/main.ts', line: 68 });
    assert.deepEqual(parseFileMention('src/a.ts:12:5'), { path: 'src/a.ts', line: 12 });
    assert.deepEqual(parseFileMention('.gitignore:6'), { path: '.gitignore', line: 6 });
    assert.deepEqual(parseFileMention('src/a.ts:12-20'), { path: 'src/a.ts', line: 12 });
    assert.deepEqual(parseFileMention('src/a.ts#L7-L9'), { path: 'src/a.ts', line: 7 });
    assert.deepEqual(parseFileMention('src/a.ts:0'), { path: 'src/a.ts' });
  });

  it('命令、参数、网址、包名、glob、键值、数字不认', () => {
    for (const text of [
      'npm run desktop:pack',
      'desktop:pack',
      '--use-system-ca',
      'NODE_OPTIONS=--use-system-ca',
      'https://example.com/a.md',
      '@codemirror/merge',
      'src/**/*.test.ts',
      'git diff HEAD~1',
      'HEAD~1',
      'exposure: deferred',
      '127.0.0.1:8899',
      '1.5',
      'v20.19.0',
      'README',
      'cat a | sh',
      '/',
      '~/',
      './',
      '',
      'a'.repeat(1025) + '/b',
    ]) {
      assert.equal(parseFileMention(text), null, text);
    }
  });

  it('代码块的内容带换行，不认', () => {
    assert.equal(parseFileMention('src/a.ts\n'), null);
  });
});

describe('parseFileHref', () => {
  it('相对路径、绝对路径，百分号编码还原', () => {
    assert.deepEqual(parseFileHref('src/desktop/files.ts'), { path: 'src/desktop/files.ts' });
    assert.deepEqual(parseFileHref('/Users/me/Application%20Support/%E5%B0%8F%E9%BB%91/a.json'), {
      path: '/Users/me/Application Support/小黑/a.json',
    });
  });

  it('#L 片段和 :行号都取行号，别的片段和查询串去掉', () => {
    assert.deepEqual(parseFileHref('desktop/main.ts#L68'), { path: 'desktop/main.ts', line: 68 });
    assert.deepEqual(parseFileHref('desktop/main.ts#L68-L70'), { path: 'desktop/main.ts', line: 68 });
    assert.deepEqual(parseFileHref('src/a.ts:12'), { path: 'src/a.ts', line: 12 });
    assert.deepEqual(parseFileHref('README.md#安装'), { path: 'README.md' });
    assert.deepEqual(parseFileHref('README.md?plain=1'), { path: 'README.md' });
  });

  it('锚点、别的协议不认', () => {
    assert.equal(parseFileHref('#section'), null);
    assert.equal(parseFileHref('javascript:alert(1)'), null);
    assert.equal(parseFileHref(''), null);
  });
});
