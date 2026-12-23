import { DEFAULT_BROWSER_PAGE_ZOOM, DEFAULT_BROWSER_ZOOM } from '../../../src/desktop/browser-zoom.ts';
import { codeTheme, DEFAULT_CODE_THEME } from '../../../src/desktop/code-themes.ts';
import type { AppearancePrefs, DarkStyle, ThemeMode } from '../../../src/desktop/protocol.ts';
import { DEFAULT_TYPOGRAPHY, typographyVars, uiZoom, type Typography } from '../../../src/desktop/typography.ts';

export const DEFAULT_APPEARANCE: AppearancePrefs = {
  theme: 'system',
  darkStyle: 'gray',
  typography: DEFAULT_TYPOGRAPHY,
  codeTheme: DEFAULT_CODE_THEME,
  diffLayout: 'split',
  changesView: 'tree',
  browserZoom: DEFAULT_BROWSER_ZOOM,
  browserPageZoom: DEFAULT_BROWSER_PAGE_ZOOM,
};

/** 系统现在是深色还是浅色。主进程把 nativeTheme 设在同一个模式上，所以这里读到的就是最终生效的那个。 */
function systemIsDark(): boolean {
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** 外观模式落到具体的深浅：跟随系统就看系统现在是什么。 */
export function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  return mode === 'system' ? (systemIsDark() ? 'dark' : 'light') : mode;
}

/**
 * 把深浅和暗色风格写到 <html> 上：样式表里 [data-theme='dark'] 覆盖整套颜色变量，
 * [data-dark-style='mint'] 再把暗色换成薄荷绿那一套。
 * colorScheme 让原生控件（滚动条、输入框候选字、日期选择器）也跟着走，不留一条白边。
 */
export function applyTheme(mode: ThemeMode, darkStyle: DarkStyle): void {
  const resolved = resolveTheme(mode);
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.darkStyle = darkStyle;
  root.style.colorScheme = resolved;
}

/** 跟随系统时，系统切了深浅要立刻跟着换。返回取消订阅函数。 */
export function watchSystemTheme(mode: ThemeMode, darkStyle: DarkStyle): () => void {
  if (mode !== 'system') return () => undefined;
  const list = window.matchMedia('(prefers-color-scheme: dark)');
  const update = () => applyTheme(mode, darkStyle);
  list.addEventListener('change', update);
  return () => list.removeEventListener('change', update);
}

/** 深色界面配的默认代码配色。 */
const DEFAULT_DARK_CODE_THEME = 'github-dark';

/**
 * 代码配色的深浅和界面不一样时，返回界面那个深浅下的默认代码配色；一致时返回 null（不用动）。
 * 只在用户换外观模式时用：换过去代码区不会留一块反色的。
 */
export function codeThemeFor(mode: ThemeMode, current: string): string | null {
  const dark = resolveTheme(mode) === 'dark';
  if (codeTheme(current).dark === dark) return null;
  return dark ? DEFAULT_DARK_CODE_THEME : DEFAULT_CODE_THEME;
}

/**
 * 启动时用：代码配色还是没动过的默认浅色、界面却是深色，就换成默认的深色那套。
 * 用户自己挑过配色的不动（他可能就是想在深色界面里看浅色代码）。
 */
export function withMatchingCodeTheme(appearance: AppearancePrefs): AppearancePrefs {
  if (appearance.codeTheme !== DEFAULT_CODE_THEME) return appearance;
  const next = codeThemeFor(appearance.theme, appearance.codeTheme);
  return next ? { ...appearance, codeTheme: next } : appearance;
}

/**
 * 把三种字体写到根节点的 CSS 变量上，应用字号交给主进程整页缩放。
 * 浏览器预览里没有桌面壳、没法缩放：应用字号不生效，问答和代码字号照常。
 * syncZoom 只在用户改字号时给：启动那一次主进程已经按记住的缩放建好窗口，
 * 再同步一遍会把 cmd +/− 手动调的比例冲掉。
 */
export function applyTypography(typography: Typography, syncZoom = false): void {
  const bridge = window.xiaoheiDesktop;
  const style = document.documentElement.style;
  for (const [name, value] of Object.entries(typographyVars(typography, Boolean(bridge)))) {
    if (value === null) style.removeProperty(name);
    else style.setProperty(name, value);
  }
  if (syncZoom) void bridge?.setZoom(uiZoom(typography)).catch(() => undefined);
}

/**
 * 对话里浏览器卡片的显示比例：交给主进程去缩开着的卡片网页。
 * 浏览器预览里没有桌面壳，只改界面上的百分比，网页本身本来就不在那里。
 */
export function applyBrowserZoom(zoom: number): void {
  void window.xiaoheiDesktop?.setBrowserZoom(zoom).catch(() => undefined);
}

/** 侧栏「浏览器」页的显示比例：只缩用户自己开的标签，和对话里的卡片分开。 */
export function applyBrowserPageZoom(zoom: number): void {
  void window.xiaoheiDesktop?.setBrowserPageZoom(zoom).catch(() => undefined);
}
