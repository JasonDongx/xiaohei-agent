import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_BROWSER_RECENT,
  MAX_BROWSER_SHORTCUTS,
  addBrowserShortcut,
  cleanBrowserNav,
  recordBrowserVisit,
  relativeVisitTime,
  removeBrowserShortcut,
  siteName,
  siteOf,
  webAddress,
} from './browser-nav.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('webAddress', () => {
  it('只认 http 和 https，其余都不算', () => {
    assert.equal(webAddress('https://example.com/a?b=1#c'), 'https://example.com/a?b=1#c');
    assert.equal(webAddress('  http://example.com  '), 'http://example.com/');
    for (const value of ['about:blank', 'chrome-error://chromewebdata/', 'file:///tmp/a.html', 'javascript:alert(1)', '', '  ', 1, null, undefined]) {
      assert.equal(webAddress(value), null);
    }
  });
});

describe('siteOf / siteName', () => {
  it('同一网站的不同页面归到一个站点，名字去掉开头的 www.', () => {
    assert.equal(siteOf('https://www.example.com/a?x=1'), 'https://www.example.com');
    assert.equal(siteOf('https://www.example.com/a'), siteOf('https://www.example.com/b'));
    assert.notEqual(siteOf('https://example.com/'), siteOf('https://example.com:8443/'));
    assert.equal(siteName('https://www.example.com/a'), 'example.com');
    assert.equal(siteName('http://localhost:3000/x'), 'localhost:3000');
  });
});

describe('cleanBrowserNav', () => {
  it('空值和乱填的当作空导航', () => {
    for (const value of [undefined, null, 1, 'nav', [], {}, { shortcuts: 'x', recent: {} }]) {
      assert.deepEqual(cleanBrowserNav(value), { shortcuts: [], recent: [] });
    }
  });

  it('快捷入口：丢掉非 http 和没地址的，按网址去重，名字空着用域名', () => {
    const nav = cleanBrowserNav({
      shortcuts: [
        { url: 'https://github.com/', title: 'GitHub' },
        { url: 'about:blank', title: '空白页' },
        { url: 'https://github.com/', title: '重复的' },
        { url: 'https://news.ycombinator.com', title: '  ' },
        { url: 'file:///tmp/a.html', title: '本地文件' },
        { title: '没有地址' },
        null,
      ],
    });
    assert.deepEqual(nav.shortcuts, [
      { url: 'https://github.com/', title: 'GitHub' },
      { url: 'https://news.ycombinator.com/', title: 'news.ycombinator.com' },
    ]);
  });

  it('最近打开：按网站去重留最新的，按时间倒序，截到上限', () => {
    const nav = cleanBrowserNav({
      recent: [
        { url: 'https://a.example.com/old', title: 'A 旧', visitedAt: 100 },
        { url: 'https://b.example.com/', title: 'B', visitedAt: 300 },
        { url: 'https://a.example.com/new', title: 'A 新', visitedAt: 500 },
        { url: 'chrome-error://chromewebdata/', title: '错误页', visitedAt: 600 },
        { url: 'https://c.example.com/', title: 'C', visitedAt: '600' },
      ],
    });
    assert.deepEqual(nav.recent, [
      { url: 'https://a.example.com/new', title: 'A 新', visitedAt: 500 },
      { url: 'https://b.example.com/', title: 'B', visitedAt: 300 },
    ]);
    const many = Array.from({ length: MAX_BROWSER_RECENT + 5 }, (_, index) => ({
      url: `https://site${index}.example.com/`,
      title: `站点 ${index}`,
      visitedAt: index + 1,
    }));
    assert.equal(cleanBrowserNav({ recent: many }).recent.length, MAX_BROWSER_RECENT);
  });
});

describe('recordBrowserVisit', () => {
  it('新访问排最前，同一网站只留最近一次', () => {
    const first = recordBrowserVisit([], 'https://www.example.com/a', 'A 页', 1000);
    assert.deepEqual(first, [{ url: 'https://www.example.com/a', title: 'A 页', visitedAt: 1000 }]);
    const next = recordBrowserVisit(first!, 'https://other.example.com/', '别的站', 2000)!;
    assert.deepEqual(next.map((item) => item.title), ['别的站', 'A 页']);
    const again = recordBrowserVisit(next, 'https://www.example.com/b', 'B 页', 3000)!;
    assert.deepEqual(again, [
      { url: 'https://www.example.com/b', title: 'B 页', visitedAt: 3000 },
      { url: 'https://other.example.com/', title: '别的站', visitedAt: 2000 },
    ]);
  });

  it('空白页、错误页和空标题：不记，或者用域名顶上', () => {
    assert.equal(recordBrowserVisit([], 'about:blank', '', 1), null);
    assert.equal(recordBrowserVisit([], 'chrome-error://chromewebdata/', '', 1), null);
    assert.deepEqual(recordBrowserVisit([], 'https://www.example.com/a', '  ', 1), [
      { url: 'https://www.example.com/a', title: 'example.com', visitedAt: 1 },
    ]);
  });

  it('超过上限截掉最旧的', () => {
    let recent = recordBrowserVisit([], 'https://site0.example.com/', '站 0', 1)!;
    for (let index = 1; index <= MAX_BROWSER_RECENT + 3; index += 1) {
      recent = recordBrowserVisit(recent, `https://site${index}.example.com/`, `站 ${index}`, index + 1)!;
    }
    assert.equal(recent.length, MAX_BROWSER_RECENT);
    assert.equal(recent[0].title, `站 ${MAX_BROWSER_RECENT + 3}`);
    assert.equal(recent.some((item) => item.title === '站 0'), false);
  });
});

describe('快捷入口的增删', () => {
  it('加一个：同一网址换成新的名字，地址不合法或者满了放不下', () => {
    const added = addBrowserShortcut([], 'https://github.com/', '')!;
    assert.deepEqual(added, [{ url: 'https://github.com/', title: 'github.com' }]);
    const renamed = addBrowserShortcut(added, 'https://github.com/', 'GitHub')!;
    assert.deepEqual(renamed, [{ url: 'https://github.com/', title: 'GitHub' }]);
    assert.equal(addBrowserShortcut([], 'about:blank', '空白页'), null);
    const full = Array.from({ length: MAX_BROWSER_SHORTCUTS }, (_, index) => ({
      url: `https://site${index}.example.com/`,
      title: `站 ${index}`,
    }));
    assert.equal(addBrowserShortcut(full, 'https://one-more.example.com/', '多一个'), null);
    // 已经固定过的网址还能改名，不占新位置。
    assert.equal(addBrowserShortcut(full, 'https://site0.example.com/', '改名')?.[0].title, '改名');
  });

  it('删一个：不在列表里时原样返回', () => {
    const shortcuts = [
      { url: 'https://a.example.com/', title: 'A' },
      { url: 'https://b.example.com/', title: 'B' },
    ];
    assert.deepEqual(removeBrowserShortcut(shortcuts, 'https://a.example.com/'), [{ url: 'https://b.example.com/', title: 'B' }]);
    assert.deepEqual(removeBrowserShortcut(shortcuts, 'https://c.example.com/'), shortcuts);
  });
});

describe('relativeVisitTime', () => {
  it('刚刚、分钟、小时、天，一周前显示日期', () => {
    const now = new Date(2026, 11, 28, 12, 0, 0).getTime();
    assert.equal(relativeVisitTime(now, now), '刚刚');
    assert.equal(relativeVisitTime(now + 5 * MINUTE, now), '刚刚');
    assert.equal(relativeVisitTime(now - 30 * 1000, now), '刚刚');
    assert.equal(relativeVisitTime(now - 5 * MINUTE, now), '5 分钟前');
    assert.equal(relativeVisitTime(now - 59 * MINUTE, now), '59 分钟前');
    assert.equal(relativeVisitTime(now - 2 * HOUR, now), '2 小时前');
    assert.equal(relativeVisitTime(now - 23 * HOUR, now), '23 小时前');
    assert.equal(relativeVisitTime(now - 3 * DAY, now), '3 天前');
    assert.equal(relativeVisitTime(now - 6 * DAY, now), '6 天前');
    assert.equal(relativeVisitTime(now - 8 * DAY, now), '12月20日');
  });
});
