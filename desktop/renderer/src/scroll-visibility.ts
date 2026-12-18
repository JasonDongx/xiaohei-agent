// 滚动条平时不显示，用户滚动时出现，停下约 1 秒后收起，和 macOS 的「滚动时显示」一样。
// 样式在 base.css：滑块默认透明，带 is-scrolling 的滚动容器才上色；悬停在滑块上也会显出来，方便去拖。
//
// 只认用户自己滚的：流式回复时 Conversation 会一直把对话贴到底部，那也是 scroll 事件，
// 不区分的话整段回复期间滚动条都亮着。滚轮、触控、按键之后很短的时间内，或者鼠标按着（拖滑块、拖选文字）时的滚动才算。

const HIDE_DELAY_MS = 1000;
/** 触控板松手后的惯性滚动也会持续发 wheel，所以这个窗口不用开太大。 */
const WHEEL_WINDOW_MS = 250;
/** 按住方向键、PageDown 会连发 keydown；空格、Home/End 这类一次跳到位的也在这个窗口内滚完。 */
const KEY_WINDOW_MS = 600;
const CLASS_NAME = 'is-scrolling';

export function showScrollbarsWhileScrolling(): () => void {
  const timers = new Map<Element, number>();
  let userUntil = 0;
  let pointerHeld = false;

  const markUser = (ms: number) => {
    userUntil = Math.max(userUntil, performance.now() + ms);
  };
  const onWheel = () => markUser(WHEEL_WINDOW_MS);
  const onTouch = () => markUser(WHEEL_WINDOW_MS);
  const onKey = () => markUser(KEY_WINDOW_MS);
  const onPointerDown = () => {
    pointerHeld = true;
  };
  const onPointerUp = () => {
    pointerHeld = false;
  };
  // 拖完滚动条滑块，Chromium 有时不补发 pointerup；之后鼠标一动、按键都松开了，就当作已经松手。
  const onPointerMove = (event: PointerEvent) => {
    if (pointerHeld && event.buttons === 0) pointerHeld = false;
  };

  const onScroll = (event: Event) => {
    if (!pointerHeld && performance.now() > userUntil) return;
    const element = event.target instanceof Element ? event.target : document.scrollingElement;
    if (!element) return;
    // 已经有这个 class 时 add 不改 DOM，连续滚动不会反复触发样式计算。
    element.classList.add(CLASS_NAME);
    window.clearTimeout(timers.get(element));
    timers.set(
      element,
      window.setTimeout(() => {
        element.classList.remove(CLASS_NAME);
        timers.delete(element);
      }, HIDE_DELAY_MS),
    );
  };

  // scroll 不冒泡，在 document 上用捕获阶段才能一次收到所有滚动容器的。
  const options = { capture: true, passive: true } as const;
  document.addEventListener('scroll', onScroll, options);
  document.addEventListener('wheel', onWheel, options);
  document.addEventListener('touchmove', onTouch, options);
  document.addEventListener('keydown', onKey, options);
  document.addEventListener('pointerdown', onPointerDown, options);
  // 在窗口外松开鼠标时 pointerup 可能收不到，失焦也当作松开。
  window.addEventListener('pointerup', onPointerUp, options);
  window.addEventListener('pointercancel', onPointerUp, options);
  window.addEventListener('pointermove', onPointerMove, options);
  window.addEventListener('blur', onPointerUp);

  return () => {
    document.removeEventListener('scroll', onScroll, options);
    document.removeEventListener('wheel', onWheel, options);
    document.removeEventListener('touchmove', onTouch, options);
    document.removeEventListener('keydown', onKey, options);
    document.removeEventListener('pointerdown', onPointerDown, options);
    window.removeEventListener('pointerup', onPointerUp, options);
    window.removeEventListener('pointercancel', onPointerUp, options);
    window.removeEventListener('pointermove', onPointerMove, options);
    window.removeEventListener('blur', onPointerUp);
    for (const [element, timer] of timers) {
      window.clearTimeout(timer);
      element.classList.remove(CLASS_NAME);
    }
    timers.clear();
  };
}
