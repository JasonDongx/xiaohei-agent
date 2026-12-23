import { useEffect, useState } from 'react';
import { CODE_THEMES, type CodeTheme, type SyntaxRole } from '../../../src/desktop/code-themes.ts';
import type { AppearancePrefs, DarkStyle, ThemeMode } from '../../../src/desktop/protocol.ts';
import {
  DEFAULT_TYPOGRAPHY,
  FONT_SIZES,
  FONT_SIZE_STEP,
  cleanSize,
  type FontRole,
  type Typography,
} from '../../../src/desktop/typography.ts';
import { BrowserZoomControl } from './BrowserZoomControl.tsx';
import { FontPicker } from './FontPicker.tsx';
import { Icon, type IconName } from './Icon.tsx';
import { SettingsBlock } from './SettingsBlock.tsx';

type AppearanceSettingsProps = {
  appearance: AppearancePrefs;
  onAppearance(patch: Partial<AppearancePrefs>): void;
};

const MODES: { mode: ThemeMode; label: string; icon: IconName }[] = [
  { mode: 'system', label: '跟随系统', icon: 'system' },
  { mode: 'light', label: '亮色', icon: 'light' },
  { mode: 'dark', label: '暗色', icon: 'dark' },
];

const DARK_STYLES: { style: DarkStyle; label: string; swatch: string }[] = [
  { style: 'gray', label: '中性灰', swatch: '#171717' },
  { style: 'mint', label: '薄荷绿', swatch: '#131715' },
];

const ROLES: { role: FontRole; title: string; hint: string; sample: string }[] = [
  { role: 'ui', title: '应用字体', hint: '侧栏、按钮、菜单、设置这些界面文字。字号会连图标和间距一起缩放。', sample: '新会话 · 设置 · 已同步 main · Aa 0123' },
  { role: 'prose', title: '问答字体', hint: '你的提问、小黑的回答、输入框，以及划词浮窗和预览里的 Markdown。', sample: '改好了，测试全过。The quick brown fox · 0123' },
  { role: 'code', title: '代码字体', hint: '代码预览、对比、回答里的代码块和工具输出；路径、命令这类等宽文字也跟着换。', sample: 'const answer = 42; // 小黑 0O1lI' },
];

/** 系统现在是不是深色：跟随系统时，系统切了深浅，这个开关要跟着出现 / 收起。 */
function useSystemDark(): boolean {
  const [dark, setDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const list = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setDark(list.matches);
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, []);
  return dark;
}

/**
 * 设置页的「外观」：外观模式、暗色风格、三种字体（字体 + 字号）和代码配色。
 * 改了马上生效（根节点的 CSS 变量 + 主窗口缩放），同时存进 Host 的 ui-prefs.json。
 */
export function AppearanceSettings({ appearance, onAppearance }: AppearanceSettingsProps) {
  const { typography } = appearance;
  const changed = JSON.stringify(typography) !== JSON.stringify(DEFAULT_TYPOGRAPHY);
  // 暗色风格只在暗色下有意义：现在是亮色就先不摆出来。
  const systemDark = useSystemDark();
  const isDark = appearance.theme === 'dark' || (appearance.theme === 'system' && systemDark);

  function setFont(role: FontRole, patch: Partial<Typography[FontRole]>) {
    onAppearance({ typography: { ...typography, [role]: { ...typography[role], ...patch } } });
  }

  const light = CODE_THEMES.filter((theme) => !theme.dark);
  const dark = CODE_THEMES.filter((theme) => theme.dark);

  return (
    <>
      <SettingsBlock
        title="外观模式"
        hint="跟随系统，或固定成亮色 / 暗色。改了马上生效；代码配色会跟着换成同一深浅的默认那套，想单独挑在下面。"
      >
        <div className="settings-card">
          <div className="settings-row">
            <div className="settings-text">
              <strong>深浅</strong>
              <span>跟随系统时，系统切到深色小黑也跟着切。</span>
            </div>
            <div className="mode-seg" role="radiogroup" aria-label="外观模式">
              {MODES.map(({ mode, label, icon }) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={appearance.theme === mode}
                  className={`mode-option${appearance.theme === mode ? ' is-active' : ''}`}
                  onClick={() => onAppearance({ theme: mode })}
                >
                  <Icon name={icon} />
                  {label}
                </button>
              ))}
            </div>
          </div>
          {isDark ? (
            <div className="settings-row">
              <div className="settings-text">
                <strong>暗色风格</strong>
                <span>中性灰不带色相；薄荷绿是偏绿的一套暗色，留着对比用。</span>
              </div>
              <div className="mode-seg" role="radiogroup" aria-label="暗色风格">
                {DARK_STYLES.map(({ style, label, swatch }) => (
                  <button
                    key={style}
                    type="button"
                    role="radio"
                    aria-checked={appearance.darkStyle === style}
                    className={`mode-option${appearance.darkStyle === style ? ' is-active' : ''}`}
                    onClick={() => onAppearance({ darkStyle: style })}
                  >
                    <span className="mode-swatch" style={{ background: swatch }} aria-hidden="true" />
                    {label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </SettingsBlock>

      <SettingsBlock title="字体" hint="给界面、问答和代码各选一种字体和字号，下面的例句用的就是选中的字体。">
        <div className="settings-card">
          {ROLES.map(({ role, title, hint, sample }) => (
            <div key={role} className="settings-row font-row">
              <div className="font-row-head">
                <strong>{title}</strong>
                <span>{hint}</span>
              </div>
              <div className="font-row-controls">
                <FontPicker role={role} value={typography[role].family} sample={sample} onChange={(family) => setFont(role, { family })} />
                <SizeStepper role={role} value={typography[role].size} onChange={(size) => setFont(role, { size })} />
              </div>
              <p className={`font-row-sample is-${role}`}>{sample}</p>
            </div>
          ))}
          {changed ? (
            <div className="settings-row font-row-foot">
              <span>{typography.ui.size !== FONT_SIZES.ui.default && !window.xiaoheiDesktop ? '应用字号只在桌面应用里生效。' : ''}</span>
              <button type="button" className="settings-button is-quiet" onClick={() => onAppearance({ typography: DEFAULT_TYPOGRAPHY })}>
                字体恢复默认
              </button>
            </div>
          ) : null}
        </div>
      </SettingsBlock>

      <SettingsBlock
        title="内置浏览器"
        hint="对话里的浏览器卡片和侧栏「浏览器」页各记各的比例。网页缩了只是看得更多，卡片和窗口不变；AI 读页面、点按钮走的是页面结构，不受显示比例影响。应用里的链接默认在「浏览器」页打开；按住 ⌘ / Ctrl 点链接，改用系统默认浏览器。"
      >
        <div className="settings-card">
          <div className="settings-row font-row">
            <div className="font-row-head">
              <strong>对话里的浏览器卡片</strong>
              <span>AI 打开网页时用的比例，默认 80%。点中间的百分比回到 100%。</span>
            </div>
            <div className="font-row-controls">
              <BrowserZoomControl value={appearance.browserZoom} onChange={(browserZoom) => onAppearance({ browserZoom })} />
            </div>
          </div>
          <div className="settings-row font-row">
            <div className="font-row-head">
              <strong>「浏览器」页</strong>
              <span>你自己打开的「浏览器」页，默认 100%，调过会记住。点中间的百分比回到 100%。</span>
            </div>
            <div className="font-row-controls">
              <BrowserZoomControl value={appearance.browserPageZoom} onChange={(browserPageZoom) => onAppearance({ browserPageZoom })} />
            </div>
          </div>
        </div>
      </SettingsBlock>

      <SettingsBlock
        title="代码配色"
        hint="代码预览和对比视图用。都是各家官方的配色；只染代码区，界面本身的深浅在上面「外观模式」里选。"
      >
        <div className="theme-groups">
          <ThemeGrid label="浅色" themes={light} value={appearance.codeTheme} onPick={(codeTheme) => onAppearance({ codeTheme })} />
          <ThemeGrid label="深色" themes={dark} value={appearance.codeTheme} onPick={(codeTheme) => onAppearance({ codeTheme })} />
        </div>
      </SettingsBlock>
    </>
  );
}

function SizeStepper({ role, value, onChange }: { role: FontRole; value: number; onChange(size: number): void }) {
  const { min, max, default: initial } = FONT_SIZES[role];
  const step = (delta: number) => onChange(cleanSize(role, value + delta));
  return (
    <div className="size-stepper" role="group" aria-label="字号">
      <button type="button" aria-label="字号调小" title="调小" disabled={value <= min} onClick={() => step(-FONT_SIZE_STEP)}>
        <Icon name="minus" />
      </button>
      <button
        type="button"
        className="size-stepper-value"
        title={value === initial ? `默认 ${initial}px` : `点击恢复默认 ${initial}px`}
        aria-label={`字号 ${value} 像素，点击恢复默认`}
        onClick={() => onChange(initial)}
      >
        {value}
        <small>px</small>
      </button>
      <button type="button" aria-label="字号调大" title="调大" disabled={value >= max} onClick={() => step(FONT_SIZE_STEP)}>
        <Icon name="plus" />
      </button>
    </div>
  );
}

function ThemeGrid({ label, themes, value, onPick }: { label: string; themes: readonly CodeTheme[]; value: string; onPick(id: string): void }) {
  return (
    <div className="theme-group">
      <p className="theme-group-label">{label}</p>
      <div className="theme-grid" role="radiogroup" aria-label={`${label}代码配色`}>
        {themes.map((theme) => (
          <button
            key={theme.id}
            type="button"
            role="radio"
            aria-checked={theme.id === value}
            className={`theme-card${theme.id === value ? ' is-active' : ''}`}
            onClick={() => onPick(theme.id)}
          >
            <ThemeSample theme={theme} />
            <span className="theme-card-name">
              <strong>{theme.name}</strong>
              <span>{theme.lowContrast ? `${theme.maker} · 对比度偏低` : theme.maker}</span>
            </span>
            {theme.id === value ? <Icon name="check" className="theme-card-check" /> : null}
          </button>
        ))}
      </div>
    </div>
  );
}

type Token = readonly [SyntaxRole | null, string];

// 一小段代码，主要的语法角色都露个面。
const SAMPLE: readonly (readonly Token[])[] = [
  [['comment', '// 读完再改，别猜']],
  [['keyword', 'export function '], ['function', 'load'], ['punctuation', '('], ['variable', 'p'], ['punctuation', ': '], ['type', 'Path'], ['punctuation', ') {']],
  [[null, '  '], ['keyword', 'const '], ['definition', 'text'], ['operator', ' = '], ['function', 'read'], ['punctuation', '('], ['variable', 'p'], ['punctuation', ', '], ['string', "'utf8'"], ['punctuation', ');']],
  [[null, '  '], ['keyword', 'return '], ['variable', 'text'], ['punctuation', '.'], ['property', 'size'], ['operator', ' > '], ['number', '1024'], ['punctuation', ';']],
  [['punctuation', '}']],
];

function ThemeSample({ theme }: { theme: CodeTheme }) {
  return (
    <span className="theme-sample" style={{ background: theme.editor.bg, color: theme.editor.fg }} aria-hidden="true">
      {SAMPLE.map((line, index) => (
        <span key={index} className="theme-sample-line">
          <span className="theme-sample-gutter" style={{ color: theme.editor.gutter, borderRightColor: theme.editor.rail }}>
            {index + 1}
          </span>
          <span>
            {line.map(([role, text], part) => (
              <span key={part} style={role ? { color: theme.syntax[role] } : undefined}>
                {text}
              </span>
            ))}
          </span>
        </span>
      ))}
    </span>
  );
}
