import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Ref } from 'react';
import {
  clipEndAt,
  clipOf,
  clipRateAt,
  captionOf,
  hasClipTiming,
  isOneShotClip,
  type AvatarClip,
  type AvatarMood,
} from './avatar-state.ts';
import idleUrl from '../../../public/xiaohei-avatar/idle.mp4?url';
import levelUpUrl from '../../../public/xiaohei-avatar/level-up.mp4?url';
import makingUrl from '../../../public/xiaohei-avatar/making.mp4?url';
import wakingUrl from '../../../public/xiaohei-avatar/waking.mp4?url';
import workingUrl from '../../../public/xiaohei-avatar/working.mp4?url';
import stillUrl from '../../../public/xiaohei-avatar/xiaohei.png.webp?url';

const CLIP_URLS: Record<AvatarClip, string> = {
  idle: idleUrl,
  waking: wakingUrl,
  working: workingUrl,
  making: makingUrl,
  'level-up': levelUpUrl,
};
const CLIPS = Object.keys(CLIP_URLS) as AvatarClip[];

type XiaoheiAvatarProps = {
  /** hero：首页（还没开始对话）中间那只，代替 logo；panel：右侧栏最上面那只，底边藏在下面的卡片后面。 */
  variant: 'hero' | 'panel';
  mood: AvatarMood;
  /** 运行中的状态文案，只给读屏用：画面本身就说明了状态，界面上不再写字。 */
  status: string;
  /** 右侧栏收起、切到别的页面时视频停着。 */
  paused: boolean;
  /** 固定了某个状态在看效果：醒来、做完这类一次性动画也循环播。 */
  loopAll: boolean;
  /** 一次性动画播完了。 */
  onShotEnd: () => void;
  /** 先藏着不露面：首页那只正飞过来，落地以后再淡入。 */
  concealed?: boolean;
  /** 马上要从页面上拿掉了（还在页面上，量得到位置）：首页那只靠它起飞。 */
  onLeave?: (element: HTMLElement) => void;
  ref?: Ref<HTMLElement>;
};

/**
 * 小黑：不装进卡片，直接浮在页面上，画面就是状态。
 * 五段素材叠在一起，只播当前那段，切换时淡入淡出。
 */
export function XiaoheiAvatar({ ref, ...props }: XiaoheiAvatarProps) {
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const pageVisible = usePageVisible();
  const activeClip = clipOf(props.mood);
  const playing = !props.paused && pageVisible;
  const rootRef = useRef<HTMLElement | null>(null);
  const setRoot = useCallback(
    (element: HTMLElement | null) => {
      rootRef.current = element;
      if (typeof ref === 'function') ref(element);
      else if (ref) ref.current = element;
    },
    [ref],
  );
  const onLeaveRef = useRef(props.onLeave);
  onLeaveRef.current = props.onLeave;
  // 卸载时布局副作用的清理先于节点被拿掉执行：这时还量得到它在哪、视频停在哪一帧。
  useLayoutEffect(() => {
    const element = rootRef.current;
    return () => {
      if (element) onLeaveRef.current?.(element);
    };
  }, []);
  const classes = ['xh-avatar', `is-${props.variant}`, playing ? '' : 'is-paused', props.concealed ? 'is-concealed' : '']
    .filter(Boolean)
    .join(' ');
  return (
    <section
      ref={setRoot}
      className={classes}
      data-mood={props.mood}
      role="img"
      aria-label={captionOf(props.mood, props.status)}
    >
      <div className="xh-stage">
        {reducedMotion ? (
          <img className="xh-still" src={stillUrl} alt="" />
        ) : (
          CLIPS.map((clip) => (
            <AvatarClipVideo
              key={clip}
              clip={clip}
              src={CLIP_URLS[clip]}
              active={clip === activeClip}
              playing={playing}
              loop={props.loopAll || !isOneShotClip(clip)}
              onEnded={props.onShotEnd}
            />
          ))
        )}
      </div>
    </section>
  );
}

type ClipProps = {
  clip: AvatarClip;
  src: string;
  active: boolean;
  playing: boolean;
  loop: boolean;
  onEnded: () => void;
};

function AvatarClipVideo({ clip, src, active, playing, loop, onEnded }: ClipProps) {
  const ref = useRef<HTMLVideoElement>(null);
  const wasActive = useRef(false);
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;
  const timed = hasClipTiming(clip);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    // 每次轮到它都从头演：醒来、做完要完整播一遍。
    if (active && !wasActive.current) {
      video.currentTime = 0;
      video.playbackRate = 1;
    }
    wasActive.current = active;
    if (active && playing) void video.play().catch(() => undefined);
    else video.pause();
  }, [active, playing]);

  // 有剧本的素材（醒来）逐帧盯着：该加速的地方加速，演到收尾的地方就停（或者循环时回到开头）。
  useEffect(() => {
    const video = ref.current;
    if (!video || !timed || !active || !playing) return;
    const end = clipEndAt(clip);
    let handle = 0;
    const onFrame = (_now: number, frame: VideoFrameCallbackMetadata) => {
      const time = frame.mediaTime;
      if (end !== undefined && time >= end) {
        if (loop) {
          video.currentTime = 0;
        } else {
          video.pause();
          onEndedRef.current();
          return;
        }
      }
      const rate = clipRateAt(clip, time);
      if (video.playbackRate !== rate) video.playbackRate = rate;
      handle = video.requestVideoFrameCallback(onFrame);
    };
    handle = video.requestVideoFrameCallback(onFrame);
    return () => video.cancelVideoFrameCallback(handle);
  }, [clip, timed, active, playing, loop]);

  return (
    <video
      ref={ref}
      className={`xh-clip${active ? ' is-active' : ''}`}
      data-clip={clip}
      src={src}
      muted
      playsInline
      preload="auto"
      // 有收尾点的素材自己管循环：原生 loop 会把收尾后面那段也播出来。
      loop={loop && clipEndAt(clip) === undefined}
      disablePictureInPicture
      disableRemotePlayback
      aria-hidden="true"
      tabIndex={-1}
      onEnded={active ? onEnded : undefined}
    />
  );
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);
  return matches;
}

/** 页面被切到后台、窗口最小化时视频停下，不白白占着解码。 */
function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}
