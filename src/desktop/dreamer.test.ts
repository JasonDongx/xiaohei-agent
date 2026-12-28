import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DreamStore, decideDreamItem } from '../memory-dream.ts';
import { MemoryStore, projectKey } from '../memory.ts';
import { NoteStore } from '../memory-notes.ts';
import { SelfStore } from '../memory-self.ts';
import type { CatalogStore } from './catalog.ts';
import { chatSessionFile } from './chat-sessions.ts';
import { Dreamer, dayStart, gatherDreamMaterial, turnsOf } from './dreamer.ts';
import type { SessionView, WorkspaceView } from './protocol.ts';

const REPO = '/Users/someone/Code/my-agent';

/** 会话文件里的一行。 */
function line(role: 'user' | 'assistant' | 'toolResult', at: string, text: string, stopReason?: string): string {
  const content = role === 'user' ? text : [{ type: 'text', text }];
  return JSON.stringify({ type: 'message', timestamp: at, message: { role, content, ...(stopReason ? { stopReason } : {}) } });
}

const t = (hour: number, minute = 0, day = 14) => new Date(2026, 11, day, hour, minute, 0).toISOString();

describe('turnsOf', () => {
  it('答完之后的那句话开新的一问，跑到一半的插话算在同一问；被停掉的标出来', () => {
    const text = [
      line('user', t(10), '帮我改侧栏'),
      line('assistant', t(10, 1), '先看代码', 'toolUse'),
      line('toolResult', t(10, 1), 'x'),
      line('user', t(10, 2), '顺便把圆点去掉'),
      line('assistant', t(10, 3), '改好了', 'stop'),
      line('user', t(11), '不对，不要圆点'),
      line('assistant', t(11, 1), '我再看看', 'toolUse'),
      line('user', t(11, 5), '/cr 看下'),
      line('assistant', t(11, 6), '审查完了', 'stop'),
    ].join('\n');
    const turns = turnsOf(text);
    assert.deepEqual(turns.map((turn) => turn.user), [['帮我改侧栏', '顺便把圆点去掉'], ['不对，不要圆点', '/cr 看下']]);
    assert.equal(turns[1].previousReply, '改好了');
    assert.equal(turns[1].reply, '审查完了');

    const stopped = turnsOf([line('user', t(12), '做这个'), line('assistant', t(12, 1), '开始', 'toolUse'), line('user', t(12, 2), '停，别做了')].join('\n'));
    assert.equal(stopped.length, 1);
    assert.equal(stopped[0].stop, 'aborted');
  });

  it('定时会话的第一句是任务提示词，不算用户说的', () => {
    const text = [line('user', t(9), '每天看一眼 CI'), line('assistant', t(9, 1), 'CI 是绿的', 'stop'), line('user', t(9, 30), '那个红的是哪个')].join('\n');
    assert.deepEqual(turnsOf(text, { skipFirst: true }).map((turn) => turn.user[0]), ['那个红的是哪个']);
  });
});

describe('dayStart', () => {
  it('一天从凌晨 4 点开始', () => {
    assert.equal(dayStart(new Date(2026, 11, 15, 9, 0)).getTime(), new Date(2026, 11, 15, 4, 0).getTime());
    assert.equal(dayStart(new Date(2026, 11, 15, 3, 0)).getTime(), new Date(2026, 11, 14, 4, 0).getTime());
  });
});

type Fixture = {
  dataDir: string;
  catalog: CatalogStore;
  memory: MemoryStore;
  notes: NoteStore;
  self: SelfStore;
  dreams: DreamStore;
};

async function withFixture(sessions: SessionView[], check: (fixture: Fixture) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-dreamer-'));
  const workspaces: WorkspaceView[] = [{ id: 'w1', name: 'my-agent', path: REPO } as WorkspaceView];
  const catalog = { listSessions: async () => sessions, listWorkspaces: async () => workspaces } as unknown as CatalogStore;
  const root = path.join(dataDir, 'memory');
  try {
    await mkdir(path.join(dataDir, 'pi-sessions'), { recursive: true });
    await check({ dataDir, catalog, memory: new MemoryStore(root), notes: new NoteStore(root), self: new SelfStore(root), dreams: new DreamStore(root) });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

function session(id: string, extra: Partial<SessionView> = {}): SessionView {
  return { id, workspaceId: 'w1', title: `会话 ${id}`, createdAt: t(9), updatedAt: t(18), ...extra } as SessionView;
}

describe('gatherDreamMaterial', () => {
  it('只收这段时间的问答，配上对得上的笔记；没对上的算没记上', () =>
    withFixture([session('s1'), session('s2', { updatedAt: t(8, 0, 10) })], async ({ dataDir, catalog, notes }) => {
      await writeFile(
        chatSessionFile(dataDir, 's1'),
        [
          line('user', t(3, 0, 14), '凌晨的话'),
          line('assistant', t(3, 1, 14), '凌晨的回复', 'stop'),
          line('user', t(10), '以后提交就是 commit 加 push'),
          line('assistant', t(10, 1), '好', 'stop'),
          line('user', t(11), '再改一下'),
          line('assistant', t(11, 1), '改了', 'stop'),
        ].join('\n'),
      );
      await notes.append({
        at: new Date(Date.parse(t(10)) - 1000).toISOString(),
        end: t(10, 2),
        sessionId: 's1',
        project: projectKey(REPO),
        diary: '定了提交的口径',
        mood: { tone: 'neutral', why: '' },
        candidates: [],
      }, new Date(t(10, 2)));
      const sessions = await gatherDreamMaterial({ dataDir, catalog, notes, from: new Date(t(4)), to: new Date(t(4, 0, 15)) });
      assert.equal(sessions.length, 1);
      assert.deepEqual(sessions[0].project, { key: projectKey(REPO), name: 'my-agent' });
      assert.deepEqual(sessions[0].turns.map((turn) => [turn.user[0], turn.note?.diary ?? null]), [
        ['以后提交就是 commit 加 push', '定了提交的口径'],
        ['再改一下', null],
      ]);
    }));
});

describe('Dreamer', () => {
  const night = new Date(2026, 11, 15, 4, 10);

  async function writeDay(fixture: Fixture) {
    await writeFile(chatSessionFile(fixture.dataDir, 's1'), [line('user', t(10), '你今天怎么老出错'), line('assistant', t(10, 1), '我改', 'stop')].join('\n'));
  }

  it('过了 4 点、前一天没整理：跑一次，出更新记录并直接生效；同一天不再跑', () =>
    withFixture([session('s1')], async (fixture) => {
      await writeDay(fixture);
      const inputs: string[] = [];
      const dreamer = new Dreamer({
        ...fixture,
        activeRunStarts: () => [],
        now: () => night,
        ask: async (input) => {
          inputs.push(input);
          return JSON.stringify({ summary: '被训了', memory: [], persona: { text: '我是小黑。', reason: '第一版' }, mood: { text: '有点蔫', reason: '被说老出错' } });
        },
      });
      const outcome = await dreamer.check();
      assert.equal(outcome?.kind, 'report');
      assert.match(inputs[0], /你今天怎么老出错/);
      const [report] = await fixture.dreams.reports(night);
      assert.deepEqual(report.items.map((item) => item.kind), ['persona', 'mood']);
      assert.equal(report.stats.unnoted, 1);
      // 整理完直接生效，不用主人早上再确认；记录里标成自动更新。
      assert.ok(report.items.every((item) => item.state === 'accepted' && item.auto));
      assert.equal((await fixture.self.persona())?.text, '我是小黑。');
      assert.equal((await fixture.self.mood())?.text, '有点蔫');
      assert.equal((await fixture.dreams.pending(night)).length, 0);
      assert.equal((await fixture.dreams.state()).processedUntil, dayStart(night).toISOString());
      assert.equal(await dreamer.check(), undefined);
      assert.equal(inputs.length, 1);
    }));

  it('自动更新时某条没写成（性格被临时改过）：留在待定并写上原因，其他照常生效', () =>
    withFixture([session('s1')], async (fixture) => {
      await writeDay(fixture);
      const dreamer = new Dreamer({
        ...fixture,
        activeRunStarts: () => [],
        now: () => night,
        ask: async () => {
          // 整理模型回来前，主人刚手动改过性格：提议照着旧性格写的，不能直接盖。
          await fixture.self.setPersona('主人刚改的性格', 'user', { basis: null });
          return JSON.stringify({
            summary: '',
            memory: [{ op: 'save', bucket: 'global', project: null, name: 'note-said', type: 'feedback', description: '被说时：先听再说', content: '被说老出错时先看代码', reason: '被训了', evidence: ['你今天怎么老出错'] }],
            persona: { text: '我是小黑。', reason: '第一版' },
            mood: { text: '有点蔫', reason: '被说老出错' },
          });
        },
      });
      const outcome = await dreamer.check();
      assert.equal(outcome?.kind, 'report');
      const [report] = await fixture.dreams.reports(night);
      const memory = report.items.find((item) => item.kind === 'memory');
      const persona = report.items.find((item) => item.kind === 'persona');
      assert.ok(memory?.state === 'accepted' && memory.auto);
      assert.ok(persona?.state === 'pending');
      assert.match(persona?.autoError ?? '', /以现在为准/);
      assert.equal((await fixture.memory.listAt('global', null))[0]?.name, 'note-said');
      assert.equal((await fixture.self.persona())?.text, '主人刚改的性格');
      assert.equal((await fixture.dreams.pending(night)).length, 1);
    }));

  for (const change of ['unchanged', 'delete', 'promote'] as const) it(`复核覆盖依据（${change}）：只查同仓，必须仍是模型看到的版本`, () =>
    withFixture([], async (fixture) => {
      const key = projectKey(REPO);
      const old = await fixture.dreams.create({
        createdAt: night.toISOString(), from: t(7), to: t(8), trigger: 'night', summary: '', stats: { turns: 0, sessions: 0, unnoted: 0 },
        items: [{ kind: 'memory', op: 'save', name: 'renderer-change-needs-repackage', bucket: 'project', projectName: 'my-agent', projectKey: key,
          type: 'project', description: '渲染层改了要重新打包', content: '窗口重新打开不会生效。', before: null, reason: '纠正', evidence: ['重启没用'] }],
      }, night);
      await fixture.dreams.update(old.id, async (report) => { report.items[0].autoError = '这个目录的摘要已经到上限了（4963/5000 字）'; });
      const action = { op: 'save', bucket: 'project', name: 'app-update', type: 'project', description: '应用更新：重新打包并安装', content: '重启只加载旧包；重新打包并安装后改动才生效。' } as const;
      await fixture.memory.apply('s', REPO, [action], night);
      await fixture.memory.apply('other', '/fake/other', [{ ...action, content: '不应传给模型的其他仓库正文' }], night);
      const dreamer = new Dreamer({ ...fixture, activeRunStarts: () => [], now: () => night, ask: async (input) => {
        assert.match(input, /重启只加载旧包/);
        assert.doesNotMatch(input, /不应传给模型/);
        if (change === 'delete') await fixture.memory.apply('concurrent', REPO, [{ op: 'delete', bucket: 'project', name: 'app-update' }], night);
        if (change === 'promote') await fixture.memory.apply('concurrent', REPO, [{ ...action, mode: 'always', rule: '打包前先确认。' }], night);
        return JSON.stringify({ memory: [{ op: 'covered', bucket: 'project', project: 'my-agent', name: 'app-update', retry_ref: `${old.id}/i1` }] });
      } });
      assert.equal((await dreamer.check())?.kind, 'report');
      const reports = await fixture.dreams.reports(night);
      assert.equal(reports.find((report) => report.id === old.id)?.items[0]?.state, change === 'unchanged' ? 'covered' : 'pending');
      assert.match(reports.find((report) => report.id !== old.id)?.notes?.[0] ?? '', change === 'unchanged' ? /已有记忆覆盖/ : /未关闭原提议/);
      assert.deepEqual((await fixture.memory.listAt('project', key)).map(({ name }) => name), change === 'delete' ? [] : ['app-update']);
      assert.equal((await fixture.dreams.pending(night)).length, change === 'unchanged' ? 0 : 1);
    }));

  it('缺版本的旧删除会重新比对，只有新版提议能手动采用', () =>
    withFixture([], async (fixture) => {
      const action = { op: 'save', bucket: 'global', name: 'old-rule', type: 'feedback', description: '旧约定', content: '旧正文' } as const;
      await fixture.memory.apply('s', null, [action], night);
      const old = await fixture.dreams.create({
        createdAt: night.toISOString(), from: t(7), to: t(8), trigger: 'night', summary: '', stats: { turns: 0, sessions: 0, unnoted: 0 },
        items: [{ kind: 'memory', op: 'delete', bucket: 'global', projectKey: null, projectName: null, name: action.name,
          before: { description: action.description, content: action.content }, reason: '', evidence: ['删掉旧约定'] }],
      }, night);
      const dreamer = new Dreamer({ ...fixture, activeRunStarts: () => [], now: () => night, ask: async (input) => {
        assert.match(input, /"retries":\[.*"op":"delete"/);
        assert.match(input, /"global":\{"entries":\[\{"name":"old-rule"/);
        return JSON.stringify({ memory: [{ op: 'delete', bucket: 'global', name: action.name, retry_ref: `${old.id}/i1` }] });
      } });
      const outcome = await dreamer.check();
      assert.equal(outcome?.kind, 'report');
      if (outcome?.kind !== 'report') return;
      const retry = outcome.report.items[0];
      assert.equal(retry.state, 'pending');
      assert.ok(retry.kind === 'memory' && retry.before?.revision);
      assert.equal((await fixture.memory.list('global', null)).length, 1);
      await decideDreamItem(fixture, outcome.report.id, retry.id, 'accept', night);
      assert.equal((await fixture.memory.list('global', null)).length, 0);
      assert.equal((await fixture.dreams.pending(night)).length, 0);
    }));

  it('没有对话就不问模型，只挪进度；失败了记下原因，半小时内不再自动试', () =>
    withFixture([session('s1')], async (fixture) => {
      let asked = 0;
      let now = night;
      const dreamer = new Dreamer({ ...fixture, activeRunStarts: () => [], now: () => now, ask: async () => (asked++, undefined) });
      assert.deepEqual(await dreamer.check(), { kind: 'nothing', reason: '这段时间没有对话' });
      assert.equal(asked, 0);

      await writeDay(fixture);
      await fixture.dreams.setState({});
      const failed = await dreamer.check();
      assert.equal(failed?.kind, 'failed');
      assert.equal((await fixture.dreams.state()).lastError, '整理模型没有回来');
      now = new Date(night.getTime() + 10 * 60_000);
      assert.equal(await dreamer.check(), undefined);
      now = new Date(night.getTime() + 31 * 60_000);
      assert.equal((await dreamer.check())?.kind, 'failed');
      assert.equal(asked, 2);
    }));

  it('手动整理看到此刻，但不看还在跑的那一问；已经在跑就不再开', () =>
    withFixture([session('s1', { updatedAt: t(11, 0, 15) })], async (fixture) => {
      await writeFile(
        chatSessionFile(fixture.dataDir, 's1'),
        [line('user', t(10, 0, 15), '上午的话'), line('assistant', t(10, 1, 15), '好', 'stop'), line('user', t(11, 0, 15), '还在跑的这一问')].join('\n'),
      );
      await fixture.dreams.setState({ processedUntil: dayStart(night).toISOString() });
      const inputs: string[] = [];
      const dreamer = new Dreamer({
        ...fixture,
        activeRunStarts: () => [new Date(Date.parse(t(11, 0, 15)) - 1000).toISOString()],
                now: () => new Date(2026, 11, 15, 11, 30),
        ask: async (input) => (inputs.push(input), '{"summary":"","memory":[],"persona":null,"mood":null}'),
      });
      assert.equal(dreamer.runNow(), true);
      assert.equal(dreamer.runNow(), false);
      await dreamer.settled();
      assert.match(inputs[0], /上午的话/);
      assert.doesNotMatch(inputs[0], /还在跑的这一问/);
    }));
});
