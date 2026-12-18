// 外观设置里的字体：应用字体（界面）、问答字体（提问、回答、输入框）、代码字体（代码、路径、命令）。
// 纯函数和数据，Host 用来校验存盘的值，主进程用来定启动时的缩放，界面用来生成 CSS 变量。

export type FontRole = 'ui' | 'prose' | 'code';

/** family 是某个预设的 id，或者「local:字体名」表示本机装的某个字体。size 是像素。 */
export type FontSetting = { family: string; size: number };

export type Typography = Record<FontRole, FontSetting>;

export type FontPreset = { id: string; name: string; hint: string; stack: string };

export const FONT_ROLES: readonly FontRole[] = ['ui', 'prose', 'code'];

// 每条栈都先排 macOS 自带的那几个，再排 Windows 自带的，最后兜底到 sans-serif / monospace。
const SYSTEM_UI =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Helvetica Neue", sans-serif';
const SYSTEM_MONO = '"SF Mono", SFMono-Regular, ui-monospace, Menlo, Consolas, "Cascadia Mono", monospace';
const SONGTI = '"Songti SC", "SimSun"';
/** 衬线体的英文后面接宋体补中文；本机字体后面接这一角色的默认字体补缺的字。 */
const FALLBACK: Record<FontRole, string> = { ui: SYSTEM_UI, prose: `${SONGTI}, ${SYSTEM_UI}`, code: SYSTEM_MONO };

/**
 * 字体名都在 macOS 上按名字解析过。思源宋体要用户自己装，没装就退到宋体。
 * 问答字体的 default 表示跟应用字体一样（stack 为空，不覆盖）。
 */
export const FONT_PRESETS: Record<FontRole, readonly FontPreset[]> = {
  ui: [
    { id: 'system', name: '系统默认', hint: 'SF Pro + 苹方', stack: SYSTEM_UI },
    { id: 'helvetica', name: 'Helvetica Neue', hint: '英文更圆；中文用苹方 / 微软雅黑', stack: '"Helvetica Neue", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif' },
    { id: 'avenir', name: 'Avenir Next', hint: '几何感；中文用苹方 / 微软雅黑', stack: '"Avenir Next", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif' },
  ],
  prose: [
    { id: 'default', name: '跟应用字体一致', hint: '无衬线', stack: '' },
    {
      id: 'noto-serif',
      name: '思源宋体',
      hint: 'Noto Serif SC，需自行安装；没装时用宋体',
      stack: `"Noto Serif SC", "Noto Serif CJK SC", "Source Han Serif SC", ${SONGTI}, serif`,
    },
    { id: 'songti', name: '宋体', hint: 'macOS 是 Songti SC，Windows 是 SimSun', stack: `${SONGTI}, serif` },
    { id: 'iowan', name: 'Iowan Old Style', hint: '英文有书卷气；中文用宋体', stack: `"Iowan Old Style", ${SONGTI}, serif` },
    { id: 'charter', name: 'Charter', hint: '为屏幕阅读设计；中文用宋体', stack: `Charter, ${SONGTI}, serif` },
  ],
  code: [
    { id: 'sf-mono', name: 'SF Mono', hint: '系统自带', stack: SYSTEM_MONO },
    { id: 'menlo', name: 'Menlo', hint: '系统自带，字面略宽', stack: `Menlo, ${SYSTEM_MONO}` },
    { id: 'monaco', name: 'Monaco', hint: '系统自带，老派', stack: `Monaco, ${SYSTEM_MONO}` },
  ],
};

/** 每个角色的字号范围和默认值。默认值就是加这个设置之前的字号。 */
export const FONT_SIZES: Record<FontRole, { min: number; max: number; default: number }> = {
  ui: { min: 12, max: 16, default: 13 },
  prose: { min: 13, max: 20, default: 15 },
  code: { min: 11, max: 18, default: 12.5 },
};
export const FONT_SIZE_STEP = 0.5;

export const LOCAL_FONT_PREFIX = 'local:';
/** 本机字体名：字母、数字（含中文）、空格和少数几个符号。不许引号、分号、括号以外的标点，免得拼进 CSS 出事。 */
const LOCAL_FONT_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._&+'()-]{0,79}$/u;

export const DEFAULT_TYPOGRAPHY: Typography = {
  ui: { family: 'system', size: FONT_SIZES.ui.default },
  prose: { family: 'default', size: FONT_SIZES.prose.default },
  code: { family: 'sf-mono', size: FONT_SIZES.code.default },
};

/** 旧版本只存了问答字体的预设（readingFont），没有 typography 时拿它补上。 */
export function cleanTypography(value: unknown, legacyReadingFont?: unknown): Typography {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const result = {} as Typography;
  for (const role of FONT_ROLES) {
    const raw = record[role];
    const setting = raw && typeof raw === 'object' ? (raw as { family?: unknown; size?: unknown }) : {};
    const fallbackFamily = role === 'prose' && !record.prose ? legacyReadingFont : undefined;
    result[role] = {
      family: cleanFamily(role, setting.family ?? fallbackFamily),
      size: cleanSize(role, setting.size),
    };
  }
  return result;
}

function cleanFamily(role: FontRole, value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_TYPOGRAPHY[role].family;
  if (FONT_PRESETS[role].some((preset) => preset.id === value)) return value;
  const local = localFontName(value);
  return local ? `${LOCAL_FONT_PREFIX}${local}` : DEFAULT_TYPOGRAPHY[role].family;
}

/** 夹到范围里，按 0.5 取整。不是数字就用默认值。 */
export function cleanSize(role: FontRole, value: unknown): number {
  const range = FONT_SIZES[role];
  if (typeof value !== 'number' || !Number.isFinite(value)) return range.default;
  const rounded = Math.round(value / FONT_SIZE_STEP) * FONT_SIZE_STEP;
  return Math.min(range.max, Math.max(range.min, rounded));
}

/** 「local:字体名」里的字体名；格式不对返回 null。 */
export function localFontName(family: string): string | null {
  if (!family.startsWith(LOCAL_FONT_PREFIX)) return null;
  const name = family.slice(LOCAL_FONT_PREFIX.length).trim();
  return LOCAL_FONT_NAME.test(name) ? name : null;
}

/** 写进 CSS 的 font-family。问答字体选「跟应用字体一致」时是空串，由调用方不覆盖 --prose。 */
export function fontStack(role: FontRole, family: string): string {
  const local = localFontName(family);
  if (local) return `"${local}", ${FALLBACK[role]}`;
  const preset = FONT_PRESETS[role].find((item) => item.id === family) ?? FONT_PRESETS[role][0]!;
  return preset.stack;
}

/** 界面上显示的名字：预设名，或者本机字体名。 */
export function familyLabel(role: FontRole, family: string): string {
  return localFontName(family) ?? FONT_PRESETS[role].find((preset) => preset.id === family)?.name ?? family;
}

/** 应用字号靠整页缩放实现（图标、间距跟着一起放大，不会挤）。返回缩放倍数。 */
export function uiZoom(typography: Typography): number {
  return round(typography.ui.size / FONT_SIZES.ui.default);
}

/**
 * 手动缩放（cmd +/−）的范围：比应用字号的 0.9～1.25 宽得多，
 * 缩到一屏看全局、放大给旁边的人看都够用；再往外就小得看不清、大得没法用了。
 */
export const PAGE_ZOOM_RANGE = { min: 0.5, max: 3 } as const;
/** cmd +/− 一档放大多少，和 Chromium 的 zoomLevel 一致（每档 20%）。 */
export const PAGE_ZOOM_STEP = 1.2;

/** 手动缩放值：不像数字的当作没调过；越界的收到边界，重启后还落在能看的范围里。 */
export function cleanPageZoom(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return round(Math.min(PAGE_ZOOM_RANGE.max, Math.max(PAGE_ZOOM_RANGE.min, value)));
}

/**
 * 页面实际用的缩放：手动调过就用手动值（cmd +/− 记下来的），没调过就跟应用字号走。
 * 桌面端每次启动 Host 换一个随机端口，Chromium 按 origin 存的 zoom 留不住，所以得自己记。
 */
export function pageZoom(typography: Typography, manual: number | null): number {
  return cleanPageZoom(manual) ?? uiZoom(typography);
}

/** cmd +/−/0 之后的新缩放；不是缩放键时返回 null。 */
export function steppedZoom(current: number, key: string): number | null {
  if (key === '=' || key === '+') return cleanPageZoom(current * PAGE_ZOOM_STEP);
  if (key === '-') return cleanPageZoom(current / PAGE_ZOOM_STEP);
  if (key === '0') return 1;
  return null;
}

/** 页面缩放算不算手动调的：和字号算出来的一样就不算，继续跟字号走（存 null）。 */
export function manualPageZoom(current: number, uiZoomFactor: number): number | null {
  return Math.abs(current - uiZoomFactor) < 0.001 ? null : cleanPageZoom(current);
}

/**
 * 界面要设的 CSS 变量。问答和代码的字号写成相对默认字号的倍数（--prose-scale、--code-scale），
 * 并且除掉整页缩放：调大应用字号时，问答和代码还是你选的那个像素大小。
 * zoomed 为 false（浏览器预览里没法缩放）时不除。
 */
export function typographyVars(typography: Typography, zoomed: boolean): Record<string, string | null> {
  const zoom = zoomed ? uiZoom(typography) : 1;
  const prose = fontStack('prose', typography.prose.family);
  return {
    '--ui': fontStack('ui', typography.ui.family),
    '--mono': fontStack('code', typography.code.family),
    // null：去掉覆盖，回到 base.css 里的 var(--ui)。
    '--prose': prose || null,
    '--prose-scale': String(round(typography.prose.size / FONT_SIZES.prose.default / zoom)),
    '--code-scale': String(round(typography.code.size / FONT_SIZES.code.default / zoom)),
  };
}

/** 留 6 位小数：15px × 倍数要能乘回整数像素，4 位会差出 0.0005px。 */
function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}
