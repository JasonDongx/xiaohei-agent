// 首页发出第一句话时，中间那只小黑沿一道弧线飞到右侧栏顶上。
// 首页那只在被拿掉前留下最后一帧；一个浮在最上层的「替身」拿着这一帧飞过去，
// 落地时和右侧栏那只交叉淡入淡出。右侧栏还在滑出来、窗口在变，都不要紧：目标位置每一帧重新量。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { FLIGHT_MS, flightPose, type Box } from './avatar-state.ts';

/** 落地后替身淡出、右侧栏那只淡入的时长，和 xiaohei-avatar.css 里的一致。 */
const LAND_FADE_MS = 300;
/** 口令只管这么久：建会话失败之类首页那只没被拿掉，过一会儿就作废，不会在之后某次切会话时莫名起飞。 */
const ARM_TTL_MS = 8000;

type Flight = {
  id: number;
  from: Box;
  /** 首页那只最后一帧，画好的。 */
  frame: HTMLCanvasElement;
};

export type XiaoheiFlight = {
  /** 首页发出第一句话之前调：下一次首页那只被拿掉时起飞。 */
  arm: () => void;
  /** 没发出去（建会话失败）：收回口令。 */
  disarm: () => void;
  /** 交给首页那只的 onLeave。 */
  takeOff: (hero: HTMLElement) => void;
  /** 交给右侧栏那只的 ref：目标位置从它量。 */
  landingRef: RefObject<HTMLElement | null>;
  /** 右侧栏那只先藏着：飞过来的路上，和刚发出去、还没起飞的那一下。 */
  concealLanding: boolean;
  /** 飞行中的替身，挂在页面最上层。没在飞时为 null。 */
  flyer: ReactNode;
};

let flightSeq = 0;

export function useXiaoheiFlight(): XiaoheiFlight {
  const armedAt = useRef(0);
  const [armed, setArmed] = useState(false);
  const [flight, setFlight] = useState<Flight | null>(null);
  const [landed, setLanded] = useState(false);
  const landingRef = useRef<HTMLElement | null>(null);

  const arm = useCallback(() => {
    armedAt.current = Date.now();
    setArmed(true);
  }, []);
  const disarm = useCallback(() => {
    armedAt.current = 0;
    setArmed(false);
  }, []);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(disarm, ARM_TTL_MS);
    return () => clearTimeout(timer);
  }, [armed, disarm]);

  const takeOff = useCallback((hero: HTMLElement) => {
    const live = armedAt.current > 0 && Date.now() - armedAt.current <= ARM_TTL_MS;
    armedAt.current = 0;
    setArmed(false);
    if (!live || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const stage = hero.querySelector<HTMLElement>('.xh-stage');
    const media = hero.querySelector<HTMLVideoElement | HTMLImageElement>('.xh-clip.is-active, .xh-still');
    if (!stage || !media) return;
    // 量 stage 而不是外层：它带着上下飘的位移，替身从小黑此刻真正在的地方起飞。
    const rect = stage.getBoundingClientRect();
    const frame = rect.width > 0 ? lastFrame(media) : null;
    if (!frame) return;
    setLanded(false);
    setFlight({ id: ++flightSeq, from: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, frame });
  }, []);

  const land = useCallback(() => setLanded(true), []);
  const finish = useCallback(() => setFlight(null), []);

  return {
    arm,
    disarm,
    takeOff,
    landingRef,
    concealLanding: armed || (flight !== null && !landed),
    flyer: flight ? (
      <XiaoheiFlyer key={flight.id} flight={flight} landingRef={landingRef} onLand={land} onDone={finish} />
    ) : null,
  };
}

type FlyerProps = {
  flight: Flight;
  landingRef: RefObject<HTMLElement | null>;
  onLand: () => void;
  onDone: () => void;
};

function XiaoheiFlyer({ flight, landingRef, onLand, onDone }: FlyerProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const callbacks = useRef({ onLand, onDone });
  callbacks.current = { onLand, onDone };

  // 画好的那一帧不归 React 管，直接放进替身里。
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    stage.append(flight.frame);
    return () => flight.frame.remove();
  }, [flight]);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const { from } = flight;
    // 找不到目标（右侧栏那只没出现）：往右上方飘一点，原地淡掉。
    const fallback: Box = { ...from, x: from.x + 120, y: from.y - 40 };
    const startedAt = performance.now();
    let frameId = 0;
    let doneTimer: ReturnType<typeof setTimeout> | undefined;
    let arrived = false;
    const place = (now: number) => {
      const t = (now - startedAt) / FLIGHT_MS;
      const target = landingRef.current?.querySelector('.xh-stage')?.getBoundingClientRect();
      const to: Box = target && target.width > 0 ? target : fallback;
      const pose = flightPose(from, to, t);
      box.style.transform =
        `translate(${pose.centerX - from.width / 2}px, ${pose.centerY - from.height / 2}px) ` +
        `rotate(${pose.rotate}deg) scale(${pose.scale})`;
      if (t >= 1 && !arrived) {
        arrived = true;
        box.classList.add('is-landed');
        callbacks.current.onLand();
        doneTimer = setTimeout(() => callbacks.current.onDone(), LAND_FADE_MS);
      }
      // 落地后淡出的这一小会儿也贴着目标：右侧栏那只在上下飘。
      frameId = requestAnimationFrame(place);
    };
    place(startedAt);
    return () => {
      cancelAnimationFrame(frameId);
      clearTimeout(doneTimer);
    };
  }, [flight, landingRef]);

  return createPortal(
    <div
      ref={boxRef}
      className="xh-flyer"
      style={{ width: flight.from.width, height: flight.from.height }}
      aria-hidden="true"
    >
      <div className="xh-avatar is-hero">
        <div ref={stageRef} className="xh-stage" />
      </div>
    </div>,
    document.body,
  );
}

/** 把视频（或静态图）此刻的画面画到一张 canvas 上，带上原来的 class 和 data-clip，样式（遮罩）跟着走。 */
function lastFrame(media: HTMLVideoElement | HTMLImageElement): HTMLCanvasElement | null {
  const isVideo = media instanceof HTMLVideoElement;
  const width = isVideo ? media.videoWidth : media.naturalWidth;
  const height = isVideo ? media.videoHeight : media.naturalHeight;
  if (!width || !height || (isVideo && media.readyState < HTMLMediaElement.HAVE_CURRENT_DATA)) return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return null;
  try {
    context.drawImage(media, 0, 0, width, height);
  } catch {
    return null;
  }
  canvas.className = media.className;
  if (media.dataset.clip) canvas.dataset.clip = media.dataset.clip;
  canvas.setAttribute('aria-hidden', 'true');
  return canvas;
}
