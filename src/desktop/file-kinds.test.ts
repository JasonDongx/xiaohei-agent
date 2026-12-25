import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyFile, extensionOf, formatBytes, htmlPreviewCsp, previewAssetMime, rawMime, siteFileMime } from './file-kinds.ts';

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

describe('previewAssetMime', () => {
  it('只放行图片、CSS、字体、音视频，其余一律 null', () => {
    assert.equal(previewAssetMime('a.png'), 'image/png');
    assert.equal(previewAssetMime('a.svg'), 'image/svg+xml');
    assert.equal(previewAssetMime('style.CSS'), 'text/css; charset=utf-8');
    assert.equal(previewAssetMime('f.woff2'), 'font/woff2');
    assert.equal(previewAssetMime('v.mp4'), 'video/mp4');
    assert.equal(previewAssetMime('a.mp3'), 'audio/mpeg');
    for (const name of ['a.html', 'a.js', 'a.mjs', 'data.json', 'a.txt', 'secret.pem', 'a.pdf', 'noext']) {
      assert.equal(previewAssetMime(name), null, name);
    }
  });
});

describe('siteFileMime', () => {
  it('脚本、样式、图片、PDF 按对应类型返回，其余文本/JSON 一律 text/plain', () => {
    assert.equal(siteFileMime('catalog.js'), 'text/javascript; charset=utf-8');
    assert.equal(siteFileMime('check-html.mjs'), 'text/javascript; charset=utf-8');
    assert.equal(siteFileMime('style.css'), 'text/css; charset=utf-8');
    assert.equal(siteFileMime('a.png'), 'image/png');
    assert.equal(siteFileMime('a.pdf'), 'application/pdf');
    for (const name of ['SKILL.md', 'config.yaml', 'a.txt', 'data.json', 'script.py', 'run.sh']) {
      assert.equal(siteFileMime(name), 'text/plain; charset=utf-8', name);
    }
  });

  it('敏感与非白名单类型返回 null（HTML 由路由单独走编码转换分支）', () => {
    for (const name of ['.env', 'secret.pem', 'data.sqlite', 'binary.zip', 'a.html', 'noext', 'id_rsa']) {
      assert.equal(siteFileMime(name), null, name);
    }
  });
});

describe('htmlPreviewCsp', () => {
  const origin = 'http://127.0.0.1:51234';
  const csp = htmlPreviewCsp(origin);

  it('只放行内联脚本，不给同源、弹窗和联网，不放行外链 JS', () => {
    assert.match(csp, /(?:^|; )sandbox allow-scripts(?:;|$)/);
    assert.doesNotMatch(csp, /allow-same-origin/);
    assert.doesNotMatch(csp, /allow-top-navigation|allow-popups/);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'unsafe-inline'(?:;|$)/);
    assert.doesNotMatch(csp, /script-src[^;]*127\.0\.0\.1/);
    assert.match(csp, /connect-src 'none'/);
    assert.match(csp, /form-action 'none'/);
    assert.match(csp, /base-uri 'none'/);
    assert.match(csp, /frame-ancestors 'self'/);
  });

  it('图片、CSS、字体、媒体放行给定的本机 origin（不写 self，不透明源匹配不到）', () => {
    assert.match(csp, new RegExp(`img-src ${origin.replace(/[.*]/g, '\\$&')} data: blob:`));
    assert.match(csp, new RegExp(`style-src 'unsafe-inline' ${origin.replace(/[.*]/g, '\\$&')}`));
    assert.match(csp, new RegExp(`font-src ${origin.replace(/[.*]/g, '\\$&')} data:`));
    assert.match(csp, new RegExp(`media-src ${origin.replace(/[.*]/g, '\\$&')} data: blob:`));
    assert.ok(!/img-src[^;]*'self'/.test(csp));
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
