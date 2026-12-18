import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CODE_THEMES, DEFAULT_CODE_THEME, SYNTAX_ROLES, cleanCodeTheme, codeTheme, codeThemeVars } from './code-themes.ts';

const COLOR = /^(#[0-9a-f]{6}|rgba\(\d{1,3}, \d{1,3}, \d{1,3}, (0|1|0?\.\d+)\))$/i;

/** 两个 #rrggbb 的 WCAG 对比度。 */
function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (x! + 0.05) / (y! + 0.05);
}

describe('CODE_THEMES', () => {
  it('id 不重复，默认主题在列表里', () => {
    const ids = CODE_THEMES.map((theme) => theme.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.includes(DEFAULT_CODE_THEME));
  });

  it('每个主题的每个颜色都是合法写法，语法角色一个不缺', () => {
    for (const theme of CODE_THEMES) {
      for (const [key, value] of [...Object.entries(theme.editor), ...Object.entries(theme.diff), ...Object.entries(theme.syntax)]) {
        assert.match(value, COLOR, `${theme.id}.${key}`);
      }
      assert.deepEqual(Object.keys(theme.syntax).sort(), [...SYNTAX_ROLES].sort(), theme.id);
    }
  });

  // 正文按 4:1 卡：Solarized Light 官方的正文就只有 4.13:1。
  // 官方配色本身偏淡的（标了 lowContrast）保留原样，不卡关键字这些；其余主题要 ≥ 3:1。
  it('正文（≥ 4:1）和关键字、字符串、函数、类型（≥ 3:1）在背景上读得清', () => {
    for (const theme of CODE_THEMES) {
      assert.ok(contrast(theme.editor.fg, theme.editor.bg) >= 4, `${theme.id} 正文 ${contrast(theme.editor.fg, theme.editor.bg).toFixed(2)}`);
      if (theme.lowContrast) continue;
      for (const role of ['keyword', 'string', 'function', 'type'] as const) {
        const ratio = contrast(theme.syntax[role], theme.editor.bg);
        assert.ok(ratio >= 3, `${theme.id}.${role} 只有 ${ratio.toFixed(2)}`);
      }
    }
  });
});

describe('lowContrast 标记', () => {
  it('只标在确实偏淡的主题上', () => {
    assert.deepEqual(
      CODE_THEMES.filter((theme) => theme.lowContrast).map((theme) => theme.id),
      ['solarized-light', 'catppuccin-latte'],
    );
  });
});

describe('codeTheme / cleanCodeTheme / codeThemeVars', () => {
  it('不认识的 id 退回默认主题', () => {
    assert.equal(codeTheme('nope').id, DEFAULT_CODE_THEME);
    assert.equal(cleanCodeTheme('dracula'), 'dracula');
    assert.equal(cleanCodeTheme(''), DEFAULT_CODE_THEME);
    assert.equal(cleanCodeTheme(42), DEFAULT_CODE_THEME);
  });

  it('生成的变量覆盖编辑器、语法和对比三组', () => {
    const vars = codeThemeVars(codeTheme('one-dark'));
    assert.equal(vars['--cm-scheme'], 'dark');
    assert.equal(vars['--cm-bg'], '#282c34');
    assert.equal(vars['--syn-keyword'], '#c678dd');
    assert.equal(vars['--diff-add-rail'], '#98c379');
    assert.equal(Object.keys(vars).filter((key) => key.startsWith('--syn-')).length, SYNTAX_ROLES.length);
  });
});
