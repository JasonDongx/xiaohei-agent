// 小黑窗口里的小狗此刻该演哪一段：从「在不在跑」和时间线推出来。纯函数，界面和测试共用。
import type { TimelineItem } from '../../../src/desktop/protocol.ts';
import { pendingApprovals } from './timeline.ts';

/**
 * 形象的状态。waiting 和 error 没有专属素材：画面沿用待机，身后亮起一团琥珀、浅红光。
 * waking 播一遍就收，其余循环。
 */
export type AvatarMood = 'idle' | 'waking' | 'working' | 'making' | 'celebrate' | 'waiting' | 'error';

export const AVATAR_MOODS: readonly AvatarMood[] = ['idle', 'waking', 'working', 'making', 'celebrate', 'waiting', 'error'];

/** public/xiaohei-avatar 里的五段素材。 */
export type AvatarClip = 'idle' | 'waking' | 'working' | 'making' | 'level-up';

export function clipOf(mood: AvatarMood): AvatarClip {
  switch (mood) {
    case 'waking':
      return 'waking';
    case 'working':
      return 'working';
    case 'making':
      return 'making';
    case 'celebrate':
      return 'level-up';
    default:
      return 'idle';
  }
}

/** 哪些素材播一遍就停：只有醒来。做完（level-up）首尾相接，一直循环到下一问。 */
export function isOneShotClip(clip: AvatarClip): boolean {
  return clip === 'waking';
}

/** 一段素材怎么播：哪段加速、演到哪里就收。没有表的按原速播完整段。时间都是素材里的秒数。 */
export type ClipTiming = {
  /** 这一段按几倍速播。 */
  fast?: { from: number; to: number; rate: number };
  /** 演到这里就算完：后面是素材为了首尾相接补的动作，只播一遍时用不上。 */
  end?: number;
};

const CLIP_TIMING: Partial<Record<AvatarClip, ClipTiming>> = {
  /*
   * 醒来（5 秒）：0–1.3s 伸懒腰、站起来；站好的那一刻到睁眼之间（1.35–2.6s）画面几乎不动，
   * 原速看就是闭着眼干等，6 倍速一口气带过；2.7s 睁眼、看过来；3.5s 以后又趟回去（为了循环补的），
   * 演到 3.4s 就收，接上待机。站好到睁眼约 0.35 秒，整段从 5 秒缩到约 2.4 秒。
   */
  waking: { fast: { from: 1.35, to: 2.6, rate: 6 }, end: 3.4 },
};

/** 素材播到第 time 秒时该用的倍速。 */
export function clipRateAt(clip: AvatarClip, time: number): number {
  const fast = CLIP_TIMING[clip]?.fast;
  return fast && time >= fast.from && time < fast.to ? fast.rate : 1;
}

/** 素材演到第几秒就算完；没有就是播到片尾。 */
export function clipEndAt(clip: AvatarClip): number | undefined {
  return CLIP_TIMING[clip]?.end;
}

/** 素材有没有剧本：没有的不用逐帧盯着。 */
export function hasClipTiming(clip: AvatarClip): boolean {
  return CLIP_TIMING[clip] !== undefined;
}

/**
 * 一件事留下的状态，而不是「正在做什么」：醒来播完就收；
 * 做完、出错一直留着，直到下一问开始或者换会话。
 */
export type AvatarShot = 'waking' | 'celebrate' | 'error';

/** 不看一次性事件，只看当下在干什么。 */
export type SteadyMood = 'idle' | 'working' | 'making' | 'waiting';

/** 本轮（最后一次提问之后）的条目，从新往旧。 */
function* currentTurn(items: TimelineItem[]): Generator<TimelineItem> {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.kind === 'user') return;
    yield item;
  }
}

/** 一轮里动过手以后继续算干活多久：工具都结束了，连续这么久没有新工具才回到琢磨。 */
export const WORK_IDLE_MS = 60_000;

/** 本轮的手：动过没有、现在哪些在跑、是不是正在往外写。 */
export type TurnHands = {
  /** 本轮出现过工具没有。新一轮刚提问、还没动手时是 false。 */
  touched: boolean;
  /** 本轮正在跑的工具 id，拼成一串：跟上一帧不一样就说明有工具起落。 */
  running: string;
  /** 正在往外写正文。思考（thinking）不算：那是在琢磨，不是在干活。 */
  typing: boolean;
};

/** 只看本轮（最后一次提问之后）手上的活，上一轮遗留的工具不算。 */
export function turnHands(items: TimelineItem[]): TurnHands {
  let touched = false;
  let typing = false;
  const running: string[] = [];
  for (const item of currentTurn(items)) {
    if (item.kind === 'tool') {
      touched = true;
      if (item.state === 'running') running.push(item.toolCallId);
    } else if (item.kind === 'assistant' && item.state === 'streaming' && item.text.length > 0) {
      typing = true;
    }
  }
  return { touched, running: running.join(' '), typing };
}

/**
 * 没在跑就是待命；在跑时：有工具等你确认 → waiting，手上有活 → working，没活 → making。
 * 手上有活 = 工具在跑、正在出字，或者这一轮已经动过手（`working`，见 use-avatar-mood）：
 * 工具之间的间隙、模型想下一句都接着演干活，连续 WORK_IDLE_MS 没动静才回到琢磨。
 */
export function steadyMood(running: boolean, items: TimelineItem[], working: boolean): SteadyMood {
  if (!running) return 'idle';
  // 确认可能挂在插话之前的那一轮上，所以全时间线找，不只看本轮。
  if (pendingApprovals(items) > 0) return 'waiting';
  const hands = turnHands(items);
  if (hands.running || hands.typing) return 'working';
  // 惯性只在动过手的轮里算数：换会话、新一轮刚提问时哪怕上一个会话还留着 working 也不跟过来。
  return working && hands.touched ? 'working' : 'making';
}

/** 一轮是怎么结束的：Host 发来的 run.completed / run.failed / run.cancelled。 */
export type RunOutcome = 'completed' | 'failed' | 'cancelled';

/** 一轮结束后留下什么：做完 → celebrate；出错（含自动停下）→ error；被停掉 → 回到待命。 */
export function shotAfterRun(outcome: RunOutcome): AvatarShot | null {
  if (outcome === 'completed') return 'celebrate';
  return outcome === 'failed' ? 'error' : null;
}

/**
 * 没在看的会话名下挂着、还没送到的结局：那会儿在别处做着，做完了（或者出错），
 * 没人在看就先把结局记在它名下，切进去的时候再演一次。
 */
export type PendingShots = ReadonlyMap<string, AvatarShot>;

/** 记下一个会话的结局：做完、出错留到切进去为止，被停掉就把旧的收掉。 */
export function noteShot(pending: PendingShots, sessionKey: string, outcome: RunOutcome): PendingShots {
  const shot = shotAfterRun(outcome);
  return shot ? new Map(pending).set(sessionKey, shot) : dropShot(pending, sessionKey);
}

/** 切进一个会话：取走它名下挂着的结局，取完就没了，只演这一次。 */
export function takeShot(
  pending: PendingShots,
  sessionKey: string | null,
): { pending: PendingShots; shot: AvatarShot | null } {
  const shot = sessionKey ? (pending.get(sessionKey) ?? null) : null;
  return { pending: shot ? dropShot(pending, sessionKey) : pending, shot };
}

/** 收掉一个会话名下挂着的结局：已经演过了，或者它又开跑了。 */
export function dropShot(pending: PendingShots, sessionKey: string | null): PendingShots {
  if (!sessionKey || !pending.has(sessionKey)) return pending;
  const next = new Map(pending);
  next.delete(sessionKey);
  return next;
}

/**
 * 当下状态：等你确认最优先；上一轮留下的出错和做完其次；在跑就演在跑的；
 * 什么都没在做时才轮到醒来。新一轮开始会清掉上一轮留下的结局，所以不会出现「在跑 + 做完」。
 */
export function resolveMood(steady: SteadyMood, shot: AvatarShot | null): AvatarMood {
  if (steady === 'waiting') return 'waiting';
  if (shot === 'error' || shot === 'celebrate') return shot;
  if (steady !== 'idle') return steady;
  return shot ?? 'idle';
}


/** 一个矩形：左上角和宽高，和 getBoundingClientRect 给的一样。 */
export type Box = { x: number; y: number; width: number; height: number };

/** 飞行中某一刻的姿态：中心点、缩放、倾斜角（度）。 */
export type FlightPose = { centerX: number; centerY: number; scale: number; rotate: number };

/** 从首页中间飞到右侧栏用多久。 */
export const FLIGHT_MS = 780;

/**
 * 飞到第 t（0–1）时的姿态：沿一条向上拱起的弧线跳过去，两头慢中间快；
 * 半空中略微缩一点、朝飞的方向倾一点，落地时正好回到目标的大小。
 * to 每一帧都可以变（右侧栏还在滑出来），路径跟着重算。
 */
export function flightPose(from: Box, to: Box, t: number): FlightPose {
  const progress = easeInOutCubic(Math.min(1, Math.max(0, t)));
  const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
  const end = { x: to.x + to.width / 2, y: to.y + to.height / 2 };
  // 控制点比终点高出多少：跟着要飞多远走，封顶 120px。远了是一跳，越过目标再落下来；近了只是一挑。
  const lift = Math.min(120, 24 + Math.hypot(end.x - start.x, end.y - start.y) * 0.2);
  const control = { x: (start.x + end.x) / 2, y: Math.min(start.y, end.y) - lift };
  const along = (a: number, b: number, c: number) =>
    (1 - progress) ** 2 * a + 2 * (1 - progress) * progress * b + progress ** 2 * c;
  const arc = Math.sin(Math.PI * progress);
  const size = from.width + (to.width - from.width) * progress;
  return {
    centerX: along(start.x, control.x, end.x),
    centerY: along(start.y, control.y, end.y),
    scale: (size / from.width) * (1 - 0.07 * arc),
    rotate: 4 * arc * Math.sign(end.x - start.x),
  };
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
}

const CAPTIONS: Record<AvatarMood, string> = {
  idle: '小黑在待命',
  waking: '小黑刚睡醒',
  working: '小黑在干活',
  making: '小黑在琢磨',
  celebrate: '做完啦',
  waiting: '等你点头',
  error: '遇到点麻烦',
};

/** 窗台上那一行字：在跑时用运行状态（「正在读取文件」「等你确认：…」），否则用状态自己的说法。 */
export function captionOf(mood: AvatarMood, status: string): string {
  const live = mood === 'working' || mood === 'making' || mood === 'waiting';
  return live && status ? status : CAPTIONS[mood];
}
