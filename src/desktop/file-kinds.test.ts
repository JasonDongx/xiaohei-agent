import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HTML_PREVIEW_CSP, classifyFile, extensionOf, formatBytes, rawMime } from './file-kinds.ts';

describe('extensionOf', () => {
  it('取最后一个点后面的小写部分', () => {
    assert.equal(extensionOf('App.TSX'), 'tsx');
    assert.equal(extensionOf('a.test.ts'), 'ts');
  });

  it('没有扩展名、点开头的文件没有扩展名', () => {
    assert.equal(extensionOf('Makefile'), '');
    assert.equal(extensionOf('.gitignore'), '');
    assert.equal(extensionOf('name.'), '');
  });
});

describe('classifyFile', () => {
  it('按扩展名分类', () => {
    assert.equal(classifyFile('README.md'), 'markdown');
    assert.equal(classifyFile('index.html'), 'html');
    assert.equal(classifyFile('page.HTM'), 'html');
    assert.equal(classifyFile('a.PDF'), 'pdf');
    assert.equal(classifyFile('logo.png'), 'image');
    assert.equal(classifyFile('icon.svg'), 'image');
    assert.equal(classifyFile('lib.dylib'), 'binary');
    assert.equal(classifyFile('report.docx'), 'binary');
  });

  it('源码、配置、没有扩展名的一律先当文本', () => {
    for (const name of ['main.rs', 'Dockerfile', '.env', 'package.json', 'notes.txt', 'x.unknownext']) {
      assert.equal(classifyFile(name), 'text', name);
    }
  });
});

describe('rawMime', () => {
  it('只有图片和 PDF 带真实类型，其余一律 octet-stream', () => {
    assert.equal(rawMime('a.pdf'), 'application/pdf');
    assert.equal(rawMime('a.png'), 'image/png');
    assert.equal(rawMime('a.svg'), 'image/svg+xml');
    for (const name of ['a.html', 'a.htm', 'a.xml', 'a.js', 'a.md', 'a.txt', 'a.xhtml']) {
      assert.equal(rawMime(name), 'application/octet-stream', name);
    }
  });
});

describe('HTML_PREVIEW_CSP', () => {
  it('只放行脚本，不给同源、弹窗和联网', () => {
    const csp = HTML_PREVIEW_CSP;
    assert.match(csp, /(?:^|; )sandbox allow-scripts(?:;|$)/);
    assert.doesNotMatch(csp, /allow-same-origin/);
    assert.doesNotMatch(csp, /allow-top-navigation|allow-popups/);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /connect-src 'none'/);
    assert.match(csp, /form-action 'none'/);
    assert.match(csp, /frame-ancestors 'self'/);
  });
});

describe('formatBytes', () => {
  it('按 1024 进位，三位数以上不带小数', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1023), '1023 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(1024 * 1024), '1.0 MB');
    assert.equal(formatBytes(150 * 1024 * 1024), '150 MB');
    assert.equal(formatBytes(5 * 1024 ** 3), '5.0 GB');
  });
});
