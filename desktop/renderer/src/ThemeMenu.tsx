import { CODE_THEMES } from '../../../src/desktop/code-themes.ts';
import { Icon } from './Icon.tsx';
import { Picker, type PickerOption } from './Picker.tsx';

const OPTIONS: readonly PickerOption<string>[] = CODE_THEMES.map((theme) => ({
  value: theme.id,
  label: theme.name,
  hint: `${theme.dark ? '深色' : '浅色'} · ${theme.maker}${theme.lowContrast ? ' · 对比度偏低' : ''}`,
  swatches: [theme.editor.bg, theme.syntax.keyword, theme.syntax.string, theme.syntax.function, theme.syntax.type],
}));

/** 预览工具栏上的代码配色菜单：看着代码就能换，和设置页里的是同一个设置。 */
export function ThemeMenu({ value, onChange }: { value: string; onChange(id: string): void }) {
  return (
    <Picker label="代码配色" className="pv-icon" title="代码配色" value={value} options={OPTIONS} onChange={onChange}>
      <Icon name="palette" />
    </Picker>
  );
}
