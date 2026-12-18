// Windows / Linux 上的窗口按钮：最小化、最大化 / 还原、关闭。
// 主进程把窗口的边框去掉了（frame: false），顶栏就是页面自己画的：按钮挂在右上角，
// 盖在各个页面自己的顶栏上，所以各顶栏右侧要给它们留出位置（见 styles/window-controls.css）。
// macOS 用系统自己的红绿灯，这里什么都不画；浏览器预览里没有桌面壳，也不画。
import { useCallback, useEffect, useState } from 'react';

/** 桌面端且不是 macOS：窗口边框是我们自己画的。 */
export function usesCustomFrame(): boolean {
  return Boolean(window.xiaoheiDesktop) && !/Mac/i.test(navigator.userAgent);
}

type WindowFrame = {
  /** 窗口边框是自己画的（桌面端、非 macOS）。 */
  custom: boolean;
  maximized: boolean;
  toggleMaximize(): void;
};

/**
 * 窗口按钮的开关状态，外加双击拖拽区最大化 / 还原（系统标题栏原本就是这个行为，边框去掉后要自己补上）。
 * 双击只认真正落在拖拽区上的：从目标往上找，先碰到按钮、输入框这些 no-drag 的就不算。
 */
export function useWindowFrame(): WindowFrame {
  const bridge = window.xiaoheiDesktop;
  const custom = usesCustomFrame();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('is-frameless', custom);
    if (!bridge || !custom) return;
    let alive = true;
    // 启动时就是最大化的窗口，页面挂上之前事件已经发过了：补问一次。
    void bridge
      .windowMaximized()
      .then((value) => {
        if (alive) setMaximized(value);
      })
      .catch(() => undefined);
    const off = bridge.onWindowMaximized(setMaximized);
    return () => {
      alive = false;
      off();
    };
  }, [bridge, custom]);

  const toggleMaximize = useCallback(() => {
    if (!bridge) return;
    void bridge
      .windowControl('toggle-maximize')
      .then(setMaximized)
      .catch(() => undefined);
  }, [bridge]);

  useEffect(() => {
    if (!custom) return;
    const onDoubleClick = (event: MouseEvent) => {
      for (let node = event.target instanceof Element ? (event.target as HTMLElement) : null; node; node = node.parentElement) {
        const region = getComputedStyle(node).getPropertyValue('-webkit-app-region');
        if (region === 'no-drag') return;
        if (region === 'drag') {
          toggleMaximize();
          return;
        }
      }
    };
    document.addEventListener('dblclick', onDoubleClick);
    return () => document.removeEventListener('dblclick', onDoubleClick);
  }, [custom, toggleMaximize]);

  return { custom, maximized, toggleMaximize };
}

export function WindowControls() {
  const bridge = window.xiaoheiDesktop;
  const { custom, maximized, toggleMaximize } = useWindowFrame();
  if (!bridge || !custom) return null;
  return (
    <div className="win-controls">
      <button
        type="button"
        className="win-control"
        title="最小化"
        aria-label="最小化"
        onClick={() => void bridge.windowControl('minimize')}
      >
        <svg viewBox="0 0 10 10" aria-hidden="true">
          <path d="M0 5h10" />
        </svg>
      </button>
      <button
        type="button"
        className="win-control"
        title={maximized ? '向下还原' : '最大化'}
        aria-label={maximized ? '向下还原' : '最大化'}
        onClick={toggleMaximize}
      >
        {maximized ? (
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <path d="M2.5 2.5V0.5h7v7h-2" />
            <path d="M0.5 2.5h7v7h-7z" />
          </svg>
        ) : (
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <path d="M0.5 0.5h9v9h-9z" />
          </svg>
        )}
      </button>
      <button
        type="button"
        className="win-control is-close"
        title="关闭"
        aria-label="关闭"
        onClick={() => void bridge.windowControl('close')}
      >
        <svg viewBox="0 0 10 10" aria-hidden="true">
          <path d="M0.5 0.5l9 9M9.5 0.5l-9 9" />
        </svg>
      </button>
    </div>
  );
}
