import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { rewritePreviewHtml } from './preview-html.ts';

const asset = (target: string) => `http://127.0.0.1:1234/api/files/asset/tok/w/w1/${target.split('/').map(encodeURIComponent).join('/')}`;
const run = (html: string, fromFile = 'site/index.html') => rewritePreviewHtml(html, fromFile, asset);

describe('rewritePreviewHtml', () => {
  it('img / source / video / audio / link 的相对地址改成本机资源 URL，按 HTML 所在目录解析', () => {
    const html = [
      '<img class="icon" src="assets/app-icon.png" alt="">',
      '<img src="../shared/logo.png">',
      '<source srcset="a.webp 1x, b.webp 2x">',
      '<video src="clip.mp4" poster="poster.jpg"></video>',
      '<audio src="bg.mp3"></audio>',
      '<link rel="stylesheet" href="assets/style.css">',
    ].join('');
    const out = run(html);
    assert.ok(out.includes('src="http://127.0.0.1:1234/api/files/asset/tok/w/w1/site/assets/app-icon.png"'));
    assert.ok(out.includes('src="http://127.0.0.1:1234/api/files/asset/tok/w/w1/shared/logo.png"'));
    assert.ok(out.includes('srcset="http://127.0.0.1:1234/api/files/asset/tok/w/w1/site/a.webp 1x, http://127.0.0.1:1234/api/files/asset/tok/w/w1/site/b.webp 2x"'));
    assert.ok(out.includes('src="http://127.0.0.1:1234/api/files/asset/tok/w/w1/site/clip.mp4"'));
    assert.ok(out.includes('poster="http://127.0.0.1:1234/api/files/asset/tok/w/w1/site/poster.jpg"'));
    assert.ok(out.includes('src="http://127.0.0.1:1234/api/files/asset/tok/w/w1/site/bg.mp3"'));
    assert.ok(out.includes('href="http://127.0.0.1:1234/api/files/asset/tok/w/w1/site/assets/style.css"'));
  });

  it('不动页内锚点、内联 SVG 的 url(#id)、外链 URL、data:/blob:，也不改 <a> 和 <script src>', () => {
    const html = [
      '<a href="#install">安装</a>',
      '<a href="other.html">另一页</a>',
      '<svg><defs><linearGradient id="g"/></defs><rect fill="url(#g)"/></svg>',
      '<img src="https://example.com/a.png">',
      '<img src="//cdn.example.com/a.png">',
      '<img src="data:image/png;base64,AAAA">',
      '<img src="blob:1234">',
      '<script src="app.js"></script>',
      '<script>const s = \'<img src="inside-string.png">\';</script>',
    ].join('');
    assert.equal(run(html), html);
  });

  it('跳出范围根目录的 ../ 和空 src 不改写，绝不拼出越界路径；根内的 ../ 正常解析', () => {
    const html = '<img src="../../../../etc/passwd"><img src="../still-out.png"><img src="">';
    assert.equal(rewritePreviewHtml(html, 'index.html', asset), html);

    const sub = rewritePreviewHtml('<img src="../ok.png">', 'sub/index.html', asset);
    assert.ok(sub.includes('src="http://127.0.0.1:1234/api/files/asset/tok/w/w1/ok.png"'));
  });

  it('中文与带空格、# 片段的文件名编码正确；<script> 里看起来像标签的内容不被碰', () => {
    const html = '<script>if (a < b) { const x = "<img src=\\"no.png\\">"; }</script><img src="图片/我的 图.png#icon">';
    const out = run(html);
    assert.ok(out.includes('<script>if (a < b) { const x = "<img src=\\"no.png\\">"; }</script>'));
    assert.ok(out.includes('/site/%E5%9B%BE%E7%89%87/%E6%88%91%E7%9A%84%20%E5%9B%BE.png#icon'));
  });

  it('属性值里有 > 也能正确识别后面的 src；单引号和无引号属性同样支持', () => {
    const out = run(`<img alt="1 > 0" src='a.png'><img src=b.png>`);
    assert.ok(out.includes(`alt="1 > 0" src='http://127.0.0.1:1234/api/files/asset/tok/w/w1/site/a.png'`));
    assert.ok(out.includes(`<img src="http://127.0.0.1:1234/api/files/asset/tok/w/w1/site/b.png">`));
  });

  it('<style> 和 style 属性里的相对 url() 改写，#id / data: / 外链不动', () => {
    const html =
      '<style>.a { background: url("bg.png") } .b { background: url(#grad) } .c { background: url(data:image/gif;base64,AA) }</style>' +
      '<div style="background-image: url(bg-2.png)"></div>';
    const out = run(html);
    assert.ok(out.includes('url("http://127.0.0.1:1234/api/files/asset/tok/w/w1/site/bg.png")'));
    assert.ok(out.includes('url(#grad)'));
    assert.ok(out.includes('url(data:image/gif;base64,AA)'));
    assert.ok(out.includes('style="background-image: url(&quot;http://127.0.0.1:1234/api/files/asset/tok/w/w1/site/bg-2.png&quot;)"'));
  });

  it('makeAssetUrl 返回 null 时保留原样', () => {
    const html = '<img src="a.png">';
    assert.equal(rewritePreviewHtml(html, 'index.html', () => null), html);
  });
});
