import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { browserSessionSrc, sessionFromBrowserSrc } from './browser-pane.ts';

describe('浏览器卡片的会话标记', () => {
  it('初始地址里带着会话 id，能原样取回来', () => {
    assert.equal(sessionFromBrowserSrc(browserSessionSrc('session-abc')), 'session-abc');
  });

  it('含特殊字符的会话 id 也能取回来', () => {
    const id = 'a b&c=d/e';
    assert.equal(sessionFromBrowserSrc(browserSessionSrc(id)), id);
  });

  it('导航到真实网页后取不到会话 id（主进程不会认错页面）', () => {
    assert.equal(sessionFromBrowserSrc('https://chat.deepseek.com/'), null);
    assert.equal(sessionFromBrowserSrc('about:blank'), null);
  });

  it('标记之后还有别的东西也能取到', () => {
    assert.equal(sessionFromBrowserSrc('about:blank#xiaohei-browser=s1&x=1'), 's1');
  });

  it('别的 hash 不当成卡片', () => {
    assert.equal(sessionFromBrowserSrc('about:blank#other=s1'), null);
  });
});
