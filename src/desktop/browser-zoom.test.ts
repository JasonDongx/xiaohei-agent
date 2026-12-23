import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BROWSER_ZOOM_LEVELS,
  DEFAULT_BROWSER_PAGE_ZOOM,
  DEFAULT_BROWSER_ZOOM,
  cleanBrowserZoom,
  stepBrowserZoom,
} from './browser-zoom.ts';

describe('cleanBrowserZoom', () => {
  it('对话里的浏览器卡片默认 80%', () => {
    assert.equal(DEFAULT_BROWSER_ZOOM, 0.8);
    assert.equal(cleanBrowserZoom(undefined), 0.8);
    assert.equal(cleanBrowserZoom(null), 0.8);
  });

  it('「浏览器」页默认 100%，可以按传入的默认值回退', () => {
    assert.equal(DEFAULT_BROWSER_PAGE_ZOOM, 1);
    for (const value of [undefined, null, '1', NaN, Infinity, -Infinity, {}, []]) {
      assert.equal(cleanBrowserZoom(value, DEFAULT_BROWSER_PAGE_ZOOM), 1);
    }
    assert.equal(cleanBrowserZoom(1.3, DEFAULT_BROWSER_PAGE_ZOOM), 1.25);
  });

  it('只留档位上的值，别的吸到最近一档', () => {
    for (const level of BROWSER_ZOOM_LEVELS) assert.equal(cleanBrowserZoom(level), level);
    assert.equal(cleanBrowserZoom(0.79), 0.8);
    assert.equal(cleanBrowserZoom(0.84), 0.8);
    assert.equal(cleanBrowserZoom(0.6), 0.67);
    assert.equal(cleanBrowserZoom(0.1), 0.5);
    assert.equal(cleanBrowserZoom(9), 1.5);
  });

  it('不是数字的用默认', () => {
    for (const value of ['0.8', '', NaN, Infinity, -Infinity, {}, []]) {
      assert.equal(cleanBrowserZoom(value), DEFAULT_BROWSER_ZOOM);
    }
  });
});

describe('stepBrowserZoom', () => {
  it('在档位里一档一档走', () => {
    assert.equal(stepBrowserZoom(1, -1), 0.9);
    assert.equal(stepBrowserZoom(0.8, -1), 0.75);
    assert.equal(stepBrowserZoom(0.8, 1), 0.9);
  });

  it('到两端就停住', () => {
    assert.equal(stepBrowserZoom(0.5, -1), 0.5);
    assert.equal(stepBrowserZoom(1.5, 1), 1.5);
  });

  it('不在档位上的先吸到最近一档再走', () => {
    assert.equal(stepBrowserZoom(0.82, 1), 0.9);
  });
});
