import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SessionView } from '../../../src/desktop/protocol.ts';
import { Icon } from './Icon.tsx';
import { durationLabel, resultLabel, whenLabel } from './schedule-view.ts';

/** 被拒列表浮层离按钮和窗口边缘的留白。 */
const POPOVER_GAP = 6;
const POPOVER_MARGIN = 12;
/** 浮层最高多少，超过就在里面滚，别顶到窗口外面去。 */
const POPOVER_MAX_HEIGHT = 320;

/**
 * 定时任务开出来的会话顶上的一条说明：这是哪个任务、计划什么时候、结果如何，以及「你在这里发话就是接管」。
 * 已经接管的会话改成一句确认，仍然留在「定时任务」组里。普通会话不显示。
 * 横幅固定只占两行（标题 + 解释）；被拒的操作收进解释后的小链接，点开是挂在 body 上的浮层，不撑高横幅。
 */
export function ScheduleRunBanner(props: { session: SessionView | undefined }) {
  const meta = props.session?.schedule;
  if (!meta) return null;

  if (meta.takenOver) {
    return (
      <div className="schedule-run-banner" role="note">
        <Icon name="check" />
        <div>
          <p><b>已接管：这是「{meta.taskName}」的一次运行，现在是普通会话</b></p>
          <p className="sub">它留在侧栏的「定时任务」组里，之后按你当前的确认模式走。</p>
        </div>
      </div>
    );
  }

  const failed = meta.result === 'failed';
  const planned = whenLabel(meta.plannedAt);
  const parts = [
    meta.catchUp ? `补跑，计划 ${planned}` : `计划 ${planned}`,
    resultLabel(meta.result),
    meta.durationMs !== undefined ? `用时 ${durationLabel(meta.durationMs)}` : '',
    meta.deniedCount ? `被拒 ${meta.deniedCount} 次` : '',
  ].filter(Boolean);
  const samples = meta.deniedSamples ?? [];

  return (
    <div className={`schedule-run-banner${failed ? ' is-bad' : ''}`} role="note">
      <Icon name={failed ? 'alert' : 'clock'} />
      <div>
        <p>
          <b>定时任务「{meta.taskName}」</b> · {parts.join(' · ')}
        </p>
        <p className="sub">
          {meta.deniedCount
            ? '无人值守时，需要确认的操作被直接拒绝了。想让它下次能做：到「定时」页点「立即运行」，在确认卡上选「以后都允许」。'
            : '你在这里发消息就是接管：之后按你当前的确认模式走，会话留在「定时任务」组里。'}
          {samples.length ? (
            <DeniedSamples key={props.session?.id} count={meta.deniedCount ?? samples.length} samples={samples} />
          ) : null}
        </p>
      </div>
    </div>
  );
}

/** 解释后面的「查看被拒的操作」：点开一个浮层列出来，浮层挂在 body 上，不占横幅的高度。 */
function DeniedSamples(props: { count: number; samples: readonly string[] }) {
  const { count, samples } = props;
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();
  const [at, setAt] = useState<{ left: number; top: number; maxHeight: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setAt(null);
      return;
    }
    const button = buttonRef.current;
    const popover = popoverRef.current;
    if (!button || !popover) return;
    const rect = button.getBoundingClientRect();
    const { width, height } = popover.getBoundingClientRect();
    const roomBelow = window.innerHeight - rect.bottom - POPOVER_GAP - POPOVER_MARGIN;
    const roomAbove = rect.top - POPOVER_GAP - POPOVER_MARGIN;
    // 默认往下开；下面放不下、上面又更宽敞时才往上。
    const up = height > roomBelow && roomAbove > roomBelow;
    const maxHeight = Math.max(0, Math.min(POPOVER_MAX_HEIGHT, up ? roomAbove : roomBelow));
    const shown = Math.min(height, maxHeight);
    // 跟按钮左边对齐，右边出窗口就夹回窗口里。
    const left = Math.max(POPOVER_MARGIN, Math.min(rect.left, window.innerWidth - width - POPOVER_MARGIN));
    setAt({ left, top: up ? rect.top - POPOVER_GAP - shown : rect.bottom + POPOVER_GAP, maxHeight });
  }, [open]);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      const target = event.target as Node | null;
      if (!target) return;
      // 点按钮本身交给按钮的 onClick 去开关。
      if (popoverRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      close(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
    // 窗口变了尺寸或切到别的应用，浮层的位置就不一定对了，收起来。
    const bail = () => close(false);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', bail);
    window.addEventListener('blur', bail);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', bail);
      window.removeEventListener('blur', bail);
    };
  }, [open, close]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`schedule-denied-link${open ? ' is-open' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? popoverId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        查看被拒的操作
        <Icon name="chevron" />
      </button>
      {open
        ? createPortal(
            <div
              ref={popoverRef}
              id={popoverId}
              className="schedule-denied-popover"
              role="dialog"
              aria-label="被拒的操作和原因"
              style={{
                left: at?.left ?? 0,
                top: at?.top ?? 0,
                maxHeight: at?.maxHeight,
                visibility: at ? 'visible' : 'hidden',
              }}
            >
              <p>被拒 {count} 次的操作和原因</p>
              <ul>
                {samples.map((sample, index) => (
                  <li key={index}>{sample}</li>
                ))}
              </ul>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
