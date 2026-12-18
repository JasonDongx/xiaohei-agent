import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CATCH_UP_WINDOW_MS,
  classifyDue,
  cleanTasks,
  dayLabel,
  describeWhen,
  draftProblem,
  isNoFindings,
  MAX_SCHEDULED_TASKS,
  nextRunAfter,
  ON_TIME_GRACE_MS,
  readDraft,
  relativeFromNow,
  resultForReply,
  scheduledPrompt,
  scheduledTitle,
  summarizeReply,
  whenProblem,
  type ScheduleDraft,
  type ScheduleWhen,
} from './schedule.ts';

// 2026-12-10 是周四。所有时间都用本地时区构造，测试和机器时区无关。
const THURSDAY_1440 = new Date(2026, 11, 10, 14, 40, 0);
const WORKDAYS = [1, 2, 3, 4, 5];
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const weekly = (days: number[], time: string): ScheduleWhen => ({ kind: 'weekly', days, time });
const draft = (when: ScheduleWhen, extra: Partial<ScheduleDraft> = {}): ScheduleDraft => ({
  name: '每日 CI 巡检',
  prompt: '看一下 CI',
  workspaceId: 'ws-1',
  when,
  permission: 'readonly',
  quiet: true,
  ...extra,
});
const ids = (() => {
  let count = 0;
  return () => `sched-test${(count += 1)}`;
})();

describe('nextRunAfter', () => {
  it('每周几：今天已经过点就找下一个符合的日子，周五之后跳到下周一', () => {
    assert.deepEqual(nextRunAfter(weekly(WORKDAYS, '09:00'), THURSDAY_1440), new Date(2026, 11, 11, 9, 0));
    assert.deepEqual(nextRunAfter(weekly(WORKDAYS, '09:00'), new Date(2026, 11, 11, 10, 0)), new Date(2026, 11, 14, 9, 0));
  });

  it('今天还没到点就是今天；刚好到点算「已经到了」，要严格晚于 after', () => {
    assert.deepEqual(nextRunAfter(weekly(ALL_DAYS, '17:00'), THURSDAY_1440), new Date(2026, 11, 10, 17, 0));
    assert.deepEqual(nextRunAfter(weekly(ALL_DAYS, '09:00'), new Date(2026, 11, 10, 9, 0, 0)), new Date(2026, 11, 11, 9, 0));
  });

  it('只选了今天这个星期几、又过了点：下周同一天', () => {
    assert.deepEqual(nextRunAfter(weekly([4], '09:00'), THURSDAY_1440), new Date(2026, 11, 17, 9, 0));
  });

  it('每隔一段时间：从 after 往后数；一次性：没到才有；手动：没有', () => {
    assert.deepEqual(nextRunAfter({ kind: 'interval', everyMinutes: 120 }, THURSDAY_1440), new Date(2026, 11, 10, 16, 40));
    const at = new Date(2026, 11, 12, 8, 0).toISOString();
    assert.deepEqual(nextRunAfter({ kind: 'once', at }, THURSDAY_1440), new Date(at));
    assert.equal(nextRunAfter({ kind: 'once', at: new Date(2026, 11, 9, 8, 0).toISOString() }, THURSDAY_1440), undefined);
    assert.equal(nextRunAfter({ kind: 'manual' }, THURSDAY_1440), undefined);
  });

  it('跨夏令时：每天 09:00 在换季前后都还是本地 09:00，不是加 24 小时', () => {
    const before = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      // 2026-03-08 美国夏令时开始，当天只有 23 个小时。
      const saturday = new Date(2026, 2, 7, 10, 0);
      const next = nextRunAfter(weekly(ALL_DAYS, '09:00'), saturday);
      assert.ok(next);
      assert.equal(next.getDate(), 8);
      assert.equal(next.getHours(), 9);
      const after = nextRunAfter(weekly(ALL_DAYS, '09:00'), next);
      assert.ok(after);
      assert.equal(after.getDate(), 9);
      assert.equal(after.getHours(), 9);
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});

describe('classifyDue', () => {
  const planned = new Date(2026, 11, 10, 9, 0, 0);
  const at = (offsetMs: number) => classifyDue(planned.toISOString(), new Date(planned.getTime() + offsetMs));

  it('还没到、没有计划时间、时间写坏了都算没到', () => {
    assert.equal(at(-1), 'not-due');
    assert.equal(classifyDue(undefined, THURSDAY_1440), 'not-due');
    assert.equal(classifyDue('nope', THURSDAY_1440), 'not-due');
  });

  it('晚到宽限期内算准时，之后在 24 小时内算补跑，更久就放弃', () => {
    assert.equal(at(0), 'on-time');
    assert.equal(at(ON_TIME_GRACE_MS), 'on-time');
    assert.equal(at(ON_TIME_GRACE_MS + 1), 'catch-up');
    assert.equal(at(CATCH_UP_WINDOW_MS), 'catch-up');
    assert.equal(at(CATCH_UP_WINDOW_MS + 1), 'missed');
  });
});

describe('whenProblem', () => {
  it('合格的规则没有问题', () => {
    for (const when of [{ kind: 'manual' }, { kind: 'interval', everyMinutes: 15 }, weekly([1], '00:00'), weekly(ALL_DAYS, '23:59')] as ScheduleWhen[]) {
      assert.equal(whenProblem(when), undefined);
    }
  });

  it('间隔太短、太长、不是整数', () => {
    assert.match(whenProblem({ kind: 'interval', everyMinutes: 14 }) ?? '', /最小间隔 15 分钟/);
    assert.match(whenProblem({ kind: 'interval', everyMinutes: 7 * 24 * 60 + 1 }) ?? '', /最长间隔/);
    assert.ok(whenProblem({ kind: 'interval', everyMinutes: 30.5 }));
    assert.ok(whenProblem({ kind: 'interval', everyMinutes: 0 }));
  });

  it('每周几：没选天、星期超范围、重复、时间格式不对', () => {
    assert.match(whenProblem(weekly([], '09:00')) ?? '', /至少选一天/);
    assert.ok(whenProblem(weekly([7], '09:00')));
    assert.ok(whenProblem(weekly([1, 1], '09:00')));
    for (const time of ['9:00', '24:00', '09:60', '09:00:00', '']) assert.ok(whenProblem(weekly([1], time)), time);
  });

  it('一次性的时间已经过了只在传 now 时才算问题（读文件时不能把它判成坏数据）', () => {
    const past: ScheduleWhen = { kind: 'once', at: new Date(2026, 11, 9, 8, 0).toISOString() };
    assert.equal(whenProblem(past), undefined);
    assert.match(whenProblem(past, THURSDAY_1440) ?? '', /已经过了/);
  });
});

describe('readDraft / draftProblem', () => {
  const valid = { name: ' 巡检 ', prompt: ' 看一下 ', workspaceId: 'ws-1', when: { kind: 'manual' }, permission: 'readonly' };

  it('整理空白，quiet 默认开，自由对话是 null，空的模型名不留', () => {
    const result = readDraft({ ...valid, workspaceId: undefined, modelId: '  ' });
    assert.deepEqual(result, { name: '巡检', prompt: '看一下', workspaceId: null, when: { kind: 'manual' }, permission: 'readonly', quiet: true });
  });

  it('形状不对返回 undefined：缺字段、权限档不认识、类型错', () => {
    for (const bad of [null, 'x', [], {}, { ...valid, permission: 'full' }, { ...valid, name: 1 }, { ...valid, workspaceId: 5 }, { ...valid, quiet: 'yes' }, { ...valid, when: { kind: 'cron' } }]) {
      assert.equal(readDraft(bad), undefined);
    }
  });

  it('多余的字段丢掉，不会被带进存储', () => {
    const result = readDraft({ ...valid, id: 'x', enabled: false, nextRunAt: 'x', when: { kind: 'manual', evil: 1 } });
    assert.ok(result);
    assert.deepEqual(Object.keys(result).sort(), ['name', 'permission', 'prompt', 'quiet', 'when', 'workspaceId']);
    assert.deepEqual(result.when, { kind: 'manual' });
  });

  it('内容问题：名称、提示词、长度、仓库 id', () => {
    assert.match(draftProblem(draft({ kind: 'manual' }, { name: '' })) ?? '', /名字/);
    assert.match(draftProblem(draft({ kind: 'manual' }, { name: 'x'.repeat(41) })) ?? '', /最多 40/);
    assert.match(draftProblem(draft({ kind: 'manual' }, { prompt: '' })) ?? '', /提示词/);
    assert.match(draftProblem(draft({ kind: 'manual' }, { prompt: 'x'.repeat(12_001) })) ?? '', /12000/);
    assert.match(draftProblem(draft({ kind: 'manual' }, { workspaceId: '../etc' })) ?? '', /仓库/);
    assert.equal(draftProblem(draft({ kind: 'manual' })), undefined);
  });
});

describe('describeWhen', () => {
  it('常见写法读起来像人话', () => {
    assert.equal(describeWhen({ kind: 'manual' }), '仅手动');
    assert.equal(describeWhen(weekly(ALL_DAYS, '09:00')), '每天 09:00');
    assert.equal(describeWhen(weekly([5, 4, 3, 2, 1], '09:30')), '工作日 09:30');
    assert.equal(describeWhen(weekly([0, 1, 3], '10:00')), '每周一、三、日 10:00');
    assert.equal(describeWhen({ kind: 'interval', everyMinutes: 120 }), '每隔 2 小时');
    assert.equal(describeWhen({ kind: 'interval', everyMinutes: 45 }), '每隔 45 分钟');
    assert.equal(describeWhen({ kind: 'once', at: new Date(2026, 11, 12, 8, 5).toISOString() }), '只一次 12-12 08:05');
  });
});

describe('cleanTasks', () => {
  const good = (extra: Record<string, unknown> = {}) => ({ ...draft(weekly(WORKDAYS, '09:00')), ...extra });

  it('不是预期的形状就当空的', () => {
    for (const value of [undefined, null, 1, 'x', [], {}, { tasks: 'x' }, { tasks: {} }]) {
      assert.deepEqual(cleanTasks(value, THURSDAY_1440, ids), []);
    }
  });

  it('坏任务丢掉，好的留下；id 缺了、重了、写法不对都补新的', () => {
    const tasks = cleanTasks(
      { tasks: [good({ id: 'a' }), good({ id: 'a' }), good({ id: 'bad id!' }), good(), 'junk', null, good({ name: '' }), good({ when: { kind: 'interval', everyMinutes: 1 } })] },
      THURSDAY_1440,
      ids,
    );
    assert.equal(tasks.length, 4);
    assert.equal(tasks[0].id, 'a');
    assert.equal(new Set(tasks.map((task) => task.id)).size, 4);
  });

  it('启用着的任务缺 nextRunAt 就从现在重算；存着的合法时间保留（补跑要靠它）', () => {
    const [recomputed, kept] = cleanTasks(
      { tasks: [good({ id: 'a' }), good({ id: 'b', nextRunAt: new Date(2026, 11, 9, 9, 0).toISOString() })] },
      THURSDAY_1440,
      ids,
    );
    assert.equal(recomputed.nextRunAt, new Date(2026, 11, 11, 9, 0).toISOString());
    assert.equal(kept.nextRunAt, new Date(2026, 11, 9, 9, 0).toISOString());
  });

  it('停用的任务不留 nextRunAt，原因不认识就记成手动；手动类任务没有 nextRunAt', () => {
    const [off, manual] = cleanTasks(
      { tasks: [good({ id: 'a', enabled: false, disabledReason: '???', nextRunAt: new Date().toISOString() }), draft({ kind: 'manual' })] },
      THURSDAY_1440,
      ids,
    );
    assert.equal(off.enabled, false);
    assert.equal(off.disabledReason, 'manual');
    assert.equal(off.nextRunAt, undefined);
    assert.equal(manual.enabled, true);
    assert.equal(manual.nextRunAt, undefined);
  });

  it('一次性任务过了点又没记计划时间：当作用掉了，停用', () => {
    const [task] = cleanTasks({ tasks: [draft({ kind: 'once', at: new Date(2026, 11, 9, 8, 0).toISOString() })] }, THURSDAY_1440, ids);
    assert.equal(task.enabled, false);
    assert.equal(task.disabledReason, 'once-done');
  });

  it('失败次数取非负整数；上次结果要完整合法才留', () => {
    const [weird, fine] = cleanTasks(
      {
        tasks: [
          good({ id: 'a', failStreak: -4, lastRun: { at: 'x', result: 'found' } }),
          good({ id: 'b', failStreak: 2.9, lastRun: { at: '2026-12-10T01:00:00.000Z', result: 'failed', sessionId: 'session-1' } }),
        ],
      },
      THURSDAY_1440,
      ids,
    );
    assert.equal(weird.failStreak, 0);
    assert.equal(weird.lastRun, undefined);
    assert.equal(fine.failStreak, 2);
    assert.deepEqual(fine.lastRun, { at: '2026-12-10T01:00:00.000Z', result: 'failed', sessionId: 'session-1' });
  });

  it('限量', () => {
    const many = Array.from({ length: MAX_SCHEDULED_TASKS + 5 }, () => good());
    assert.equal(cleanTasks({ tasks: many }, THURSDAY_1440, ids).length, MAX_SCHEDULED_TASKS);
  });
});

describe('scheduledPrompt', () => {
  const task = { name: '每日 CI 巡检', prompt: '看一下 CI', quiet: true };

  it('先说明没人在看、要确认的会被拒，再接任务自己的提示词', () => {
    const text = scheduledPrompt(task, new Date(2026, 11, 10, 9, 0), new Date(2026, 11, 10, 9, 0), false);
    assert.match(text, /^【定时任务「每日 CI 巡检」】计划 12-10 09:00，现在 12-10 09:00。/);
    assert.match(text, /没有人在看.*直接拒绝，不要等待/);
    assert.match(text, /只写「无发现」/);
    assert.ok(text.endsWith('\n\n看一下 CI'));
    assert.ok(!text.includes('补跑'));
  });

  it('补跑时写明计划时间和现在，让模型知道数据可能比计划时间晚', () => {
    const text = scheduledPrompt(task, new Date(2026, 11, 9, 9, 0), new Date(2026, 11, 9, 23, 5), true);
    assert.match(text, /计划 12-09 09:00，现在 12-09 23:05（补跑，比计划时间晚）/);
  });

  it('不要求静默的任务不提「无发现」', () => {
    const text = scheduledPrompt({ ...task, quiet: false }, new Date(2026, 11, 10, 9, 0), new Date(2026, 11, 10, 9, 0), false);
    assert.ok(!text.includes('无发现'));
  });
});

describe('「无发现」判定', () => {
  it('只有这三个字才算，允许引号和句末标点、前后空白', () => {
    for (const text of ['无发现', ' 无发现\n', '无发现。', '「无发现」', '"无发现"', '无发现！', '“无发现”。']) {
      assert.equal(isNoFindings(text), true, text);
    }
  });

  it('多一个字、带解释、空回复都不算：宁可多打扰一次，不吞结果', () => {
    for (const text of ['', '无发现，但是有一个警告', '没有无发现', '无发现\n不过 npm test 被拒了', '基本无发现', '无发现 无发现']) {
      assert.equal(isNoFindings(text), false, text);
    }
  });

  it('要静默的任务按二分；不要静默的一律算做完了', () => {
    assert.equal(resultForReply(true, '无发现'), 'none');
    assert.equal(resultForReply(true, '有 2 个用例失败'), 'found');
    assert.equal(resultForReply(false, '无发现'), 'done');
  });
});

describe('摘要和标签', () => {
  it('摘要取第一行有字的内容，去掉 markdown 记号，过长截断', () => {
    assert.equal(summarizeReply('\n\n## **有发现**：2 个用例失败\n- 细节'), '有发现：2 个用例失败');
    assert.equal(summarizeReply('- `src/a.ts` 报错'), 'src/a.ts 报错');
    assert.equal(summarizeReply('   \n  '), '');
    assert.equal(summarizeReply('长'.repeat(100), 10), `${'长'.repeat(9)}…`);
  });

  it('会话标题日期在前，后面是任务名', () => {
    assert.equal(scheduledTitle('每日 CI 巡检', new Date(2026, 11, 10, 9, 0)), '12-10 每日 CI 巡检');
    assert.equal(scheduledTitle('早安·工作梳理与趣闻', new Date(2026, 11, 21, 10, 0)), '12-21 早安·工作梳理与趣闻');
    assert.equal(scheduledTitle('跨年任务', new Date(2027, 0, 5, 9, 0)), '01-05 跨年任务');
  });

  it('今天 / 明天 / 周几，和「N 小时后」', () => {
    const now = new Date(2026, 11, 10, 14, 40);
    assert.equal(dayLabel(new Date(2026, 11, 10, 17, 0), now), '今天 17:00');
    assert.equal(dayLabel(new Date(2026, 11, 11, 9, 0), now), '明天 09:00');
    assert.equal(dayLabel(new Date(2026, 11, 14, 9, 0), now), '周一 09:00');
    assert.equal(relativeFromNow(new Date(2026, 11, 10, 15, 15), now), '35 分钟后');
    assert.equal(relativeFromNow(new Date(2026, 11, 11, 9, 0), now), '18 小时后');
    assert.equal(relativeFromNow(new Date(2026, 11, 14, 9, 0), now), '4 天后');
    assert.equal(relativeFromNow(new Date(2026, 11, 10, 14, 40, 10), now), '1 分钟后');
  });
});
