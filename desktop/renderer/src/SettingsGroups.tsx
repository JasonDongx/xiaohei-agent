import { useRef, type KeyboardEvent } from 'react';
import { Icon, type IconName } from './Icon.tsx';

export type SettingsGroupId = 'general' | 'model' | 'selection' | 'capture' | 'appearance' | 'extend' | 'session' | 'keys' | 'about';

export type SettingsGroup = { id: SettingsGroupId; label: string; icon: IconName };

/** 设置页的分组，从左到右（窄窗口）或从上到下（宽窗口）的排列顺序。 */
export const SETTINGS_GROUPS: readonly SettingsGroup[] = [
  { id: 'general', label: '通用', icon: 'settings' },
  { id: 'model', label: '模型', icon: 'thinking' },
  { id: 'selection', label: '划词', icon: 'selection' },
  { id: 'capture', label: '截图', icon: 'capture' },
  { id: 'appearance', label: '外观', icon: 'palette' },
  { id: 'extend', label: '扩展', icon: 'blocks' },
  { id: 'session', label: '会话', icon: 'archive' },
  { id: 'keys', label: '快捷键', icon: 'keyboard' },
  { id: 'about', label: '关于', icon: 'info' },
];

export function settingsTabId(id: SettingsGroupId): string {
  return `settings-tab-${id}`;
}

export function settingsPanelId(id: SettingsGroupId): string {
  return `settings-panel-${id}`;
}

type SettingsGroupsProps = {
  value: SettingsGroupId;
  onChange(id: SettingsGroupId): void;
};

/**
 * 设置页的分组导航：一屏只看一组，点一下就切过去。
 * 宽窗口竖排在左边，窄窗口由 CSS 变成顶部横排；方向键、Home/End 也能切换。
 */
export function SettingsGroups({ value, onChange }: SettingsGroupsProps) {
  const buttons = useRef(new Map<SettingsGroupId, HTMLButtonElement>());

  function pick(index: number) {
    const target = SETTINGS_GROUPS[(index + SETTINGS_GROUPS.length) % SETTINGS_GROUPS.length];
    if (!target) return;
    onChange(target.id);
    buttons.current.get(target.id)?.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const step =
      event.key === 'ArrowDown' || event.key === 'ArrowRight'
        ? 1
        : event.key === 'ArrowUp' || event.key === 'ArrowLeft'
          ? -1
          : 0;
    let next: number | null = null;
    if (step !== 0) next = index + step;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = SETTINGS_GROUPS.length - 1;
    if (next === null) return;
    event.preventDefault();
    pick(next);
  }

  return (
    <div className="settings-groups" role="tablist" aria-label="设置分组" aria-orientation="vertical">
      {SETTINGS_GROUPS.map((group, index) => (
        <button
          key={group.id}
          ref={(element) => {
            if (element) buttons.current.set(group.id, element);
            else buttons.current.delete(group.id);
          }}
          type="button"
          role="tab"
          id={settingsTabId(group.id)}
          aria-selected={value === group.id}
          aria-controls={settingsPanelId(group.id)}
          tabIndex={value === group.id ? 0 : -1}
          className={`settings-group-link${value === group.id ? ' is-active' : ''}`}
          onClick={() => onChange(group.id)}
          onKeyDown={(event) => onKeyDown(event, index)}
        >
          <Icon name={group.icon} />
          {group.label}
        </button>
      ))}
    </div>
  );
}
