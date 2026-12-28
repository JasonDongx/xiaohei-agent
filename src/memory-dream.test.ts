import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { DreamMemoryItemView } from './desktop/protocol.ts';
import { DREAM_LIMITS, DreamStore, autoAcceptReport, decideDreamItem, dreamInput, mergePersonaItem, parseDream, undoDreamItem, type DreamContext, type DreamInputArgs, type DreamSession } from './memory-dream.ts';
import { MEMORY_LIMITS, MemoryStore, formatMemoryFile, projectKey, alwaysCharsOf, memoryRevision, type MemoryAction, type MemoryEntry } from './memory.ts';
import { SelfStore } from './memory-self.ts';

const REPO = '/Users/someone/Code/my-agent';
const KEY = projectKey(REPO);
const NOW = new Date(2026, 11, 15, 9, 0, 0);

async function withDeps(check: (deps: { memory: MemoryStore; self: SelfStore; dreams: DreamStore }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'xiaohei-dream-'));
  try {
    await check({ memory: new MemoryStore(root), self: new SelfStore(root), dreams: new DreamStore(root) });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function save(name: string, content = `${name} 的内容`, extra: Partial<Extract<MemoryAction, { op: 'save' }>> = {}): MemoryAction {
  return { op: 'save', bucket: 'global', name, type: 'feedback', description: `关于 ${name}`, content, ...extra };
}

/** 直接写文件把摘要填到上限，比走 apply 快几十倍。prefix 让第二次填充换个名字。 */
async function fillSummary(root: string, prefix = 'fill'): Promise<void> {
  const dir = path.join(root, 'global');
  await mkdir(dir, { recursive: true });
  const limit = MEMORY_LIMITS.alwaysChars;
  let used = 0;
  for (let index = 0; used <= limit; index++) {
    const description = `${prefix} ${index} 条的说明`.padEnd(MEMORY_LIMITS.descriptionChars, '。');
    const entry = { type: 'feedback' as const, description, content: '正文', updated: '2026-12-15', mode: 'always' as const, rule: `规则 ${index}：`.padEnd(255, '约') };
    const name = `${prefix}-${index}`;
    await writeFile(path.join(dir, `${name}.md`), formatMemoryFile(entry));
    used += alwaysCharsOf([{ name, bucket: 'global', ...entry }]);
  }
}

async function countFiles(root: string): Promise<number> {
  return (await readdir(path.join(root, 'global'))).filter((file) => file.endsWith('.md')).length;
}

const versionOf = ({ description, content, ...entry }: MemoryEntry) => ({ description, content, revision: memoryRevision({ ...entry, description, content }) });

async function contextOf(memory: MemoryStore, self: SelfStore): Promise<DreamContext> {
  return {
    global: await memory.listAt('global', null),
    projects: [{ key: KEY, name: 'my-agent', entries: await memory.listAt('project', KEY) }],
    persona: (await self.effectivePersona()).text,
    personaBasis: (await self.persona())?.text ?? null,
    wantMood: true,
    moodDay: '2026-12-15',
  };
}

/** 存一份只有这些提议的早报，返回它。 */
async function reportWith(deps: { dreams: DreamStore }, items: Parameters<DreamStore['create']>[0]['items']) {
  return deps.dreams.create(
    { createdAt: NOW.toISOString(), from: NOW.toISOString(), to: NOW.toISOString(), trigger: 'night', summary: '', stats: { sessions: 1, turns: 1, unnoted: 0 }, items },
    NOW,
  );
}

describe('parseDream', () => {
  it('取出记忆、性格、心情的提议，带上改之前的样子', () =>
    withDeps(async ({ memory, self }) => {
      await memory.apply('s', null, [save('pin-mcp'), save('pin-mcp-node')], NOW);
      await memory.apply('s', REPO, [save('old', '旧的', { bucket: 'project' })], NOW);
      const parsed = parseDream(
        JSON.stringify({
          summary: '主要在做记忆',
          memory: [
            { op: 'merge', bucket: 'global', project: null, name: 'pin-mcp', type: 'feedback', description: '配 MCP 时：版本写死', content: '合并后', remove: ['pin-mcp-node'], reason: '讲的是同一件事', evidence: [] },
            { op: 'delete', bucket: 'project', project: 'my-agent', name: 'old', reason: '被推翻了', evidence: ['那个不要了'] },
            { op: 'save', bucket: 'global', project: null, name: 'commit-means-push', type: 'feedback', description: '提交时：commit 后再 push', content: '用户说的提交包括 push', reason: '说了两次', evidence: ['提交就是 commit+push'] },
          ],
          persona: { text: '我是小黑。', reason: '第一版', evidence: [] },
          mood: { text: '今天心情不错', reason: '被夸了', evidence: ['good job'] },
        }),
        await contextOf(memory, self),
      )!;
      assert.equal(parsed.summary, '主要在做记忆');
      assert.deepEqual(parsed.dropped, []);
      const [merge, remove, create, persona, mood] = parsed.items;
      assert.equal(merge.kind === 'memory' && merge.remove?.[0].content, 'pin-mcp-node 的内容');
      assert.equal(merge.kind === 'memory' && merge.before?.content, 'pin-mcp 的内容');
      assert.equal(remove.kind === 'memory' && remove.projectKey, KEY);
      assert.equal(create.kind === 'memory' && create.before, null);
      assert.equal(persona.kind === 'persona' && persona.beforeBuiltin, true);
      assert.match(persona.kind === 'persona' ? persona.before ?? '' : '', /编程搭子/);
      assert.equal(mood.kind === 'mood' && mood.day, '2026-12-15');
    }));

  it('指向不存在的记忆、不认识的仓库、同一条提两次、像密钥的，都丢掉', () =>
    withDeps(async ({ memory, self }) => {
      await memory.apply('s', null, [save('a')], NOW);
      const parsed = parseDream(
        JSON.stringify({
          memory: [
            { op: 'delete', bucket: 'global', name: 'nope', reason: '' },
            { op: 'save', bucket: 'project', project: 'other-repo', name: 'x', type: 'project', description: 'd', content: 'c' },
            { op: 'merge', bucket: 'global', name: 'a', type: 'feedback', description: 'd', content: 'c', remove: ['ghost'] },
            { op: 'save', bucket: 'global', name: 'a', type: 'feedback', description: 'd', content: '新的' },
            { op: 'delete', bucket: 'global', name: 'a' },
            { op: 'save', bucket: 'global', name: 'key', type: 'reference', description: '网关', content: 'sk-ant-abc123def456ghi789jkl' },
          ],
          persona: null,
          mood: null,
        }),
        await contextOf(memory, self),
      )!;
      assert.deepEqual(
        parsed.items.map((item) => item.kind === 'memory' && `${item.op}:${item.name}`),
        ['save:a'],
      );
      assert.equal(parsed.dropped.length, 5);
    }));

  it('最多收 10 条；不要心情时不收心情；性格没变不算提议；整体格式不对是没整理成', () =>
    withDeps(async ({ memory, self }) => {
      await self.setPersona('我是小黑。', 'user', { basis: null });
      const many = Array.from({ length: 12 }, (_, index) => ({ op: 'save', bucket: 'global', name: `m${index}`, type: 'feedback', description: 'd', content: `c${index}` }));
      const context = { ...(await contextOf(memory, self)), wantMood: false };
      const parsed = parseDream(JSON.stringify({ memory: many, persona: { text: '我是小黑。' }, mood: { text: '开心' } }), context)!;
      assert.equal(parsed.items.length, DREAM_LIMITS.memoryItems);
      assert.ok(parsed.items.every((item) => item.kind === 'memory'));
      assert.equal(parseDream('{"actions":[]}', context), undefined);
    }));
});

describe('dreamInput', () => {
  const base = (sessions: DreamSession[]): DreamInputArgs => ({
    from: NOW,
    to: NOW,
    sessions,
    global: [],
    projects: [],
    persona: '默认性格',
    mood: null,
    wantMood: true,
    moodDay: '2026-12-15',
    pending: [],
  });
  const note = { at: NOW.toISOString(), end: NOW.toISOString(), sessionId: 's', project: null, diary: '日记', mood: { tone: 'neutral' as const, why: '' }, candidates: [] };

  it('有候选、没记上笔记、被停掉的那几问才带回复；平常问答不带', () => {
    const turn = (extra: object) => ({ at: NOW.toISOString(), user: ['话'], reply: '回复', previousReply: '上一条', stop: 'stop' as const, ...extra });
    const { text } = dreamInput(
      base([
        {
          id: 's',
          title: '会话',
          project: null,
          turns: [
            turn({ note }),
            turn({ note: { ...note, candidates: [{ kind: 'choice', scope: 'global', quote: '行', note: '选第二种' }] } }),
            turn({}),
            turn({ note, stop: 'aborted' }),
          ],
        },
      ]),
    );
    const turns = (JSON.parse(text) as { sessions: { turns: Record<string, unknown>[] }[] }).sessions[0].turns;
    assert.deepEqual(turns.map((item) => 'reply' in item), [false, true, true, true]);
    assert.equal(turns[2].noted, false);
    assert.equal(turns[3].stopped, 'aborted');
  });

  it('放不下时一级一级降，最后整段丢掉最早的会话，并写进说明', () => {
    const big = (id: string, at: string, turns: number): DreamSession => ({
      id,
      title: id,
      project: null,
      turns: Array.from({ length: turns }, () => ({ at, user: ['话'.repeat(3000)], reply: '回'.repeat(3000), previousReply: '上'.repeat(3000), stop: 'stop' as const })),
    });
    const two = dreamInput(base([big('早的', '2026-12-14T01:00:00.000Z', 200), big('晚的', '2026-12-14T09:00:00.000Z', 200)]));
    assert.ok(two.text.length <= DREAM_LIMITS.inputChars);
    assert.deepEqual(two.notes, ['材料太多，「早的」这个会话没放进来', '材料很多，平常问答只看了日记']);
    assert.match(two.text, /晚的/);

    const one = dreamInput(base([big('一个大会话', '2026-12-14T09:00:00.000Z', 600)]));
    assert.ok(one.text.length <= DREAM_LIMITS.inputChars);
    assert.match(one.notes[0], /^材料太多，「一个大会话」前面的 \d+ 问没放进来$/);
  });
});

describe('整理完自动采用', () => {
  it('三类提议都直接写进去，标成自动；不满意的撤回后变「不要了」，不再挂待定', () =>
    withDeps(async (deps) => {
      const report = await reportWith(deps, [
        { kind: 'memory', op: 'save', bucket: 'global', projectKey: null, projectName: null, name: 'auto-one', type: 'feedback', description: '自动更新的一条', content: '自动更新的正文', before: null, reason: '', evidence: [] },
        { kind: 'persona', text: '我是小黑。', before: null, reason: '', evidence: [] },
        { kind: 'mood', day: '2026-12-15', text: '今天想稳一点', reason: '', evidence: [] },
      ]);
      const applied = await autoAcceptReport(deps, report.id, NOW);
      assert.deepEqual(
        applied.items.map((item) => [item.state, Boolean(item.auto)]),
        [
          ['accepted', true],
          ['accepted', true],
          ['accepted', true],
        ],
      );
      assert.equal((await deps.memory.listAt('global', null))[0]?.name, 'auto-one');
      assert.equal((await deps.self.persona())?.text, '我是小黑。');
      assert.equal((await deps.self.currentMood(NOW))?.text, '今天想稳一点');
      assert.equal((await deps.dreams.pending(NOW)).length, 0);

      const undone = await undoDreamItem(deps, report.id, 'i1', NOW);
      assert.equal(undone.items[0].state, 'rejected');
      assert.equal(undone.items[0].auto, true);
      assert.deepEqual(await deps.memory.listAt('global', null), []);
      assert.equal((await deps.dreams.pending(NOW)).length, 0);

      // 撤回过的再看一次回到待定，可以重新决定。
      const reopened = await undoDreamItem(deps, report.id, 'i1', NOW);
      assert.equal(reopened.items[0].state, 'pending');
      assert.equal(reopened.items[0].auto, undefined);
    }));

  it('没写成的留在待定并带上原因，其他条照常生效', () =>
    withDeps(async (deps) => {
      await fillSummary(deps.memory.root);
      const report = await reportWith(deps, [
        { kind: 'memory', op: 'save', bucket: 'global', projectKey: null, projectName: null, name: 'more', type: 'feedback', mode: 'always', rule: '不能擅自交付'.repeat(40), description: '长'.repeat(MEMORY_LIMITS.descriptionChars), content: '正文', before: null, reason: '', evidence: [] },
        { kind: 'mood', day: '2026-12-15', text: '还行', reason: '', evidence: [] },
      ]);
      const applied = await autoAcceptReport(deps, report.id, NOW);
      assert.equal(applied.items[0].state, 'pending');
      assert.match(applied.items[0].autoError ?? '', /常驻规则将超过上下文预算/);
      assert.equal(applied.items[1].state, 'accepted');
      assert.equal(applied.items[1].auto, true);
      assert.deepEqual((await deps.dreams.pending(NOW)).map((item) => item.id), ['i1']);
    }));
});

describe('采用和撤回', () => {
  it('新建：采用后写进去，撤回后删掉并回到待定；不要的不写', () =>
    withDeps(async (deps) => {
      const item: Omit<DreamMemoryItemView, 'id' | 'state'> = {
        kind: 'memory', op: 'save', bucket: 'global', projectKey: null, projectName: null, name: 'commit-means-push',
        type: 'feedback', description: '提交时：commit 后再 push', content: '提交包括 push', before: null, reason: 'r', evidence: [],
      };
      const report = await reportWith(deps, [item, { ...item, name: 'other' }]);
      const accepted = await decideDreamItem(deps, report.id, 'i1', 'accept', NOW);
      assert.equal(accepted.items[0].state, 'accepted');
      assert.equal((await deps.memory.listAt('global', null)).map((entry) => entry.name).join(), 'commit-means-push');
      await assert.rejects(decideDreamItem(deps, report.id, 'i1', 'accept', NOW), /已经采用/);

      await decideDreamItem(deps, report.id, 'i2', 'reject', NOW);
      assert.equal((await deps.memory.listAt('global', null)).length, 1);

      const undone = await undoDreamItem(deps, report.id, 'i1', NOW);
      assert.equal(undone.items[0].state, 'pending');
      assert.deepEqual(await deps.memory.listAt('global', null), []);
      assert.equal((await deps.dreams.pending(NOW)).length, 1);
    }));

  it('提议之后那条记忆被改过：不写，提示冲突', () =>
    withDeps(async (deps) => {
      await deps.memory.apply('s', null, [save('a', '原来的')], NOW);
      const report = await reportWith(deps, [
        { kind: 'memory', op: 'save', bucket: 'global', projectKey: null, projectName: null, name: 'a', type: 'feedback', description: 'd', content: '整理后的', before: { description: '关于 a', content: '原来的' }, reason: '', evidence: [] },
      ]);
      await deps.memory.apply('s', null, [save('a', '当场改过的')], NOW);
      await assert.rejects(decideDreamItem(deps, report.id, 'i1', 'accept', NOW), (error: Error & { status?: number }) => error.status === 409);
      assert.equal((await deps.memory.listAt('global', null))[0].content, '当场改过的');
    }));

  it('合并：一起写进去、一起撤回', () =>
    withDeps(async (deps) => {
      await deps.memory.apply('s', REPO, [save('x', 'x 的内容', { bucket: 'project' }), save('y', 'y 的内容', { bucket: 'project' })], NOW);
      const [x, y] = await deps.memory.listAt('project', KEY);
      const report = await reportWith(deps, [
        {
          kind: 'memory', op: 'merge', bucket: 'project', projectKey: KEY, projectName: 'my-agent', name: 'x', type: 'project', description: '合并后', content: 'x 和 y',
          before: versionOf(x), remove: [{ name: 'y', ...versionOf(y) }], reason: '', evidence: [],
        },
      ]);
      await decideDreamItem(deps, report.id, 'i1', 'accept', NOW);
      assert.deepEqual((await deps.memory.listAt('project', KEY)).map((entry) => `${entry.name}:${entry.content}`), ['x:x 和 y']);
      await undoDreamItem(deps, report.id, 'i1', NOW);
      assert.deepEqual((await deps.memory.listAt('project', KEY)).map((entry) => entry.name), ['x', 'y']);
    }));

  it('常驻规则并到按需条目：仍常驻，原规则完整保留，撤回恢复两条', () =>
    withDeps(async (deps) => {
      const rule = '没有明确许可，不替换正在使用的 App。';
      await deps.memory.apply('s', REPO, [
        save('app-update', '需要重新打包', { bucket: 'project' }),
        save('app-consent', '许可说明', { bucket: 'project', mode: 'always', rule }),
      ], NOW);
      const context = await contextOf(deps.memory, deps.self);
      const raw = JSON.stringify({ memory: [{ op: 'merge', bucket: 'project', project: 'my-agent', name: 'app-update', type: 'project',
        description: '更新 App', content: '更新 App 的打包方式和权限约定', mode: 'on-demand', remove: ['app-consent'] }] });
      const parsed = parseDream(raw, context)!;
      assert.equal(parsed.items[0].kind === 'memory' && parsed.items[0].rule, rule);
      const report = await reportWith(deps, parsed.items);
      assert.equal((await autoAcceptReport(deps, report.id, NOW)).items[0].state, 'accepted');
      const live = await deps.memory.turnContext(REPO, '你好');
      assert.match(live, /app-update\.md：没有明确许可，不替换正在使用的 App。/);
      await undoDreamItem(deps, report.id, 'i1', NOW);
      assert.match(await deps.memory.turnContext(REPO, ''), /app-consent\.md：没有明确许可/);
    }));

  it('合并不能完整容纳两条常驻规则时，保留原条目', () =>
    withDeps(async (deps) => {
      await deps.memory.apply('s', null, [save('a', '甲', { mode: 'always', rule: `甲${'约'.repeat(200)}` }), save('b', '乙', { mode: 'always', rule: `乙${'定'.repeat(200)}` })], NOW);
      const context = await contextOf(deps.memory, deps.self);
      const parsed = parseDream(JSON.stringify({ memory: [{ op: 'merge', bucket: 'global', name: 'a', type: 'feedback', description: '合并', content: '合并', remove: ['b'] }] }), context)!;
      assert.equal(parsed.items.length, 0);
      assert.match(parsed.dropped[0], /无法完整保留常驻规则/);
      assert.equal((await deps.memory.list('global', null)).length, 2);
    }));

  it('旧删除和合并没有版本记录：正文相同但后来升为常驻，不得采用', () =>
    withDeps(async (deps) => {
      await deps.memory.apply('s', null, [save('a'), save('b')], NOW);
      const [a, b] = await deps.memory.list('global', null);
      const base = { kind: 'memory', bucket: 'global', projectKey: null, projectName: null, name: 'a',
        before: { description: a.description, content: a.content }, reason: '', evidence: [] } as const;
      const report = await reportWith(deps, [
        { ...base, evidence: [], op: 'delete' },
        { ...base, evidence: [], op: 'merge', type: 'feedback', description: '合并', content: '说明', remove: [{ name: 'b', description: b.description, content: b.content }] },
      ]);
      await deps.memory.apply('later', null, [save('a', a.content, { mode: 'always', rule: '先确认，不自行提交。' })], NOW);
      for (const item of report.items) await assert.rejects(decideDreamItem(deps, report.id, item.id, 'accept', NOW), /缺少原条目的版本记录/);
      const kept = await deps.memory.list('global', null);
      assert.deepEqual(kept.map(({ name }) => name), ['a', 'b']);
      assert.equal(kept[0].rule, '先确认，不自行提交。');
    }));

  it('复核后的旧提议能重新采用；不能用撤回绕过最新版本检查', () =>
    withDeps(async (deps) => {
      const item: Omit<DreamMemoryItemView, 'id' | 'state'> = { kind: 'memory', op: 'save', bucket: 'global', projectKey: null, projectName: null,
        name: 'rule', type: 'feedback', description: '运行前检查', content: '先检查后运行。', before: null, reason: '', evidence: [] };
      const old = await reportWith(deps, [item]);
      await deps.dreams.update(old.id, async (report) => { report.items[0].autoError = '摘要已经到上限'; });
      const retry = await reportWith(deps, [{ ...item, retryRef: `${old.id}/i1`, needsReview: true }]);
      const decide = () => decideDreamItem(deps, retry.id, 'i1', 'accept', NOW);
      assert.equal((await decide()).items[0].state, 'accepted');
      assert.equal((await undoDreamItem(deps, retry.id, 'i1', NOW)).items[0].state, 'pending');
      assert.equal((await decide()).items[0].state, 'accepted');
      await undoDreamItem(deps, retry.id, 'i1', NOW);
      await deps.memory.apply('later', null, [save('rule', '主人后来加的新规则。')], NOW);
      await assert.rejects(decide(), /在提议之后又改过/);
      assert.equal((await deps.memory.list('global', null))[0].content, '主人后来加的新规则。');
    }));

  it('常驻预算装满：新建写不进去，也不会删掉别的', () =>
    withDeps(async (deps) => {
      await fillSummary(deps.memory.root);
      const report = await reportWith(deps, [
        { kind: 'memory', op: 'save', bucket: 'global', projectKey: null, projectName: null, name: 'more', type: 'feedback', mode: 'always', rule: '不能擅自交付'.repeat(40), description: '长'.repeat(MEMORY_LIMITS.descriptionChars), content: '说明不进常驻规则', before: null, reason: '', evidence: [] },
      ]);
      await assert.rejects(decideDreamItem(deps, report.id, 'i1', 'accept', NOW), /常驻规则将超过上下文预算/);
      assert.equal((await deps.memory.listAt('global', null)).length, await countFiles(deps.memory.root));
      assert.equal((await deps.dreams.pending(NOW)).length, 1);
    }));

  it('合并里要被并掉的那条在提议之后改过：一条都不动', () =>
    withDeps(async (deps) => {
      await deps.memory.apply('s', null, [save('a', 'a 的内容'), save('b', 'b 的内容')], NOW);
      const [a, b] = await deps.memory.listAt('global', null);
      const report = await reportWith(deps, [
        {
          kind: 'memory', op: 'merge', bucket: 'global', projectKey: null, projectName: null, name: 'a', type: 'feedback', description: '合并后', content: 'a 和 b',
          before: versionOf(a), remove: [{ name: b.name, ...versionOf(b) }], reason: '', evidence: [],
        },
      ]);
      // 提议之后 b 又被改过：照着旧内容合并会把新内容盖掉，所以整条不写。
      await deps.memory.apply('s', null, [save('b', 'b 改过了')], NOW);
      await assert.rejects(decideDreamItem(deps, report.id, 'i1', 'accept', NOW), (error: Error & { status?: number }) => error.status === 409);
      assert.deepEqual((await deps.memory.listAt('global', null)).map((entry) => `${entry.name}:${entry.content}`), ['a:a 的内容', 'b:b 改过了']);
    }));

  it('性格和心情：采用才写，能撤回；写给过去的心情采用不了', () =>
    withDeps(async (deps) => {
      const report = await reportWith(deps, [
        { kind: 'persona', text: '我是小黑。', before: null, reason: '', evidence: [] },
        { kind: 'mood', day: '2026-12-15', text: '有点蔫，想扳回来', reason: '', evidence: [] },
        { kind: 'mood', day: '2026-12-01', text: '很久以前', reason: '', evidence: [] },
      ]);
      assert.equal(await deps.self.persona(), null);
      await decideDreamItem(deps, report.id, 'i1', 'accept', NOW);
      await decideDreamItem(deps, report.id, 'i2', 'accept', NOW);
      assert.equal((await deps.self.persona())?.text, '我是小黑。');
      assert.equal((await deps.self.currentMood(NOW))?.text, '有点蔫，想扳回来');
      await assert.rejects(decideDreamItem(deps, report.id, 'i3', 'accept', NOW), /已经过去了/);

      await undoDreamItem(deps, report.id, 'i2', NOW);
      assert.equal(await deps.self.mood(), null);
      await undoDreamItem(deps, report.id, 'i1', NOW);
      assert.equal(await deps.self.persona(), null);
    }));

  it('性格提议和现在的性格对不上：先提示，明确覆盖才写，覆盖后能撤回', () =>
    withDeps(async (deps) => {
      await deps.self.setPersona('旧版性格', 'user', { basis: null, now: NOW });
      const report = await reportWith(deps, [{ kind: 'persona', text: '提议的性格', before: '旧版性格', reason: '', evidence: [] }]);
      // 提议之后性格又被改过：默认采用会被挡下，并告诉用户可以强制覆盖。
      await deps.self.setPersona('新版性格', 'user', { basis: '旧版性格', now: NOW });
      await assert.rejects(decideDreamItem(deps, report.id, 'i1', 'accept', NOW), (error: Error & { status?: number }) => error.status === 409 && /以现在为准/.test(error.message));
      assert.equal((await deps.self.persona())?.text, '新版性格');

      const accepted = await decideDreamItem(deps, report.id, 'i1', 'accept', NOW, { overwrite: true });
      assert.equal(accepted.items[0].state, 'accepted');
      assert.equal(accepted.items[0].kind === 'persona' && accepted.items[0].before, '新版性格');
      assert.equal((await deps.self.persona())?.text, '提议的性格');
      // 撤回回到覆盖之前的那一版，不是提议时看到的那一版。
      await undoDreamItem(deps, report.id, 'i1', NOW);
      assert.equal((await deps.self.persona())?.text, '新版性格');
    }));

  it('AI 合并：现在的性格和提议合成一版写进去，能撤回；合并不成时什么都不改', () =>
    withDeps(async (deps) => {
      await deps.self.setPersona('现在的性格：说话轻快。', 'user', { basis: null, now: NOW });
      const report = await reportWith(deps, [
        { kind: 'persona', text: '提议的性格：我把主人当搭档。', before: '旧版', reason: '', evidence: [] },
      ]);
      // 合并没成功：不改性格，条目还是待定。
      await assert.rejects(mergePersonaItem(deps, report.id, 'i1', NOW, async () => undefined), (error: Error & { status?: number }) => error.status === 502);
      assert.equal((await deps.self.persona())?.text, '现在的性格：说话轻快。');
      assert.equal((await deps.dreams.pending(NOW)).length, 1);

      // 合并成功：两边的要点都在，采用之后能撤回。
      const merged = await mergePersonaItem(deps, report.id, 'i1', NOW, async () =>
        JSON.stringify({ text: '现在的性格：说话轻快。我把主人当搭档。' }),
      );
      assert.equal(merged.items[0].state, 'accepted');
      assert.equal((await deps.self.persona())?.text, '现在的性格：说话轻快。我把主人当搭档。');
      const [change] = await deps.self.personaHistory();
      assert.equal(change.before, '现在的性格：说话轻快。');
      await undoDreamItem(deps, report.id, 'i1', NOW);
      assert.equal((await deps.self.persona())?.text, '现在的性格：说话轻快。');
    }));

  it('AI 合并只给性格提议用；合并结果超长或不合规时报错，不写进去', () =>
    withDeps(async (deps) => {
      const report = await reportWith(deps, [
        { kind: 'memory', op: 'save', bucket: 'global', projectKey: null, projectName: null, name: 'x', type: 'feedback', description: 'd', content: 'c', before: null, reason: '', evidence: [] },
        { kind: 'persona', text: '提议', before: null, reason: '', evidence: [] },
      ]);
      await assert.rejects(mergePersonaItem(deps, report.id, 'i1', NOW, async () => '{"text":"x"}'), (error: Error & { status?: number }) => error.status === 400);
      await assert.rejects(
        mergePersonaItem(deps, report.id, 'i2', NOW, async () => JSON.stringify({ text: '长'.repeat(1600) })),
        (error: Error & { status?: number }) => error.status === 502 && /不能用/.test(error.message),
      );
      assert.equal(await deps.self.persona(), null);
    }));

  it('找不到的早报和条目是 404', () =>
    withDeps(async (deps) => {
      await assert.rejects(decideDreamItem(deps, 'dream-20261215-deadbeef', 'i1', 'accept', NOW), (error: Error & { status?: number }) => error.status === 404);
      const report = await reportWith(deps, []);
      await assert.rejects(decideDreamItem(deps, report.id, 'i9', 'accept', NOW), (error: Error & { status?: number }) => error.status === 404);
    }));
});
