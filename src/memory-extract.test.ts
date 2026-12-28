import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { explicitInput, noteInput, parseTurnNote, updateMemory, type MemoryAsk, type MemoryTurn } from './memory-extract.ts';
import { MemoryStore, diaryDay, projectKey } from './memory.ts';
import { NoteStore } from './memory-notes.ts';

const REPO = '/Users/someone/Code/my-agent';
const NOW = new Date(2026, 11, 14, 10, 30, 0);

async function withStores(check: (memory: MemoryStore, notes: NoteStore) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'xiaohei-extract-'));
  try {
    await check(new MemoryStore(root), new NoteStore(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function turn(extra: Partial<MemoryTurn> = {}): MemoryTurn {
  return {
    sessionId: 'session-a',
    projectRoot: REPO,
    startedAt: new Date(NOW.getTime() - 60_000).toISOString(),
    previousReply: '上一条回复',
    userMessages: ['以后提交就是 commit 加 push，记住'],
    reply: '好的',
    ...extra,
  };
}

/** 假的模型：按 label 给回不同的答案，记下每次收到的输入。 */
function fakeAsk(answers: Partial<Record<'note' | 'explicit', string | undefined>>): MemoryAsk & { calls: { label: string; input: string }[] } {
  const calls: { label: string; input: string }[] = [];
  const ask = (async (label, _prompt, input) => {
    calls.push({ label, input });
    return answers[label];
  }) as MemoryAsk & { calls: typeof calls };
  ask.calls = calls;
  return ask;
}

describe('parseTurnNote', () => {
  it('取出日记、心情和候选，形状不对的候选丢掉', () => {
    const note = parseTurnNote(
      JSON.stringify({
        diary: ' 改了侧栏 ',
        mood: { tone: 'correction', why: '嫌圆点多余' },
        candidates: [
          { kind: 'correction', scope: 'project', quote: '不要圆点', note: '分组表头不放圆点' },
          { kind: 'gossip', scope: 'global', quote: 'x', note: 'y' },
          { kind: 'preference', scope: 'everywhere', quote: '用 pnpm', note: '装依赖用 pnpm' },
        ],
      }),
    );
    assert.deepEqual(note, {
      diary: '改了侧栏',
      mood: { tone: 'correction', why: '嫌圆点多余' },
      candidates: [
        { kind: 'correction', scope: 'project', quote: '不要圆点', note: '分组表头不放圆点' },
        { kind: 'preference', scope: 'unsure', quote: '用 pnpm', note: '装依赖用 pnpm' },
      ],
    });
  });

  it('不认识的心情按平常算，平常时不留依据；整体不像笔记时是没记上', () => {
    assert.deepEqual(parseTurnNote('{"diary":"","mood":{"tone":"angry","why":"x"}}')?.mood, { tone: 'neutral', why: '' });
    assert.equal(parseTurnNote('{"actions":[]}'), undefined);
    assert.equal(parseTurnNote('不记'), undefined);
  });
});

describe('noteInput / explicitInput', () => {
  it('记笔记不看现有记忆；当场写入才带上记忆和用户明说的那几句', () => {
    const base = { hasProject: true, previousReply: 'p'.repeat(5000), userMessages: ['1', '2', '3', '4', 'u'.repeat(5000)], reply: 'r' };
    const note = JSON.parse(noteInput(base)) as Record<string, unknown>;
    assert.equal('memories' in note, false);
    assert.equal((note.user_messages as string[]).length, 4);
    assert.ok((note.previous_reply as string).length < 2000);

    const explicit = JSON.parse(
      explicitInput({ ...base, hasProject: false, global: [], project: [], requests: [{ kind: 'explicit', scope: 'global', quote: '记住', note: 'n' }] }),
    ) as { memories: Record<string, unknown>; requests: unknown[] };
    assert.deepEqual(Object.keys(explicit.memories), ['global']);
    assert.deepEqual(explicit.requests, [{ quote: '记住', note: 'n' }]);
  });
});

describe('updateMemory', () => {
  it('平常一问：记日记和笔记，不问第二次，不改长期记忆', () =>
    withStores(async (memory, notes) => {
      const ask = fakeAsk({
        note: JSON.stringify({ diary: '改了侧栏分组', mood: { tone: 'praise', why: '说 good job' }, candidates: [{ kind: 'choice', scope: 'project', quote: '行，就第二种', note: '侧栏用右键菜单' }] }),
      });
      const write = await updateMemory(memory, notes, turn({ userMessages: ['行，就第二种'] }), ask, () => NOW);
      assert.equal(write, undefined);
      assert.deepEqual(ask.calls.map((call) => call.label), ['note']);
      assert.deepEqual(await memory.list('global', null), []);
      assert.equal((await memory.diaryToday(REPO, NOW)).length, 1);
      const [note] = await notes.between(new Date(NOW.getTime() - 3_600_000), NOW);
      assert.equal(note.project, projectKey(REPO));
      assert.equal(note.mood.tone, 'praise');
      assert.equal(note.candidates[0].kind, 'choice');
      assert.equal(note.explicit, undefined);
    }));

  it('用户明说记住：当场写进长期记忆，笔记里记下已经写了', () =>
    withStores(async (memory, notes) => {
      const ask = fakeAsk({
        note: JSON.stringify({ diary: '', mood: { tone: 'neutral' }, candidates: [{ kind: 'explicit', scope: 'global', quote: '提交就是 commit 加 push，记住', note: '提交=commit+push' }] }),
        explicit: JSON.stringify({
          actions: [{ op: 'save', bucket: 'global', name: 'commit-means-push', type: 'feedback', description: '用户说提交时：commit 后再 push', content: '用户说的提交包括 push。' }],
        }),
      });
      const write = await updateMemory(memory, notes, turn(), ask, () => NOW);
      assert.equal(write?.changes[0].name, 'commit-means-push');
      assert.deepEqual(ask.calls.map((call) => call.label), ['note', 'explicit']);
      assert.match(ask.calls[1].input, /提交就是 commit 加 push/);
      assert.equal((await memory.list('global', null))[0].name, 'commit-means-push');
      const [note] = await notes.between(new Date(NOW.getTime() - 3_600_000), NOW);
      assert.equal(note.explicit, 'saved');
    }));

  it('忘掉刚才那条：用上一条回复找到目标，实际删除并可撤回', () =>
    withStores(async (memory, notes) => {
      await memory.apply('setup', null, [{ op: 'save', bucket: 'global', name: 'call-me', type: 'feedback', description: '称呼偏好', content: '称呼主人' }], NOW);
      const ask = fakeAsk({
        note: JSON.stringify({ diary: '', candidates: [{ kind: 'explicit', scope: 'global', quote: '忘掉刚才那条', note: '移除刚才说的那条' }] }),
        explicit: JSON.stringify({ actions: [{ op: 'delete', bucket: 'global', name: 'call-me' }] }),
      });
      const write = await updateMemory(memory, notes, turn({ projectRoot: null, userMessages: ['忘掉刚才那条'], previousReply: '全局记忆 call-me 记录的称呼偏好。' }), ask, () => NOW);
      assert.deepEqual(JSON.parse(ask.calls[1].input).memories.global.map(({ name }: { name: string }) => name), ['call-me']);
      assert.equal(write?.changes[0].op, 'delete');
      assert.deepEqual(await memory.list('global', null), []);
      assert.equal(await memory.undo('session-a', write!.id), 'undone');
    }));

  for (const concurrent of [false, true]) it(`记忆未进候选时按精确名字复核（并发更新：${concurrent}）`, () =>
    withStores(async (memory, notes) => {
      const entry = { op: 'save', bucket: 'global', name: 'travel-filter', type: 'feedback', description: '归档范围', content: '只记已完成的事项' } as const;
      await memory.apply('setup', null, [entry], NOW);
      let checks = 0;
      const ask: MemoryAsk = async (label, _prompt, input) => {
        if (label === 'note') return JSON.stringify({ diary: '', candidates: [{ kind: 'explicit', scope: 'global', quote: '忘掉那个约定', note: '移除已有约定' }] });
        const entries = JSON.parse(input).memories.global;
        if (++checks === 1) {
          assert.deepEqual(entries, []);
          if (concurrent) await memory.apply('other', null, [{ ...entry, mode: 'always', rule: '此约定已被设为常驻。' }], NOW);
        } else assert.deepEqual(entries.map((old: { name: string; mode: string }) => [old.name, old.mode]), [['travel-filter', 'on-demand']]);
        return JSON.stringify({ actions: [{ op: 'delete', bucket: 'global', name: entry.name }] });
      };
      const write = await updateMemory(memory, notes, turn({ projectRoot: null, userMessages: ['忘掉那个约定'] }), ask, () => NOW);
      assert.equal(checks, 2);
      if (concurrent) {
        assert.match(write?.failure ?? '', /这次没改记忆/);
        assert.deepEqual(write?.changes, []);
        assert.equal((await memory.timeline('session-a'))[0].failure, write?.failure);
        assert.equal((await memory.list('global', null))[0].rule, '此约定已被设为常驻。');
      } else {
        assert.equal(write?.changes[0].op, 'delete');
        assert.deepEqual(await memory.list('global', null), []);
      }
    }));

  it('当场合并保留常驻规则，单独请求忘掉则真的删除', () =>
    withStores(async (memory, notes) => {
      const rule = '未经同意，不安装新版本。';
      await memory.apply('setup', null, [
        { op: 'save', bucket: 'global', name: 'app-update', type: 'feedback', description: 'App 更新', content: 'App 更新方式' },
        { op: 'save', bucket: 'global', name: 'app-consent', type: 'feedback', description: '安装授权', content: '安装授权说明', mode: 'always', rule },
      ], NOW);
      const ask = fakeAsk({
        note: JSON.stringify({ diary: '', candidates: [{ kind: 'explicit', scope: 'global', quote: '合并 App 更新和安装授权的记忆', note: '合并 app-update 和 app-consent' }] }),
        explicit: JSON.stringify({ actions: [{ op: 'save', bucket: 'global', name: 'app-update', type: 'feedback', description: '更新约定', content: '新版正文', mode: 'on-demand' },
          { op: 'delete', bucket: 'global', name: 'app-consent' }] }),
      });
      const write = await updateMemory(memory, notes, turn({ projectRoot: null }), ask, () => NOW);
      assert.equal(write?.changes.length, 2);
      assert.equal((await memory.list('global', null))[0].rule, rule);
      const forget = fakeAsk({ note: JSON.stringify({ diary: '', candidates: [{ kind: 'explicit', scope: 'global', quote: '忘掉 app-update', note: '删除 app-update' }] }),
        explicit: JSON.stringify({ actions: [{ op: 'delete', bucket: 'global', name: 'app-update' }] }) });
      await updateMemory(memory, notes, turn({ projectRoot: null, userMessages: ['忘掉 app-update'] }), forget, () => NOW);
      assert.deepEqual(await memory.list('global', null), []);
    }));

  it('当场写入没成也留笔记，夜里还能看到；记笔记失败就什么都不留', () =>
    withStores(async (memory, notes) => {
      const failedWrite = fakeAsk({
        note: JSON.stringify({ diary: 'x', candidates: [{ kind: 'explicit', scope: 'global', quote: '记住', note: 'n' }] }),
        explicit: undefined,
      });
      assert.equal(await updateMemory(memory, notes, turn(), failedWrite, () => NOW), undefined);
      assert.equal((await notes.between(new Date(NOW.getTime() - 3_600_000), NOW))[0].explicit, 'failed');

      const noNote = fakeAsk({ note: undefined });
      await updateMemory(memory, notes, turn({ sessionId: 'session-b' }), noNote, () => NOW);
      const all = await notes.between(new Date(NOW.getTime() - 3_600_000), NOW);
      assert.deepEqual(all.map((note) => note.sessionId), ['session-a']);
    }));

  it('像密钥的候选不进笔记', () =>
    withStores(async (memory, notes) => {
      const ask = fakeAsk({
        note: JSON.stringify({ diary: '', candidates: [{ kind: 'reference', scope: 'global', quote: 'key 是 sk-ant-abc123def456ghi789jkl', note: '网关 key' }] }),
      });
      await updateMemory(memory, notes, turn(), ask, () => NOW);
      const [note] = await notes.between(new Date(NOW.getTime() - 3_600_000), NOW);
      assert.deepEqual(note.candidates, []);
      assert.equal(diaryDay(new Date(note.at)), diaryDay(NOW));
    }));
});
