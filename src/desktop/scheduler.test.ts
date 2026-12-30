import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CATCH_UP_WINDOW_MS, type ScheduleDraft, type ScheduledRunResult, type ScheduleWhen } from '../schedule.ts';
import { Scheduler, type ScheduledRunOutcome, type ScheduledRunRequest, type SchedulerNotice } from './scheduler.ts';
import { ScheduleStore } from './schedule-store.ts';

// 2026-12-10 是周四，本地时间。每天 09:00 的任务，下次是 12-11 09:00。
const DAILY: ScheduleWhen = { kind: 'weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' };
const T0 = new Date(2026, 11, 10, 14, 40, 0);
const NINE = new Date(2026, 11, 11, 9, 0, 0);
const draft = (name: string, when: ScheduleWhen = DAILY, extra: Partial<ScheduleDraft> = {}): ScheduleDraft => ({
  name,
  prompt: '看一下',
  workspaceId: null,
  when,
  permission: 'readonly',
  quiet: true,
  ...extra,
});

type Harness = {
  store: ScheduleStore;
  scheduler: Scheduler;
  clock: { now: Date };
  started: ScheduledRunRequest[];
  notices: SchedulerNotice[];
  errors: unknown[];
  /** 让正在等的运行按这个结果结束。 */
  finish(name: string, outcome?: ScheduledRunOutcome): void;
};

async function withScheduler(
  check: (h: Harness) => Promise<void>,
  options: { maxConcurrent?: number; maxRunMs?: number; workspaceExists?: (id: string | null) => boolean; autoFinish?: ScheduledRunOutcome } = {},
): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-scheduler-'));
  try {
    const store = await ScheduleStore.open(dataDir, T0);
    const clock = { now: T0 };
    const started: ScheduledRunRequest[] = [];
    const notices: SchedulerNotice[] = [];
    const errors: unknown[] = [];
    const waiting = new Map<string, (outcome: ScheduledRunOutcome) => void>();
    const scheduler = new Scheduler({
      store,
      now: () => clock.now,
      ...(options.maxConcurrent ? { maxConcurrent: options.maxConcurrent } : {}),
      ...(options.maxRunMs ? { maxRunMs: options.maxRunMs } : {}),
      ...(options.workspaceExists ? { workspaceExists: async (task) => options.workspaceExists!(task.workspaceId) } : {}),
      run: (request) => {
        started.push(request);
        if (options.autoFinish) return Promise.resolve(options.autoFinish);
        return new Promise<ScheduledRunOutcome>((resolve) => {
          waiting.set(request.task.name, resolve);
          request.signal.addEventListener('abort', () => resolve({ result: 'failed', summary: '被中止' }), { once: true });
        });
      },
      notify: (notice) => notices.push(notice),
      onError: (error) => errors.push(error),
    });
    // Scheduler 里的定时器和单次超时都 unref 了；测试进程没有 Electron 的事件循环兜底，
    // 等超时类 Promise 时事件循环会提前结束，Node 会把没结果的测试判成 cancelledByParent。
    const keepAlive = setInterval(() => undefined, 1000);
    try {
      await check({
        store,
        scheduler,
        clock,
        started,
        notices,
        errors,
        finish: (name, outcome = { result: 'done' }) => waiting.get(name)?.(outcome),
      });
    } finally {
      clearInterval(keepAlive);
      await scheduler.stop();
    }
  } finally {
    await chmod(dataDir, 0o700).catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
}

const at = (offsetMs: number) => new Date(NINE.getTime() + offsetMs);

describe('Scheduler 到点就跑', () => {
  it('没到点不跑；到点跑一次，下次时间已推到明天，跑完记结果', () =>
    withScheduler(async ({ store, scheduler, clock, started }) => {
      const { id } = await store.create(draft('巡检'), T0);
      await scheduler.tick();
      assert.equal(started.length, 0);

      clock.now = at(30_000);
      await scheduler.tick();
      assert.equal(started.length, 1);
      assert.equal(started[0].task.id, id);
      assert.deepEqual(started[0].plannedAt, NINE);
      assert.equal(started[0].catchUp, false);
      assert.equal(store.get(id)?.nextRunAt, new Date(2026, 11, 12, 9, 0).toISOString());
      assert.equal(scheduler.isRunning(id), true);
    }, { autoFinish: undefined }));

  it('跑完之后记下结果和会话；再 tick 不会重复触发同一次', () =>
    withScheduler(
      async ({ store, scheduler, clock, started }) => {
        const { id } = await store.create(draft('巡检'), T0);
        clock.now = at(10_000);
        await scheduler.tick();
        await scheduler.settled();
        assert.equal(started.length, 1);
        assert.deepEqual(store.get(id)?.lastRun, { at: clock.now.toISOString(), result: 'none', sessionId: 'session-1' });

        await scheduler.tick();
        await scheduler.settled();
        assert.equal(started.length, 1, '同一次不能触发第二遍');
      },
      { autoFinish: { result: 'none', sessionId: 'session-1' } },
    ));
});

describe('Scheduler 错过的怎么办', () => {
  it('晚到超过宽限期但在 24 小时内：补跑一次，标成补跑，并先发「开始补跑」的通知', () =>
    withScheduler(async ({ store, scheduler, clock, started, notices, finish }) => {
      const { id } = await store.create(draft('巡检'), T0);
      clock.now = at(3 * 3600_000);
      await scheduler.tick();
      assert.equal(started.length, 1);
      assert.equal(started[0].catchUp, true);
      assert.deepEqual(started[0].plannedAt, NINE);
      assert.deepEqual(notices.map((notice) => notice.kind), ['catch-up-started']);
      // 补一次之后下次时间从「现在」重算：是明天，不是把错过的都补上。
      assert.equal(store.get(id)?.nextRunAt, new Date(2026, 11, 12, 9, 0).toISOString());
      finish('巡检', { result: 'done', summary: '补完了' });
      await scheduler.settled();
      assert.deepEqual(notices.map((notice) => notice.kind), ['catch-up-started', 'done']);
    }));

  it('睡了三天：只补最近一次，更早的丢掉', () =>
    withScheduler(async ({ store, scheduler, clock, started, finish }) => {
      const { id } = await store.create(draft('巡检'), T0);
      clock.now = new Date(2026, 11, 14, 8, 0);
      await scheduler.tick();
      // 12-11 09:00 已经过了 24 小时窗口，放弃；放弃之后下次是 12-14 09:00，还没到，所以这次不跑。
      assert.equal(started.length, 0);
      assert.equal(store.get(id)?.lastRun?.result, 'missed');
      assert.equal(store.get(id)?.nextRunAt, new Date(2026, 11, 14, 9, 0).toISOString());
      finish('巡检');
    }));

  it('超过补跑窗口：放弃，记「错过」，不通知，下次时间往后推', () =>
    withScheduler(async ({ store, scheduler, clock, started, notices }) => {
      const { id } = await store.create(draft('巡检'), T0);
      clock.now = at(CATCH_UP_WINDOW_MS + 60_000);
      await scheduler.tick();
      assert.equal(started.length, 0);
      assert.equal(notices.length, 0);
      assert.equal(store.get(id)?.lastRun?.result, 'missed');
      assert.equal(store.get(id)?.failStreak, 0, '错过不算失败');
    }));
});

describe('Scheduler 不叠加、有上限', () => {
  it('上一次还没跑完：到下一个点也不再开新的', () =>
    withScheduler(async ({ store, scheduler, clock, started, finish }) => {
      await store.create(draft('巡检', { kind: 'interval', everyMinutes: 15 }), T0);
      clock.now = new Date(T0.getTime() + 15 * 60_000 + 1000);
      await scheduler.tick();
      assert.equal(started.length, 1);
      clock.now = new Date(T0.getTime() + 31 * 60_000);
      await scheduler.tick();
      assert.equal(started.length, 1, '还在跑，不叠加');
      finish('巡检');
      await scheduler.settled();
      await scheduler.tick();
      assert.equal(started.length, 2, '跑完之后下一个点才会再来');
    }));

  it('名额满了顺延到下个 tick，不丢；先到点的先跑', () =>
    withScheduler(
      async ({ store, scheduler, clock, started, finish }) => {
        // 三个任务都是 09:00，创建顺序决定不了先后：让 b 的计划时间最早。
        await store.create(draft('c', { kind: 'weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '09:10' }), T0);
        await store.create(draft('b', { kind: 'weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' }), T0);
        await store.create(draft('a', { kind: 'weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '09:05' }), T0);
        clock.now = at(11 * 60_000);
        await scheduler.tick();
        assert.deepEqual(started.map((request) => request.task.name), ['b', 'a'], '只放两个，早的先跑');
        assert.equal(scheduler.runningCount, 2);

        finish('b');
        // 名额是运行收尾记完账（写盘）才还回来的，等到真的腾出来再看。
        for (let tries = 0; tries < 100 && scheduler.runningCount >= 2; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(scheduler.runningCount, 1, 'b 收尾后应该腾出一个名额');
        await scheduler.tick();
        assert.deepEqual(started.map((request) => request.task.name), ['b', 'a', 'c'], '腾出名额后第三个补上');
        finish('a');
        finish('c');
      },
      { maxConcurrent: 2 },
    ));

  it('手动、已停用的任务永远不会被调度', () =>
    withScheduler(async ({ store, scheduler, clock, started }) => {
      await store.create(draft('手动', { kind: 'manual' }), T0);
      const off = await store.create(draft('停用'), T0);
      await store.setEnabled(off.id, false, T0);
      clock.now = at(60_000);
      await scheduler.tick();
      assert.equal(started.length, 0);
    }));
});

describe('Scheduler 失败和停用', () => {
  it('连续失败 3 次自动停用，并发「已停用」通知；之后不再触发', () =>
    withScheduler(
      async ({ store, scheduler, clock, started, notices }) => {
        const { id } = await store.create(draft('巡检', { kind: 'interval', everyMinutes: 15 }), T0);
        for (let round = 1; round <= 3; round += 1) {
          clock.now = new Date(clock.now.getTime() + 16 * 60_000);
          await scheduler.tick();
          await scheduler.settled();
          assert.equal(started.length, round);
        }
        assert.equal(store.get(id)?.enabled, false);
        assert.equal(store.get(id)?.disabledReason, 'failures');
        assert.deepEqual(notices.map((notice) => notice.kind), ['failed', 'failed', 'failed', 'stopped']);

        clock.now = new Date(clock.now.getTime() + 16 * 60_000);
        await scheduler.tick();
        assert.equal(started.length, 3);
      },
      { autoFinish: { result: 'failed', summary: '模型请求超时' } },
    ));

  it('运行器自己抛错：按失败算、报给 onError，调度器不倒', () =>
    withScheduler(async ({ store, scheduler, clock, notices, errors }) => {
      const { id } = await store.create(draft('巡检'), T0);
      const broken = new Scheduler({
        store,
        now: () => clock.now,
        run: () => Promise.reject(new Error('建会话失败')),
        notify: (notice) => notices.push(notice),
        onError: (error) => errors.push(error),
      });
      clock.now = at(5_000);
      await broken.tick();
      await broken.settled();
      assert.equal(store.get(id)?.failStreak, 1);
      assert.equal(store.get(id)?.lastRun?.result, 'failed');
      assert.equal(errors.length, 1);
      assert.equal(notices[0]?.kind, 'failed');
      assert.equal(notices[0] && 'summary' in notices[0] ? notices[0].summary : '', '建会话失败');
      await broken.stop();
    }));

  it('单次超时：到点中止，按失败记', () =>
    withScheduler(
      async ({ store, scheduler, clock, notices }) => {
        const { id } = await store.create(draft('巡检'), T0);
        clock.now = at(1_000);
        await scheduler.tick();
        await scheduler.settled();
        assert.equal(store.get(id)?.lastRun?.result, 'failed');
        assert.equal(notices[0]?.kind, 'failed');
      },
      { maxRunMs: 30 },
    ));

  it('仓库没了：停用并通知，不开会话', () =>
    withScheduler(
      async ({ store, scheduler, clock, started, notices }) => {
        const { id } = await store.create(draft('巡检', DAILY, { workspaceId: 'ws-gone' }), T0);
        clock.now = at(1_000);
        await scheduler.tick();
        assert.equal(started.length, 0);
        assert.equal(store.get(id)?.disabledReason, 'workspace-missing');
        assert.deepEqual(notices.map((notice) => notice.kind), ['stopped']);
      },
      { workspaceExists: (id) => id !== 'ws-gone' },
    ));
});

describe('Scheduler 通知', () => {
  const run = (result: ScheduledRunResult) => withScheduler(
    async ({ store, scheduler, clock, notices }) => {
      await store.create(draft('巡检'), T0);
      clock.now = at(1_000);
      await scheduler.tick();
      await scheduler.settled();
      assert.deepEqual(notices.map((notice) => notice.kind), result === 'none' ? [] : [result]);
    },
    { autoFinish: { result, sessionId: 'session-1' } },
  );

  it('有发现、做完、失败、被打断都通知；「无发现」静默', async () => {
    await run('found');
    await run('done');
    await run('failed');
    await run('interrupted');
    await run('none');
  });

  it('应用正在退出时被中止的运行：不算失败，不推进失败次数', () =>
    withScheduler(async ({ store, scheduler, clock, started, notices }) => {
      const { id } = await store.create(draft('巡检'), T0);
      clock.now = at(1_000);
      await scheduler.tick();
      assert.equal(started.length, 1);
      await scheduler.stop();
      assert.equal(store.get(id)?.failStreak, 0);
      assert.equal(store.get(id)?.lastRun?.result, 'interrupted');
      assert.deepEqual(notices.map((notice) => notice.kind), ['interrupted']);
    }));

  it('stop 之后不再触发新的', () =>
    withScheduler(async ({ store, scheduler, clock, started }) => {
      await store.create(draft('巡检'), T0);
      await scheduler.stop();
      clock.now = at(1_000);
      await scheduler.tick();
      assert.equal(started.length, 0);
    }));
});

describe('Scheduler.beforeScan', () => {
  it('每轮看之前先跑一次；它出错只记一笔，不影响这一轮', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-scheduler-before-'));
    try {
      const store = await ScheduleStore.open(dataDir, T0);
      let calls = 0;
      let boom = true;
      const errors: unknown[] = [];
      const scheduler = new Scheduler({
        store,
        now: () => T0,
        beforeScan: async () => {
          calls += 1;
          if (boom) {
            boom = false;
            throw new Error('同步失败');
          }
        },
        run: async () => ({ result: 'done' }),
        onError: (error) => errors.push(error),
      });
      await scheduler.tick();
      assert.equal(calls, 1);
      assert.equal(errors.length, 1);
      await scheduler.tick();
      assert.equal(calls, 2);
      await scheduler.stop();
    } finally {
      await chmod(dataDir, 0o700).catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
