import { Icon } from './Icon.tsx';
import { platformKeys } from './platform-keys.ts';

/**
 * 侧边栏开关。
 * 浏览器页和代码预览页的顶栏整条可以拖窗口，按钮要放进顶栏里（跟着顶栏排版）才点得到，也才不会压着标签；
 * 设置、定时、记忆这些没顶栏的页面用 floated 版，收起后 fixed 贴在窗口左上角、红绿灯右边。
 */
export function SidebarToggle({
  open,
  floated = false,
  onToggle,
}: {
  /** 侧栏现在展开着没有；不传时按「展开」画（floated 版只在收起时出现）。 */
  open?: boolean;
  floated?: boolean;
  onToggle(): void;
}) {
  const isOpen = open === true;
  return (
    <button
      type="button"
      className={`sidebar-toggle${floated ? ' is-floated' : ''}${isOpen ? ' is-open' : ''}`}
      title={isOpen ? `收起侧边栏（${platformKeys('⌘B')}）` : `展开侧边栏（${platformKeys('⌘B')}）`}
      aria-label={isOpen ? '收起侧边栏' : '展开侧边栏'}
      aria-pressed={isOpen}
      onClick={onToggle}
    >
      <Icon name="panelLeft" />
    </button>
  );
}
