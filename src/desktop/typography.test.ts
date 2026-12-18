import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_TYPOGRAPHY,
  FONT_PRESETS,
  PAGE_ZOOM_RANGE,
  cleanPageZoom,
  cleanSize,
  cleanTypography,
  familyLabel,
  fontStack,
  localFontName,
  manualPageZoom,
  pageZoom,
  steppedZoom,
  typographyVars,
  uiZoom,
} from './typography.ts';

describe('cleanTypography', () => {
  it('什么都没有时是默认值', () => {
    assert.deepEqual(cleanTypography(undefined), DEFAULT_TYPOGRAPHY);
    assert.deepEqual(cleanTypography('x'), DEFAULT_TYPOGRAPHY);
  });

  it('旧版的 readingFont 补成问答字体；已经有 prose 时不管它', () => {
    assert.equal(cleanTypography(undefined, 'noto-serif').prose.family, 'noto-serif');
    assert.equal(cleanTypography({ prose: { family: 'songti', size: 16 } }, 'noto-serif').prose.family, 'songti');
    assert.equal(cleanTypography(undefined, 'nope').prose.family, 'default');
  });

  it('预设 id 只在自己的角色里认', () => {
    assert.equal(cleanTypography({ code: { family: 'menlo' } }).code.family, 'menlo');
    assert.equal(cleanTypography({ ui: { family: 'menlo' } }).ui.family, 'system');
  });

  it('本机字体照收，名字不合规的退回默认', () => {
    assert.equal(cleanTypography({ code: { family: 'local:Maple Mono NF CN' } }).code.family, 'local:Maple Mono NF CN');
    assert.equal(cleanTypography({ prose: { family: 'local:霞鹜文楷' } }).prose.family, 'local:霞鹜文楷');
    for (const bad of ['local:', 'local:a"b', 'local:x;}body{color:red', 'local:a\\b', `local:${'x'.repeat(81)}`, 'Menlo']) {
      assert.equal(cleanTypography({ code: { family: bad } }).code.family, 'sf-mono', bad);
    }
  });
});

describe('cleanSize', () => {
  it('夹到范围里，按 0.5 取整', () => {
    assert.equal(cleanSize('ui', 30), 16);
    assert.equal(cleanSize('ui', 2), 12);
    assert.equal(cleanSize('code', 13.3), 13.5);
    assert.equal(cleanSize('prose', 15.24), 15);
  });

  it('不是数字用默认值', () => {
    assert.equal(cleanSize('code', '14'), 12.5);
    assert.equal(cleanSize('prose', Number.NaN), 15);
    assert.equal(cleanSize('ui', Infinity), 13);
  });
});

describe('fontStack / familyLabel / localFontName', () => {
  it('预设给自己的字体栈，本机字体后面接这一角色的默认字体', () => {
    assert.equal(fontStack('code', 'sf-mono'), FONT_PRESETS.code[0]!.stack);
    assert.match(fontStack('code', 'local:JetBrains Mono'), /^"JetBrains Mono", "SF Mono"/);
    assert.match(fontStack('prose', 'local:霞鹜文楷'), /^"霞鹜文楷", "Songti SC"/);
    assert.equal(fontStack('prose', 'default'), '');
  });

  it('显示名', () => {
    assert.equal(familyLabel('ui', 'avenir'), 'Avenir Next');
    assert.equal(familyLabel('code', 'local:Fira Code'), 'Fira Code');
  });

  it('localFontName 只认 local: 前缀', () => {
    assert.equal(localFontName('local:  PT Mono '), 'PT Mono');
    assert.equal(localFontName('PT Mono'), null);
  });
});

describe('typographyVars', () => {
  it('默认值：倍数都是 1，问答字体不覆盖', () => {
    const vars = typographyVars(DEFAULT_TYPOGRAPHY, true);
    assert.equal(vars['--prose'], null);
    assert.equal(vars['--prose-scale'], '1');
    assert.equal(vars['--code-scale'], '1');
    assert.equal(uiZoom(DEFAULT_TYPOGRAPHY), 1);
  });

  it('调大应用字号时，问答和代码按缩放倍数除回去，显示的像素不变', () => {
    const typography = { ...DEFAULT_TYPOGRAPHY, ui: { family: 'system', size: 15.6 } };
    assert.equal(uiZoom(typography), 1.2);
    const vars = typographyVars(typography, true);
    // 15 × (1 / 1.2) × 1.2 = 15
    assert.ok(Math.abs(Number(vars['--prose-scale']) * 1.2 * 15 - 15) < 0.01);
    assert.ok(Math.abs(Number(vars['--code-scale']) * 1.2 * 12.5 - 12.5) < 0.001);
  });

  it('不能缩放时（浏览器预览）不除', () => {
    const typography = { ui: { family: 'system', size: 15.6 }, prose: { family: 'songti', size: 18 }, code: { family: 'menlo', size: 14 } };
    const vars = typographyVars(typography, false);
    assert.equal(vars['--prose-scale'], '1.2');
    assert.equal(vars['--code-scale'], '1.12');
    assert.match(String(vars['--prose']), /Songti SC/);
    assert.match(String(vars['--mono']), /^Menlo/);
  });
});

describe('页面缩放', () => {
  it('手动调过就按手动值，没调过跟应用字号走', () => {
    assert.equal(pageZoom(DEFAULT_TYPOGRAPHY, null), 1);
    assert.equal(pageZoom({ ...DEFAULT_TYPOGRAPHY, ui: { family: 'system', size: 15.6 } }, null), 1.2);
    assert.equal(pageZoom({ ...DEFAULT_TYPOGRAPHY, ui: { family: 'system', size: 15.6 } }, 1.44), 1.44);
  });

  it('手动的值收到边界，不像数字的当作没调过', () => {
    assert.equal(cleanPageZoom(0.1), PAGE_ZOOM_RANGE.min);
    assert.equal(cleanPageZoom(9), PAGE_ZOOM_RANGE.max);
    assert.equal(cleanPageZoom(1.23456789), 1.234568);
    for (const value of [undefined, null, '1.2', Number.NaN, Number.POSITIVE_INFINITY, { zoom: 1 }]) {
      assert.equal(cleanPageZoom(value), null);
    }
  });

  it('cmd +/− 一档 20%，0 回 100%，到边界停住', () => {
    assert.equal(steppedZoom(1, '='), 1.2);
    assert.equal(steppedZoom(1, '+'), 1.2);
    assert.equal(steppedZoom(1.2, '-'), 1);
    assert.equal(steppedZoom(2, '0'), 1);
    assert.equal(steppedZoom(1, 'a'), null);
    assert.equal(steppedZoom(PAGE_ZOOM_RANGE.max, '='), PAGE_ZOOM_RANGE.max);
    assert.equal(steppedZoom(PAGE_ZOOM_RANGE.min, '-'), PAGE_ZOOM_RANGE.min);
  });

  it('和字号算出来的缩放一致就不算手动，其余的记下来', () => {
    assert.equal(manualPageZoom(1.077, 1.077), null);
    assert.equal(manualPageZoom(1.2, 1), 1.2);
    assert.equal(manualPageZoom(9, 1), PAGE_ZOOM_RANGE.max);
  });
});
