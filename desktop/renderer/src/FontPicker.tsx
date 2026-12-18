import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  FONT_PRESETS,
  LOCAL_FONT_PREFIX,
  familyLabel,
  fontStack,
  localFontName,
  type FontRole,
} from '../../../src/desktop/typography.ts';
import { Icon } from './Icon.tsx';

type FontPickerProps = {
  role: FontRole;
  value: string;
  /** 预览区的样例文字。 */
  sample: string;
  onChange(family: string): void;
};

type LocalFonts = { status: 'idle' | 'loading' } | { status: 'ready'; families: string[] } | { status: 'error'; message: string };

/** 读一次本机字体，整个应用共用（第一次要 0.5～1 秒）。 */
let localFontsTask: Promise<string[]> | null = null;

function loadLocalFonts(): Promise<string[]> {
  const query = (window as Window & { queryLocalFonts?: () => Promise<{ family: string }[]> }).queryLocalFonts;
  if (!query) return Promise.reject(new Error('这个环境读不到本机字体'));
  localFontsTask ??= query()
    .then((fonts) => [...new Set(fonts.map((font) => font.family))].filter((name) => localFontName(LOCAL_FONT_PREFIX + name)))
    .then((names) => names.sort((a, b) => a.localeCompare(b, 'zh-CN')))
    .catch((error: unknown) => {
      localFontsTask = null;
      throw error;
    });
  return localFontsTask;
}

/** 符号字体的字母位上是图案，量出来也「等宽」，单独排除。 */
const SYMBOL_FONTS = /^(Wingdings|Webdings|Symbol|Zapf ?Dingbats|Bodoni Ornaments|Apple Symbols|Noto Sans Symbols|Marlett)/i;

/** 等宽字体：同字号下 i 和 W 一样宽。字体缺拉丁字形时会退到衬线体，自然判成不等宽。结果缓存。 */
const monoCache = new Map<string, boolean>();
function isMonospace(family: string): boolean {
  if (SYMBOL_FONTS.test(family)) return false;
  const cached = monoCache.get(family);
  if (cached !== undefined) return cached;
  const context = document.createElement('canvas').getContext('2d');
  if (!context) return true;
  context.font = `20px "${family}", serif`;
  const narrow = context.measureText('iiiiiiiiii').width;
  const wide = context.measureText('WWWWWWWWWW').width;
  const result = Math.abs(narrow - wide) < 1;
  monoCache.set(family, result);
  return result;
}

const GAP = 6;
const MARGIN = 10;

/**
 * 选字体：上面是预设，下面是本机装的字体（可以搜，代码字体默认只列等宽的）。
 * 列表里的名字用界面字体显示，免得一下加载几百个字体；悬停或键盘移到哪个，底下的预览就换成哪个。
 */
export function FontPicker({ role, value, sample, onChange }: FontPickerProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  function close(refocus: boolean) {
    setOpen(false);
    if (refocus) triggerRef.current?.focus({ preventScroll: true });
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`font-picker-trigger${open ? ' is-open' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="font-picker-name">{familyLabel(role, value)}</span>
        <Icon name="chevron" />
      </button>
      {open ? (
        <FontMenu
          id={menuId}
          role={role}
          value={value}
          sample={sample}
          anchor={triggerRef.current}
          onClose={close}
          onPick={(family) => {
            close(true);
            if (family !== value) onChange(family);
          }}
        />
      ) : null}
    </>
  );
}

function FontMenu(props: {
  id: string;
  role: FontRole;
  value: string;
  sample: string;
  anchor: HTMLButtonElement | null;
  onClose(refocus: boolean): void;
  onPick(family: string): void;
}) {
  const { role, anchor, onClose } = props;
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [at, setAt] = useState<{ left: number; top: number; maxHeight: number } | null>(null);
  const [fonts, setFonts] = useState<LocalFonts>({ status: 'idle' });
  const [query, setQuery] = useState('');
  const [monoOnly, setMonoOnly] = useState(role === 'code');
  const [hovered, setHovered] = useState(props.value);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    const width = menu.offsetWidth;
    const below = window.innerHeight - rect.bottom - GAP - MARGIN;
    const above = rect.top - GAP - MARGIN;
    const down = below >= 360 || below >= above;
    const maxHeight = Math.min(520, down ? below : above);
    const left = Math.max(MARGIN, Math.min(rect.left, window.innerWidth - width - MARGIN));
    setAt({ left, top: down ? rect.bottom + GAP : rect.top - GAP - Math.min(maxHeight, menu.offsetHeight), maxHeight });
  }, [anchor, fonts.status]);

  useEffect(() => {
    searchRef.current?.focus({ preventScroll: true });
    setFonts({ status: 'loading' });
    loadLocalFonts()
      .then((families) => setFonts({ status: 'ready', families }))
      .catch((error: unknown) => setFonts({ status: 'error', message: error instanceof Error ? error.message : String(error) }));
  }, []);

  useEffect(() => {
    function onPointerDown(event: PointerEvent) {
      const target = event.target as Node | null;
      if (!target || menuRef.current?.contains(target) || anchor?.contains(target)) return;
      onClose(false);
    }
    const bail = () => onClose(false);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', bail);
    window.addEventListener('blur', bail);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', bail);
      window.removeEventListener('blur', bail);
    };
  }, [anchor, onClose]);

  const needle = query.trim().toLowerCase();
  // 预设的名字和说明都参与搜索：搜 Song 能找到「宋体（Songti SC）」。
  const presets = FONT_PRESETS[role].filter(
    (preset) => !needle || preset.name.toLowerCase().includes(needle) || preset.hint.toLowerCase().includes(needle),
  );
  const locals = useMemo(() => {
    if (fonts.status !== 'ready') return [];
    // 和预设同名的（Menlo、Monaco）不再列一遍。
    const presetNames = new Set(FONT_PRESETS[role].map((preset) => preset.name.toLowerCase()));
    return fonts.families.filter(
      (name) =>
        !presetNames.has(name.toLowerCase()) &&
        (!needle || name.toLowerCase().includes(needle)) &&
        (!monoOnly || isMonospace(name)),
    );
  }, [fonts, needle, monoOnly, role]);

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      onClose(true);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [])];
      if (items.length === 0) return;
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'ArrowDown' ? (index + 1) % items.length : index <= 0 ? items.length - 1 : index - 1;
      items[next]?.focus();
      items[next]?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Tab') {
      onClose(true);
      return;
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  const option = (family: string, label: string, hint?: string) => {
    const checked = family === props.value;
    return (
      <button
        key={family}
        type="button"
        role="option"
        aria-selected={checked}
        className={`font-option${checked ? ' is-checked' : ''}`}
        onClick={() => props.onPick(family)}
        onMouseEnter={() => setHovered(family)}
        onFocus={() => setHovered(family)}
      >
        <span className="font-option-text">
          <span className="font-option-label">{label}</span>
          {hint ? <span className="font-option-hint">{hint}</span> : null}
        </span>
        {checked ? <Icon name="check" className="font-option-check" /> : null}
      </button>
    );
  };

  const previewStack = fontStack(role, hovered) || 'var(--ui)';

  return createPortal(
    <div
      ref={menuRef}
      id={props.id}
      className="font-menu"
      role="dialog"
      aria-label="选择字体"
      style={{ left: at?.left ?? 0, top: at?.top ?? 0, maxHeight: at?.maxHeight, visibility: at ? 'visible' : 'hidden' }}
      onKeyDown={onKeyDown}
    >
      <div className="font-menu-search">
        <Icon name="search" />
        <input
          ref={searchRef}
          type="search"
          value={query}
          placeholder="搜索字体"
          aria-label="搜索字体"
          spellCheck={false}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="font-menu-list" role="listbox" aria-label="字体">
        {presets.length > 0 ? <p className="font-menu-group">推荐</p> : null}
        {presets.map((preset) => option(preset.id, preset.name, preset.hint))}
        <p className="font-menu-group">
          <span>本机字体</span>
          {role === 'code' ? (
            <label className="font-menu-filter">
              <input type="checkbox" checked={monoOnly} onChange={(event) => setMonoOnly(event.target.checked)} />
              只看等宽
            </label>
          ) : null}
        </p>
        {fonts.status === 'loading' || fonts.status === 'idle' ? <p className="font-menu-note">读取中…</p> : null}
        {fonts.status === 'error' ? <p className="font-menu-note">{fonts.message}</p> : null}
        {fonts.status === 'ready' && locals.length === 0 ? <p className="font-menu-note">没有匹配的字体</p> : null}
        {locals.map((name) => option(`${LOCAL_FONT_PREFIX}${name}`, name))}
      </div>
      <p className="font-menu-preview" style={{ fontFamily: previewStack }} aria-hidden="true">
        {props.sample}
      </p>
    </div>,
    document.body,
  );
}
