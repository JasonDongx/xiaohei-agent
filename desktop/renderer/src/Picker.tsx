import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from './Icon.tsx';
import { placePicker, type PickerPlacement } from './picker-place.ts';

/**
 * 自绘的下拉选择。原生 select 在 macOS 上会把当前项盖在按钮上弹出，位置跟着选中项上下跳，
 * 样式也改不了；这里改成按钮 + 挂在 body 上的菜单，默认从按钮上方弹出（输入框在窗口底部）。
 */

/** 一个可选的值。hint 是第二行的小字说明，title 是悬停提示（完整 id、路径之类）。 */
export type PickerOption<T extends string> = {
  value: T;
  label: string;
  /** 分组标题（模型菜单按供应商分组）；相邻且相同的值只显示一次标题。 */
  group?: string;
  hint?: string;
  icon?: IconName;
  /** 自定义图片图标（比如指挥官 logo）；给了就优先于 icon。 */
  image?: string;
  title?: string;
  /** 一排小色块，放在名字前面（代码配色菜单用）：第一个是底色，后面几个画在它上面。 */
  swatches?: readonly string[];
};

/** 分隔线下面的动作，比如「添加仓库…」：点了只执行，不算选中某个值。 */
export type PickerAction = { key: string; label: string; icon: IconName; run(): void };

type PickerProps<T extends string> = {
  /** 这个下拉是干什么的，读屏和菜单名用，比如「选择模型」。 */
  label: string;
  /** 按钮的样式由调用方给，菜单的样式在 picker.css。 */
  className: string;
  title?: string;
  value: T;
  options: readonly PickerOption<T>[];
  actions?: readonly PickerAction[];
  disabled?: boolean;
  onChange(value: T): void;
  /** 按钮里显示的内容。 */
  children: ReactNode;
};

const ITEM_SELECTOR = '[role="menuitemradio"], [role="menuitem"]';

export function Picker<T extends string>(props: PickerProps<T>) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const current = props.options.find((option) => option.value === props.value);

  // 开始跑以后按钮会变成不可用，开着的菜单跟着收起。
  useEffect(() => {
    if (props.disabled) setOpen(false);
  }, [props.disabled]);

  /** refocus：选完、Esc、Tab 时把焦点还给按钮；点了别处就让焦点留在别处。 */
  function close(refocus: boolean) {
    setOpen(false);
    if (refocus) triggerRef.current?.focus({ preventScroll: true });
  }

  function onTriggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    // 别让会话区的上键监听把「跟随到底」松开。
    event.stopPropagation();
    setOpen(true);
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`${props.className}${open ? ' is-open' : ''}`}
        title={props.title}
        aria-label={current ? `${props.label}：${current.label}` : props.label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={props.disabled}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={onTriggerKeyDown}
      >
        {props.children}
      </button>
      {open ? (
        <PickerMenu
          id={menuId}
          label={props.label}
          anchor={triggerRef.current}
          value={props.value}
          options={props.options}
          actions={props.actions ?? []}
          onClose={close}
          onPick={(value) => {
            close(true);
            if (value !== props.value) props.onChange(value);
          }}
        />
      ) : null}
    </>
  );
}

function PickerMenu<T extends string>(props: {
  id: string;
  label: string;
  anchor: HTMLButtonElement | null;
  value: T;
  options: readonly PickerOption<T>[];
  actions: readonly PickerAction[];
  onClose(refocus: boolean): void;
  onPick(value: T): void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  /** 量出实际尺寸前先藏起来，不然会在左上角闪一下。 */
  const [at, setAt] = useState<PickerPlacement | null>(null);
  const { anchor, onClose } = props;

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    const style = getComputedStyle(menu);
    // 菜单身上挂着 CSS 的 max-height，被截住时量到的高度只有上限那么多；
    // 自然高度得看 scrollHeight（含 padding，不含边框），不然按截短的高度定 top，
    // 菜单实际长回去就会往下压住按钮、一路顶到窗口顶。
    const border = (Number.parseFloat(style.borderTopWidth) || 0) + (Number.parseFloat(style.borderBottomWidth) || 0);
    const natural = menu.scrollHeight + border;
    // 高度上限由 CSS 的 --picker-cap 定（看不到就是没有上限）。
    const cap = Number.parseFloat(style.getPropertyValue('--picker-cap')) || Number.POSITIVE_INFINITY;
    const { width } = menu.getBoundingClientRect();
    setAt(placePicker(rect, natural, width, { width: window.innerWidth, height: window.innerHeight }, cap));
  }, [anchor]);

  // 摆好位置再把焦点放到当前项上（藏着的元素拿不到焦点），上下键可以直接走。
  const placed = at !== null;
  useEffect(() => {
    if (!placed) return;
    const menu = menuRef.current;
    const target =
      menu?.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? menu?.querySelector<HTMLButtonElement>(ITEM_SELECTOR);
    target?.focus({ preventScroll: true });
    // 只在菜单自己需要滚动时才对齐，免得牵动别的滚动层。
    if (menu && menu.scrollHeight > menu.clientHeight) target?.scrollIntoView({ block: 'nearest' });
  }, [placed]);

  useEffect(() => {
    function onPointerDown(event: PointerEvent) {
      const target = event.target as Node | null;
      if (!target) return;
      // 点按钮本身交给按钮的 onClick 去开关。
      if (menuRef.current?.contains(target) || anchor?.contains(target)) return;
      onClose(false);
    }
    // 窗口变了尺寸或切到别的应用，菜单位置就不一定对了，收起来。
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

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Tab') {
      // 焦点先回到按钮，Tab 的默认动作再从按钮往后走，不会掉到 body 上。
      onClose(true);
      return;
    }
    if (event.key === 'Escape') {
      onClose(true);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>(ITEM_SELECTOR) ?? [])];
      if (items.length === 0) return;
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const step = event.key === 'ArrowUp' ? -1 : 1;
      const next =
        event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + step + items.length) % items.length;
      items[next]?.focus();
    } else {
      return;
    }
    event.preventDefault();
    // 别让会话区的上键监听、输入框预览的 Esc 监听也收到。
    event.stopPropagation();
  }

  return createPortal(
    <div
      ref={menuRef}
      id={props.id}
      className={`picker-menu${at?.up === false ? ' is-below' : ''}`}
      role="menu"
      aria-label={props.label}
      style={{
        left: at?.left ?? 0,
        top: at?.top ?? 0,
        maxHeight: at?.maxHeight,
        visibility: at ? 'visible' : 'hidden',
      }}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      {props.options.map((option, index) => {
        const checked = option.value === props.value;
        const showGroup = Boolean(option.group) && option.group !== props.options[index - 1]?.group;
        return (
          <Fragment key={option.value}>
            {showGroup ? <div className="picker-group" role="presentation">{option.group}</div> : null}
            <button
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              className={`picker-item${checked ? ' is-checked' : ''}`}
              title={option.title}
              onClick={() => props.onPick(option.value)}
            >
              {option.image ? (
                <img className="picker-item-image" src={option.image} alt="" />
              ) : option.icon ? (
                <Icon name={option.icon} />
              ) : null}
              {option.swatches ? <Swatches colors={option.swatches} /> : null}
              <span className="picker-item-text">
                <span className="picker-item-label">{option.label}</span>
                {option.hint ? <span className="picker-item-hint">{option.hint}</span> : null}
              </span>
              {checked ? <Icon name="check" className="picker-check" /> : null}
            </button>
          </Fragment>
        );
      })}
      {props.actions.length > 0 ? <div className="picker-separator" role="separator" /> : null}
      {props.actions.map((action) => (
        <button
          key={action.key}
          type="button"
          role="menuitem"
          className="picker-item is-action"
          onClick={() => {
            // 先收菜单再动手：添加仓库会弹系统的选目录窗口。
            onClose(true);
            action.run();
          }}
        >
          <Icon name={action.icon} />
          <span className="picker-item-text">
            <span className="picker-item-label">{action.label}</span>
          </span>
        </button>
      ))}
    </div>,
    document.body,
  );
}

/** 一个小方块：底色加三四条代表语法色的竖条，一眼看出主题的感觉。 */
function Swatches({ colors }: { colors: readonly string[] }) {
  const [base, ...marks] = colors;
  return (
    <span className="picker-swatch" style={{ background: base }} aria-hidden="true">
      {marks.map((color, index) => (
        <i key={index} style={{ background: color }} />
      ))}
    </span>
  );
}
