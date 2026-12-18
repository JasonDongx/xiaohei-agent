import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TimelineItem } from './protocol.ts';
import {
  WORK_IDLE_MS,
  captionOf,
  clipEndAt,
  clipOf,
  clipRateAt,
  dropShot,
  flightPose,
  isOneShotClip,
  noteShot,
  resolveMood,
  shotAfterRun,
  steadyMood,
  takeShot,
  turnHands,
  type Box,
} from '../../desktop/renderer/src/avatar-state.ts';

const user = (id = 'u'): TimelineItem => ({ id, kind: 'user', text: '问', timestamp: 1 });
const reply = (patch: Partial<Extract<TimelineItem, { kind: 'assistant' }>> = {}): TimelineItem => ({
  id: 'a',
  kind: 'assistant',
  text: '好了',
  timestamp: 2,
  state: 'complete',
  ...patch,
});
const tool = (name: string, state: 'running' | 'complete' | 'error', approval?: 'pending'): TimelineItem => ({
  id: `t-${name}-${state}`,
  kind: 'tool',
  toolCallId: `${name}-${state}`,
  name,
  timestamp: 2,
  state,
  ...(approval
    ? { approval: { id: 'ap', state: approval, title: '执行命令', toolName: name } as Extract<TimelineItem, { kind: 'tool' }>['approval'] }
    : {}),
});

describe('steadyMood', () => {
  it('没在跑就是待命，哪怕时间线里留着没收尾的工具', () => {
    assert.equal(steadyMood(false, [user(), tool('bash', 'running')], true), 'idle');
  });

  it('在跑：有工具在执行、正在出字是 working，还没动静是 making', () => {
    assert.equal(steadyMood(true, [user(), tool('read', 'running')], false), 'working');
    assert.equal(steadyMood(true, [user(), reply({ state: 'streaming' })], false), 'working');
    assert.equal(steadyMood(true, [user()], false), 'making');
  });

  it('只在思考不算干活：思考中、还没开始出字，仍是琢磨', () => {
    assert.equal(steadyMood(true, [user(), reply({ state: 'streaming', text: '' })], false), 'making');
  });

  it('动过手就一直算干活：工具都结束了也在惯性里', () => {
    assert.equal(steadyMood(true, [user(), tool('read', 'complete')], true), 'working');
    assert.equal(steadyMood(true, [user(), tool('read', 'complete')], false), 'making');
  });

  it('惯性只在动过手的轮里算数：新一轮刚提问不带上一轮的', () => {
    assert.equal(steadyMood(true, [user('u1'), tool('bash', 'complete'), user('u2')], true), 'making');
  });

  it('只看本轮：上一轮遗留的 running 工具不算', () => {
    assert.equal(steadyMood(true, [user('u1'), tool('bash', 'running'), user('u2'), reply({ state: 'streaming', text: '' })], false), 'making');
  });

  it('有工具等确认就是 waiting，优先于 working', () => {
    assert.equal(steadyMood(true, [user(), tool('read', 'running'), tool('bash', 'running', 'pending')], true), 'waiting');
  });
});

describe('干活的惯性', () => {
  it('本轮动过手：出现过工具就算，结束后也算', () => {
    assert.deepEqual(turnHands([user(), tool('read', 'complete')]), { touched: true, running: '', typing: false });
    assert.equal(turnHands([user(), tool('bash', 'running')]).touched, true);
  });

  it('本轮还没动手：新一轮提问之后只有出字', () => {
    const typing = turnHands([user(), reply({ state: 'streaming' })]);
    assert.equal(typing.touched, false);
    assert.equal(typing.typing, true);
    assert.deepEqual(turnHands([user(), reply({ state: 'streaming', text: '' })]), { touched: false, running: '', typing: false });
    // 上一轮的工具、新一轮的提问：不算这一轮动过手。
    assert.deepEqual(turnHands([user('u1'), tool('bash', 'running'), user('u2')]), { touched: false, running: '', typing: false });
  });

  it('在跑的工具拼成串：起落、换工具都会变，出字不变', () => {
    const running = turnHands([user(), tool('read', 'running'), tool('bash', 'running')]).running;
    assert.ok(running.includes('read-running') && running.includes('bash-running'));
    assert.equal(turnHands([user(), tool('read', 'running'), tool('bash', 'complete')]).running, 'read-running');
    assert.equal(turnHands([user(), tool('read', 'complete'), reply({ state: 'streaming' })]).running, '');
  });

  it('惯性窗口是一分钟', () => {
    assert.equal(WORK_IDLE_MS, 60_000);
  });
});

describe('shotAfterRun', () => {
  it('做完 → celebrate，出错（含自动停下）→ error，被停掉 → 回到待命', () => {
    assert.equal(shotAfterRun('completed'), 'celebrate');
    assert.equal(shotAfterRun('failed'), 'error');
    assert.equal(shotAfterRun('cancelled'), null);
  });

  it('做完一直循环到下一问，只有醒来播一遍就收', () => {
    assert.equal(isOneShotClip('level-up'), false);
    assert.equal(isOneShotClip('waking'), true);
  });
});

describe('没送到的结局', () => {
  it('在别的会话里做完、出错，记在它名下，切进去取走演一次', () => {
    const pending = noteShot(new Map(), 'b', 'completed');
    assert.equal(pending.get('b'), 'celebrate');
    const taken = takeShot(pending, 'b');
    assert.equal(taken.shot, 'celebrate');
    assert.equal(taken.pending.has('b'), false);
    // 取过就没了：再切回去回到待命。
    assert.equal(takeShot(taken.pending, 'b').shot, null);
    assert.equal(noteShot(new Map(), 'c', 'failed').get('c'), 'error');
  });

  it('被停掉就把旧的收掉', () => {
    const pending = noteShot(new Map(), 'b', 'completed');
    assert.equal(noteShot(pending, 'b', 'cancelled').has('b'), false);
    assert.equal(dropShot(pending, 'b').has('b'), false);
    // 没挂结局的名字、没有会话都不动。
    assert.equal(dropShot(pending, null), pending);
    assert.equal(takeShot(pending, 'c').pending, pending);
    assert.equal(takeShot(pending, null).shot, null);
  });
});

describe('resolveMood', () => {
  it('等确认压过一切', () => {
    assert.equal(resolveMood('waiting', 'celebrate'), 'waiting');
  });

  it('出错和做完留在待命之上；在跑时（新一轮开始会清掉结局）以在跑为准', () => {
    assert.equal(resolveMood('idle', 'error'), 'error');
    assert.equal(resolveMood('idle', 'celebrate'), 'celebrate');
    assert.equal(resolveMood('working', 'waking'), 'working');
  });

  it('什么都没在做才轮到醒来', () => {
    assert.equal(resolveMood('idle', 'waking'), 'waking');
    assert.equal(resolveMood('idle', null), 'idle');
  });
});

describe('醒来的剧本', () => {
  it('站定就开始加速，闭眼干等那段不磨蹭', () => {
    assert.equal(clipRateAt('waking', 0.5), 1);
    // 1.3s 站好时还闭着眼，往后的静止段一下就带过去。
    assert.equal(clipRateAt('waking', 1.29), 1);
    assert.ok(clipRateAt('waking', 1.4) > 3);
    assert.ok(clipRateAt('waking', 2.0) > 3);
    // 睁眼以后恢复原速，让人看清这一眼。
    assert.equal(clipRateAt('waking', 2.8), 1);
  });

  it('睁眼看过来就收，不播后面又趟回去的那段', () => {
    const end = clipEndAt('waking');
    assert.ok(end !== undefined && end > 2.9 && end < 3.5);
  });

  it('其余素材原速播完整段', () => {
    for (const clip of ['idle', 'working', 'making', 'level-up'] as const) {
      assert.equal(clipRateAt(clip, 2.0), 1);
      assert.equal(clipEndAt(clip), undefined);
    }
  });
});

describe('clipOf / captionOf', () => {
  it('等确认和出错没有专属素材，沿用待机', () => {
    assert.equal(clipOf('waiting'), 'idle');
    assert.equal(clipOf('error'), 'idle');
    assert.equal(clipOf('celebrate'), 'level-up');
  });

  it('在跑时窗台上写运行状态，没有就用状态自己的说法；不在跑时不用残留的状态文案', () => {
    assert.equal(captionOf('working', '正在读取文件'), '正在读取文件');
    assert.equal(captionOf('waiting', '等你确认：执行命令'), '等你确认：执行命令');
    assert.equal(captionOf('working', ''), '小黑在干活');
    assert.equal(captionOf('idle', '任务已停止'), '小黑在待命');
  });
});

describe('flightPose', () => {
  const from: Box = { x: 400, y: 300, width: 212, height: 212 };
  const to: Box = { x: 1000, y: 60, width: 212, height: 212 };
  const center = (box: Box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

  it('从起点出发、正好落在终点，落地时不缩放不倾斜', () => {
    const start = flightPose(from, to, 0);
    assert.deepEqual([start.centerX, start.centerY, start.scale, start.rotate], [center(from).x, center(from).y, 1, 0]);
    const end = flightPose(from, to, 1);
    assert.ok(Math.abs(end.centerX - center(to).x) < 1e-9 && Math.abs(end.centerY - center(to).y) < 1e-9);
    assert.ok(Math.abs(end.scale - 1) < 1e-9 && Math.abs(end.rotate) < 1e-9);
  });

  it('是一跳：先越过目标再落下来；半路略小一点，朝右飞就向右倾', () => {
    const highest = Math.min(...Array.from({ length: 101 }, (_, i) => flightPose(from, to, i / 100).centerY));
    assert.ok(highest < center(to).y - 20);
    const mid = flightPose(from, to, 0.5);
    assert.ok(mid.scale < 1 && mid.rotate > 0);
  });

  it('t 超出 0–1 按两头算；目标大小不同时落地正好是目标的大小', () => {
    assert.deepEqual(flightPose(from, to, 1.4), flightPose(from, to, 1));
    assert.deepEqual(flightPose(from, to, -0.2), flightPose(from, to, 0));
    const bigger = flightPose(from, { ...to, width: 318, height: 318 }, 1);
    assert.ok(Math.abs(bigger.scale - 1.5) < 1e-9);
  });
});
