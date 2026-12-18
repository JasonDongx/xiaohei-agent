import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyImageSrc, imageRawUrl, isImagePath } from './message-images.ts';

describe('classifyImageSrc', () => {
  it('网址算外链，协议相对地址也算', () => {
    assert.deepEqual(classifyImageSrc('https://example.com/a.png'), {
      kind: 'remote',
      href: 'https://example.com/a.png',
    });
    assert.deepEqual(classifyImageSrc('HTTP://example.com/a.png'), {
      kind: 'remote',
      href: 'HTTP://example.com/a.png',
    });
    assert.deepEqual(classifyImageSrc('//cdn.example.com/a.png'), { kind: 'remote', href: '//cdn.example.com/a.png' });
    assert.deepEqual(classifyImageSrc('  https://example.com/a.png  '), {
      kind: 'remote',
      href: 'https://example.com/a.png',
    });
  });

  it('只放图片的 data 地址', () => {
    assert.deepEqual(classifyImageSrc('data:image/png;base64,iVBORw0KGgo='), {
      kind: 'inline',
      src: 'data:image/png;base64,iVBORw0KGgo=',
    });
    assert.equal(classifyImageSrc('data:text/html,<b>hi</b>'), null);
  });

  it('本机路径：相对、绝对、~/、带空格和中文都认', () => {
    assert.deepEqual(classifyImageSrc('.tmp/lark-task-auth.png'), { kind: 'path', path: '.tmp/lark-task-auth.png' });
    assert.deepEqual(classifyImageSrc('/Users/me/Desktop/a.png'), { kind: 'path', path: '/Users/me/Desktop/a.png' });
    assert.deepEqual(classifyImageSrc('~/Desktop/截图 1.png'), { kind: 'path', path: '~/Desktop/截图 1.png' });
    assert.deepEqual(classifyImageSrc('images/截图.png'), { kind: 'path', path: 'images/截图.png' });
  });

  it('百分号编码还原，?query 和 #fragment 去掉', () => {
    assert.deepEqual(classifyImageSrc('%E6%88%AA%E5%9B%BE.png'), { kind: 'path', path: '截图.png' });
    assert.deepEqual(classifyImageSrc('images/a.png?raw=1'), { kind: 'path', path: 'images/a.png' });
    assert.deepEqual(classifyImageSrc('images/a.png#L1'), { kind: 'path', path: 'images/a.png' });
    // 不合法的编码按原样用，不能把整张图丢掉。
    assert.deepEqual(classifyImageSrc('images/100%.png'), { kind: 'path', path: 'images/100%.png' });
  });

  it('别的协议、锚点、空地址都不加载', () => {
    assert.equal(classifyImageSrc('file:///Users/me/a.png'), null);
    assert.equal(classifyImageSrc('ftp://example.com/a.png'), null);
    assert.equal(classifyImageSrc('#top'), null);
    assert.equal(classifyImageSrc(''), null);
    assert.equal(classifyImageSrc('   '), null);
    assert.equal(classifyImageSrc(undefined), null);
    assert.equal(classifyImageSrc('#L1'), null);
  });
});

describe('imageRawUrl', () => {  it('仓库里的文件按仓库读', () => {
    assert.equal(
      imageRawUrl('w1', { kind: 'file', path: '/repo/.tmp/a.png', relative: '.tmp/a.png' }),
      `/api/files/raw?workspaceId=w1&path=${encodeURIComponent('.tmp/a.png')}`,
    );
  });

  it('仓库外的文件按绝对路径读', () => {
    assert.equal(
      imageRawUrl('w1', { kind: 'file', path: '/Users/me/a.png' }),
      `/api/files/raw?path=${encodeURIComponent('/Users/me/a.png')}`,
    );
    // 自由对话没有仓库，相对路径定位不到，只能走仓库外那条路。
    assert.equal(
      imageRawUrl(null, { kind: 'file', path: '/Users/me/a.png', relative: 'a.png' }),
      `/api/files/raw?path=${encodeURIComponent('/Users/me/a.png')}`,
    );
  });

  it('还没定位到、定位成目录时没有地址', () => {
    assert.equal(imageRawUrl('w1', undefined), null);
    assert.equal(imageRawUrl('w1', null), null);
    assert.equal(imageRawUrl('w1', { kind: 'dir', path: '/repo/images', relative: 'images' }), null);
  });
});

describe('isImagePath', () => {
  it('按扩展名认图片', () => {
    assert.equal(isImagePath('.tmp/lark-task-auth.png'), true);
    assert.equal(isImagePath('/Users/me/Desktop/a.JPG'), true);
    assert.equal(isImagePath('images/logo.svg'), true);
    assert.equal(isImagePath('images/动画.webp'), true);
  });

  it('不是图片的路径不画成图', () => {
    assert.equal(isImagePath('README.md'), false);
    assert.equal(isImagePath('docs/report.pdf'), false);
    assert.equal(isImagePath('src/desktop/files.ts'), false);
    assert.equal(isImagePath('LICENSE'), false);
  });
});
