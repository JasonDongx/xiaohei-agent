/**
 * 手机上的字体大小：四档，存在这台手机的 localStorage 里（每台手机各自的习惯，不跟电脑走）。
 * 靠根节点上的 CSS 变量生效：界面字号都写成 `calc(Npx * var(--m-scale))`，回复里的 Markdown 用共用样式里
 * 现成的 `--prose-scale` / `--code-scale`，所以一处改，处处跟着变，不用逐个组件传。
 */

export type FontStep = { id: string; label: string; scale: number };

export const FONT_STEPS: readonly FontStep[] = [
  { id: 'small', label: '小', scale: 0.9 },
  { id: 'standard', label: '标准', scale: 1 },
  { id: 'large', label: '大', scale: 1.15 },
  { id: 'xlarge', label: '特大', scale: 1.3 },
];

export const DEFAULT_FONT_STEP = 'standard';
const STORAGE_KEY = 'xiaohei-font-scale';

/** 存的值不认识（被改坏、以后删了某一档）就用标准。 */
export function fontStep(id: string | null | undefined): FontStep {
  return FONT_STEPS.find((step) => step.id === id) ?? FONT_STEPS.find((step) => step.id === DEFAULT_FONT_STEP)!;
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

/** 读这台手机选的档位。隐私模式等读不了存储的场合也不报错。 */
export function readFontStep(storage: StorageLike | undefined = safeStorage()): FontStep {
  try {
    return fontStep(storage?.getItem(STORAGE_KEY));
  } catch {
    return fontStep(undefined);
  }
}

export function saveFontStep(id: string, storage: StorageLike | undefined = safeStorage()): void {
  try {
    storage?.setItem(STORAGE_KEY, fontStep(id).id);
  } catch {
    // 存不了：这次打开期间照样生效，下次回到标准，不值得为它报错。
  }
}

/** 把档位写到根节点的 CSS 变量上（CSSOM，不是内联样式属性，页面的 CSP 放行）。 */
export function applyFontStep(step: FontStep, root: HTMLElement = document.documentElement): void {
  const value = String(step.scale);
  root.style.setProperty('--m-scale', value);
  root.style.setProperty('--prose-scale', value);
  root.style.setProperty('--code-scale', value);
}

function safeStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}
