import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MAX_SCHEDULED_TASKS, type ScheduleDraft, type ScheduleWhen } from '../schedule.ts';
import { ScheduleError, ScheduleStore } from './schedule-store.ts';

// 2026-12-10 是周四，本地时间。
const NOW = new Date(2026, 11, 10, 14, 40, 0);
const WORKDAYS: ScheduleWhen = { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' };
const draft = (when: ScheduleWhen = WORKDAYS, extra: Partial<ScheduleDraft> = {}): ScheduleDraft => ({
  name: '每日 CI 巡检',
  prompt: '看一下 CI',
  workspaceId: 'ws-1',
  when,
  permission: 'readonly',
  quiet: true,
  ...extra,
});

async function withDir(check: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-schedule-'));
  try {
    await check(dataDir);
  } finally {
    await chmod(dataDir, 0o700).catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe('ScheduleStore 读写', () => {
  it('没有文件就是空的；建出来的任务落盘，重新打开还在，下次时间已算好', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      assert.deepEqual(store.list(), []);
      const task = await store.create(draft(), NOW);
      assert.equal(task.enabled, true);
      assert.equal(task.failStreak, 0);
      assert.equal(task.nextRunAt, new Date(2026, 11, 11, 9, 0).toISOString());

      const reopened = await ScheduleStore.open(dataDir, NOW);
      assert.deepEqual(reopened.list(), [task]);
    }));

  it('文件不是合法 JSON：改名留着、当空的用，之后写入也不覆盖那份', () =>
    withDir(async (dataDir) => {
      await writeFile(path.join(dataDir, 'schedules.json'), '{ not json', 'utf8');
      const store = await ScheduleStore.open(dataDir, NOW);
      assert.deepEqual(store.list(), []);
      assert.equal(await readFile(path.join(dataDir, 'schedules.bad.json'), 'utf8'), '{ not json');
      await store.create(draft(), NOW);
      assert.equal(await readFile(path.join(dataDir, 'schedules.bad.json'), 'utf8'), '{ not json');
    }));

  it('读出来的是副本，改它不会改到存储里', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const created = await store.create(draft(), NOW);
      created.name = '被改了';
      store.list()[0].when = { kind: 'manual' };
      assert.equal(store.get(created.id)?.name, '每日 CI 巡检');
      assert.deepEqual(store.get(created.id)?.when, WORKDAYS);
    }));

  it('写盘失败：内存里也不留，之后还能重试', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      await store.create(draft(), NOW);
      await chmod(dataDir, 0o500);
      await assert.rejects(store.create(draft(WORKDAYS, { name: '第二个' }), NOW));
      assert.equal(store.list().length, 1);
      await chmod(dataDir, 0o700);
      await store.create(draft(WORKDAYS, { name: '第二个' }), NOW);
      assert.equal(store.list().length, 2);
    }));
});

describe('ScheduleStore 新建和修改', () => {
  it('内容不合格、一次性的时间已过、满了都抛 ScheduleError，不写盘', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      await assert.rejects(store.create(draft(WORKDAYS, { name: '' }), NOW), ScheduleError);
      await assert.rejects(store.create(draft({ kind: 'once', at: new Date(2026, 11, 9, 8, 0).toISOString() }), NOW), /已经过了/);
      await assert.rejects(store.create(draft({ kind: 'interval', everyMinutes: 5 }), NOW), /最小间隔/);
      for (let index = 0; index < MAX_SCHEDULED_TASKS; index += 1) await store.create(draft(WORKDAYS, { name: `任务 ${index}` }), NOW);
      await assert.rejects(store.create(draft(), NOW), /已经有 20 个/);
      assert.equal(store.list().length, MAX_SCHEDULED_TASKS);
    }));

  it('修改内容：启用着的按新规则重算下次时间；换成手动就没有下次时间；不动启用状态和失败次数', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const { id } = await store.create(draft(), NOW);
      const moved = await store.update(id, draft({ kind: 'weekly', days: [4], time: '17:00' }, { name: '改名了', modelId: 'api/flash' }), NOW);
      assert.equal(moved?.name, '改名了');
      assert.equal(moved?.modelId, 'api/flash');
      assert.equal(moved?.nextRunAt, new Date(2026, 11, 10, 17, 0).toISOString());

      const manual = await store.update(id, draft({ kind: 'manual' }), NOW);
      assert.equal(manual?.nextRunAt, undefined);
      assert.equal(manual?.modelId, undefined);
      assert.equal(manual?.enabled, true);
      assert.equal(await store.update('nope', draft(), NOW), undefined);
    }));

  it('停用的任务改内容后仍停用、没有下次时间', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const { id } = await store.create(draft(), NOW);
      await store.setEnabled(id, false, NOW);
      const updated = await store.update(id, draft({ kind: 'weekly', days: [1], time: '10:00' }), NOW);
      assert.equal(updated?.enabled, false);
      assert.equal(updated?.disabledReason, 'manual');
      assert.equal(updated?.nextRunAt, undefined);
    }));
});

describe('ScheduleStore 启用和停用', () => {
  it('停用清掉下次时间；重新启用从现在重算并清掉连续失败', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const { id } = await store.create(draft(), NOW);
      for (let count = 0; count < 3; count += 1) await store.recordResult(id, { result: 'failed', at: NOW });
      const stopped = store.get(id);
      assert.equal(stopped?.enabled, false);
      assert.equal(stopped?.disabledReason, 'failures');
      assert.equal(stopped?.nextRunAt, undefined);

      const again = await store.setEnabled(id, true, NOW);
      assert.equal(again?.enabled, true);
      assert.equal(again?.failStreak, 0);
      assert.equal(again?.disabledReason, undefined);
      assert.equal(again?.nextRunAt, new Date(2026, 11, 11, 9, 0).toISOString());
    }));

  it('一次性任务的时间过了就启用不了', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const at = new Date(2026, 11, 11, 8, 0).toISOString();
      const { id } = await store.create(draft({ kind: 'once', at }), NOW);
      await store.setEnabled(id, false, NOW);
      const later = new Date(2026, 11, 12, 8, 0);
      await assert.rejects(store.setEnabled(id, true, later), ScheduleError);
      assert.equal(store.get(id)?.enabled, false);
    }));

  it('disable 记原因；已经停用的不再改；删除后找不到', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const { id } = await store.create(draft(), NOW);
      assert.equal((await store.disable(id, 'workspace-missing'))?.disabledReason, 'workspace-missing');
      assert.equal((await store.disable(id, 'manual'))?.disabledReason, 'workspace-missing');
      assert.equal(await store.remove(id), true);
      assert.equal(await store.remove(id), false);
      assert.equal(store.get(id), undefined);
    }));
});

describe('ScheduleStore.markStarted：先推进再跑', () => {
  it('每周几：下次时间往后推，重启后读到的已是新的，不会把同一次再触发一遍', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const { id } = await store.create(draft(), NOW);
      const fire = new Date(2026, 11, 11, 9, 0, 3);
      const before = await store.markStarted(id, fire);
      assert.equal(before?.nextRunAt, new Date(2026, 11, 11, 9, 0).toISOString());
      assert.equal(store.get(id)?.nextRunAt, new Date(2026, 11, 14, 9, 0).toISOString());
      assert.equal((await ScheduleStore.open(dataDir, fire)).get(id)?.nextRunAt, new Date(2026, 11, 14, 9, 0).toISOString());
    }));

  it('补跑也是从「现在」重算：睡了三天回来，补一次，下次是下一个工作日，不是把三天都补上', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const { id } = await store.create(draft(), NOW);
      const back = new Date(2026, 11, 14, 8, 0);
      await store.markStarted(id, back);
      assert.equal(store.get(id)?.nextRunAt, new Date(2026, 11, 14, 9, 0).toISOString());
    }));

  it('每隔一段时间：从开跑时刻往后数', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const { id } = await store.create(draft({ kind: 'interval', everyMinutes: 60 }), NOW);
      const fire = new Date(2026, 11, 10, 15, 41, 0);
      await store.markStarted(id, fire);
      assert.equal(store.get(id)?.nextRunAt, new Date(2026, 11, 10, 16, 41).toISOString());
    }));

  it('一次性：开跑前就停用，不会再触发第二次', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const at = new Date(2026, 11, 11, 8, 0).toISOString();
      const { id } = await store.create(draft({ kind: 'once', at }), NOW);
      const started = await store.markStarted(id, new Date(at));
      assert.equal(started?.enabled, true);
      const after = store.get(id);
      assert.equal(after?.enabled, false);
      assert.equal(after?.disabledReason, 'once-done');
      assert.equal(after?.nextRunAt, undefined);
      assert.equal(await store.markStarted(id, new Date(at)), undefined);
    }));

  it('停用的、不存在的不跑；手动任务可以开跑，且没有计划时间可推', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const { id } = await store.create(draft(), NOW);
      await store.setEnabled(id, false, NOW);
      assert.equal(await store.markStarted(id, NOW), undefined);
      assert.equal(await store.markStarted('nope', NOW), undefined);

      const manual = await store.create(draft({ kind: 'manual' }, { name: '手动的' }), NOW);
      assert.equal((await store.markStarted(manual.id, NOW))?.id, manual.id);
      assert.equal(store.get(manual.id)?.enabled, true);
      assert.equal(store.get(manual.id)?.nextRunAt, undefined);
    }));
});

describe('ScheduleStore.recordResult：连续失败自动停用', () => {
  it('失败累计，第 3 次停用并告诉调用方；中间成功一次清零重新数', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const { id } = await store.create(draft(), NOW);
      assert.equal((await store.recordResult(id, { result: 'failed', at: NOW }))?.stopped, false);
      assert.equal((await store.recordResult(id, { result: 'failed', at: NOW }))?.task.failStreak, 2);
      assert.equal((await store.recordResult(id, { result: 'none', at: NOW }))?.task.failStreak, 0);
      await store.recordResult(id, { result: 'failed', at: NOW });
      await store.recordResult(id, { result: 'failed', at: NOW });
      const last = await store.recordResult(id, { result: 'failed', at: NOW, sessionId: 'session-9' });
      assert.equal(last?.stopped, true);
      assert.equal(last?.task.enabled, false);
      assert.equal(last?.task.disabledReason, 'failures');
      assert.deepEqual(last?.task.lastRun, { at: NOW.toISOString(), result: 'failed', sessionId: 'session-9' });
    }));

  it('中断、错过、跳过不算成败，次数不动；found、done 算成功', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const { id } = await store.create(draft(), NOW);
      await store.recordResult(id, { result: 'failed', at: NOW });
      for (const result of ['interrupted', 'missed', 'skipped'] as const) {
        assert.equal((await store.recordResult(id, { result, at: NOW }))?.task.failStreak, 1, result);
      }
      assert.equal((await store.recordResult(id, { result: 'found', at: NOW }))?.task.failStreak, 0);
      await store.recordResult(id, { result: 'failed', at: NOW });
      assert.equal((await store.recordResult(id, { result: 'done', at: NOW }))?.task.failStreak, 0);
    }));

  it('已经停用的任务再失败不会重复报「刚停用」；任务不存在返回 undefined', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const { id } = await store.create(draft(), NOW);
      await store.setEnabled(id, false, NOW);
      assert.equal((await store.recordResult(id, { result: 'failed', at: NOW }))?.stopped, false);
      assert.equal(await store.recordResult('nope', { result: 'failed', at: NOW }), undefined);
    }));
});

describe('ScheduleStore 并发', () => {
  it('同时发起的改动串行写入，谁也不覆盖谁', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      await Promise.all(Array.from({ length: 8 }, (_, index) => store.create(draft(WORKDAYS, { name: `任务 ${index}` }), NOW)));
      assert.equal(store.list().length, 8);
      assert.equal((await ScheduleStore.open(dataDir, NOW)).list().length, 8);
    }));
});

describe('ScheduleStore 外部改动', () => {
  const fileOf = (dataDir: string): string => path.join(dataDir, 'schedules.json');
  const writeTasks = async (dataDir: string, tasks: unknown[]): Promise<void> => {
    await writeFile(fileOf(dataDir), `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`, 'utf8');
  };

  it('外部改过文件就换掉内存里的，下次时间按现在重算，不照文件里的旧时间补跑', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      await store.create(draft(), NOW);

      const later = new Date(2026, 11, 10, 20, 0, 0);
      await writeTasks(dataDir, [
        {
          id: 'sched-external',
          name: '外部写进来的任务',
          prompt: '看看新闻',
          workspaceId: null,
          when: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '10:00' },
          permission: 'readonly',
          quiet: false,
          enabled: true,
          failStreak: 0,
          // 故意留一个过去的时间：重载该按现在重算。
          nextRunAt: new Date(2026, 11, 10, 9, 0).toISOString(),
          createdAt: NOW.toISOString(),
        },
      ]);

      assert.equal(await store.reloadExternal(later), true);
      const tasks = store.list();
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0]?.id, 'sched-external');
      assert.equal(tasks[0]?.name, '外部写进来的任务');
      assert.equal(tasks[0]?.nextRunAt, new Date(2026, 11, 11, 10, 0).toISOString());
    }));

  it('自己刚写过的文件不算外部改动', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      await store.create(draft(), NOW);
      assert.equal(await store.reloadExternal(NOW), false);
    }));

  it('外部把 tasks 清成空数组，内存跟着清空', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      await store.create(draft(), NOW);
      await writeTasks(dataDir, []);
      assert.equal(await store.reloadExternal(NOW), true);
      assert.deepEqual(store.list(), []);
    }));

  it('写坏的内容一律不动内存：坏 JSON、结构不对、条目全不合格、文件被删', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      const created = await store.create(draft(), NOW);

      await writeFile(fileOf(dataDir), '{ not json', 'utf8');
      assert.equal(await store.reloadExternal(NOW), false);
      assert.equal(store.list().length, 1);

      await writeFile(fileOf(dataDir), JSON.stringify({ task: [] }), 'utf8');
      assert.equal(await store.reloadExternal(NOW), false);
      assert.equal(store.list().length, 1);

      await writeTasks(dataDir, [{ name: '只有个名字' }]);
      assert.equal(await store.reloadExternal(NOW), false);
      assert.equal(store.get(created.id)?.name, '每日 CI 巡检');

      await rm(fileOf(dataDir));
      assert.equal(await store.reloadExternal(NOW), false);
      assert.equal(store.list().length, 1);
    }));

  it('同步过外部内容之后，自己的修改照常落盘，外部写的任务还在', () =>
    withDir(async (dataDir) => {
      const store = await ScheduleStore.open(dataDir, NOW);
      await store.create(draft(), NOW);
      await writeTasks(dataDir, [
        {
          id: 'sched-a',
          name: '任务 A',
          prompt: 'a',
          workspaceId: null,
          when: { kind: 'manual' },
          permission: 'readonly',
          enabled: true,
          failStreak: 0,
          createdAt: NOW.toISOString(),
        },
      ]);
      assert.equal(await store.reloadExternal(NOW), true);
      await store.create(draft(WORKDAYS, { name: '任务 B' }), NOW);
      const reopened = await ScheduleStore.open(dataDir, NOW);
      assert.deepEqual(
        reopened
          .list()
          .map((task) => task.name)
          .sort(),
        ['任务 A', '任务 B'],
      );
    }));
});
