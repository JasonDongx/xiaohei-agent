import { Check, Copy, Languages, Lightbulb, MessageSquarePlus, X, type LucideIcon } from 'lucide-react';

// 浮窗图标统一用 Lucide（ISC）。16px 下单线偏细，描边给 1.9 才清楚。
const shapes = {
  translate: Languages,
  explain: Lightbulb,
  // 带加号的方气泡：带着选中的文字去小黑接着问。
  ask: MessageSquarePlus,
  copy: Copy,
  check: Check,
  close: X,
} satisfies Record<string, LucideIcon>;

export type SelectionIconName = keyof typeof shapes;

export function SelIcon({ name, size = 16 }: { name: SelectionIconName; size?: number }) {
  const Shape = shapes[name];
  return <Shape className="sel-svg" size={size} strokeWidth={1.9} aria-hidden="true" focusable="false" />;
}
