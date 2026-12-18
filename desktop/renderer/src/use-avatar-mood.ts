import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TimelineItem } from '../../../src/desktop/protocol.ts';
import {
  AVATAR_MOODS,
  WORK_IDLE_MS,
  dropShot,
  noteShot,
  resolveMood,
  shotAfterRun,
  steadyMood,
  takeShot,
  turnHands,
  type AvatarMood,
  type AvatarShot,
  type PendingShots,
  type RunOutcome,
} from './avatar-state.ts';

/** 醒来的保底时长：视频没播起来（被系统拦了、没加载好）也不能一直卡在醒来。 */
const WAKING_SAFETY_MS = 6000;
/** 窗口离开这么久再回来，小黑算是睡醒了。 */
const LONG_AWAY_MS = 20 * 60_000;

type Input = {
  /**
   * 正在看的会话。换会话时上一个会话留下的做完、出错收掉；
   * 切进去的会话如果是在别处做完的，结局接着演。
   */
  sessionKey: string | null;
  running: boolean;
  items: TimelineItem[];
};

export type AvatarMoodState = {
  mood: AvatarMood;
  /** 醒来播完了。 */
  endShot: () => void;
  /** 某个会话的一轮结束了。正在看的当场演；别的会话先记下来，切进去的时候再演。 */
  settle: (sessionKey: string, outcome: RunOutcome) => void;
  /** 地址栏带了 ?avatar=working 这类参数：固定在这个状态，所有动画循环播，用来看每个状态长什么样。 */
  pinned: boolean;
};

export function useAvatarMood({ sessionKey, running, items }: Input): AvatarMoodState {
  const pinned = useMemo(readPinnedMood, []);
  // 应用刚打开时先醒一下。
  const [shot, setShot] = useState<AvatarShot | null>('waking');
  const sessionRef = useRef(sessionKey);
  sessionRef.current = sessionKey;
  /** 没在看的会话里结束的那一轮，结局先记在这里，等切进去再演。 */
  const pendingShots = useRef<PendingShots>(new Map());

  // 换会话：切进去的会话如果在别处做完、出错了，就先演那个结局，其余回到待命。
  // 新一轮开始：上一轮的结局收掉，演在跑的。刚打开应用时的醒来都不受影响。
  const previous = useRef({ sessionKey, running });
  useEffect(() => {
    const before = previous.current;
    previous.current = { sessionKey, running };
    const switched = before.sessionKey !== sessionKey;
    const started = running && !before.running;
    if (!switched && !started) return;
    // 这个会话又开跑（原地开新一轮，或者切进来的时候它正在跑）：挂着的旧结局过期，演在跑的。
    const next = started
      ? { pending: dropShot(pendingShots.current, sessionKey), shot: null }
      : takeShot(pendingShots.current, sessionKey);
    pendingShots.current = next.pending;
    setShot((current) => next.shot ?? (current === 'waking' ? current : null));
  }, [sessionKey, running]);

  // 做完、出错留着，直到下一问开始或者换会话；被停掉就回到待命。
  // 没在看的会话里结束的一轮先记下结局，切进去的时候再演。
  const settle = useCallback((key: string, outcome: RunOutcome) => {
    if (key !== sessionRef.current) {
      pendingShots.current = noteShot(pendingShots.current, key, outcome);
      return;
    }
    pendingShots.current = dropShot(pendingShots.current, key);
    setShot(shotAfterRun(outcome));
  }, []);

  // 醒来播过就收。
  useEffect(() => {
    if (shot !== 'waking') return;
    const timer = setTimeout(() => setShot(null), WAKING_SAFETY_MS);
    return () => clearTimeout(timer);
  }, [shot]);
  const endShot = useCallback(() => setShot((current) => (current === 'waking' ? null : current)), []);

  // 窗口被切走很久再回来：伸个懒腰。做完、出错还留着的话不打断。
  useEffect(() => {
    let hiddenAt = 0;
    const onChange = () => {
      if (document.hidden) {
        hiddenAt = Date.now();
        return;
      }
      if (hiddenAt && Date.now() - hiddenAt >= LONG_AWAY_MS) setShot((current) => current ?? 'waking');
      hiddenAt = 0;
    };
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);

  /**
   * 这一轮干活的惯性：动过手就一直算干活，工具之间的间隙、模型想下一句都接着演；
   * 连续 WORK_IDLE_MS 没有工具在跑才回到琢磨。定时器只在工具都结束时挂一个——
   * 出字、流式更新不改 turnHands 的 touched / running，所以不会把它一直往后拖。
   */
  const hands = useMemo(() => turnHands(items), [items]);
  const [working, setWorking] = useState(false);
  useEffect(() => {
    if (!running) {
      setWorking(false);
      return;
    }
    if (hands.running || hands.typing) {
      setWorking(true);
      return;
    }
    if (!hands.touched) {
      setWorking(false);
      return;
    }
    if (!working) return;
    const timer = setTimeout(() => setWorking(false), WORK_IDLE_MS);
    return () => clearTimeout(timer);
  }, [running, hands.touched, hands.running, hands.typing, working]);

  const steady = useMemo(() => steadyMood(running, items, working), [running, items, working]);
  const mood = resolveMood(steady, shot);

  return { mood: pinned ?? mood, endShot, settle, pinned: pinned !== null };
}

function readPinnedMood(): AvatarMood | null {
  const value = new URLSearchParams(window.location.search).get('avatar');
  return AVATAR_MOODS.find((mood) => mood === value) ?? null;
}
