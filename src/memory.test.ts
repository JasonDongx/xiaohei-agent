import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { chatToolNames, systemPromptFor } from './agent.ts';
import { parseActions } from './memory-extract.ts';
import {
  DIARY_LIMITS,
  formatMemoryContext,
  summaryCharsOf,
  summaryLine,
  MEMORY_CONTEXT_ENTRY,
  MEMORY_LIMITS,
  MemoryStore,
  diaryDay,
  formatMemoryFile,
  frozenMemoryContext,
  looksLikeSecret,
  memoryItem,
  mergeMemoryItems,
  parseMemoryFile,
  pickDiary,
  projectKey,
  type MemoryAction,
} from './memory.ts';
import type { TimelineItem } from './desktop/protocol.ts';

const SESSION = 'session-a';
const REPO = '/Users/someone/Code/my-agent';
const DAY = new Date(2026, 11, 3, 10, 0, 0);

async function withStore(check: (store: MemoryStore, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'xiaohei-memory-'));
  try {
    await check(new MemoryStore(root), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * 直接往目录里写文件，快速造出「摘要装满了」。描述按上限写满、名字用填位，返回当时的摘要合计。
 * 走 apply 太慢：每次都要读一遍目录，几十次就是上千次读盘。
 */
async function fillSummary(root: string, bucket: 'global' | 'project', key = REPO): Promise<number> {
  const dir = bucket === 'global' ? path.join(root, 'global') : path.join(root, 'projects', projectKey(key));
  await mkdir(dir, { recursive: true });
  const limit = MEMORY_LIMITS.buckets[bucket].summaryChars;
  let used = 0;
  for (let index = 0; used <= limit; index++) {
    const description = `第 ${index} 条的说明`.padEnd(MEMORY_LIMITS.descriptionChars, '。');
    const entry = { type: 'feedback' as const, description, content: '正文', updated: '2026-12-15' };
    await writeFile(path.join(dir, `fill-${index}.md`), formatMemoryFile(entry));
    used += summaryLine({ name: `fill-${index}`, ...entry }).length + 1;
  }
  return used;
}

function save(name: string, extra: Partial<Extract<MemoryAction, { op: 'save' }>> = {}): MemoryAction {
  return { op: 'save', bucket: 'global', name, type: 'feedback', description: `关于 ${name}`, content: `${name} 的内容`, ...extra };
}

describe('memory file format', () => {
  it('写出去再读回来不变', () => {
    const entry = { type: 'project' as const, description: '发布前先跑 eval', content: '原因：升级 pi 时出过回归。\n\n---\n这一行在正文里', updated: '2026-12-03' };
    assert.deepEqual(parseMemoryFile(formatMemoryFile(entry)), entry);
  });

  it('手写的文件没有 frontmatter 也能读，摘要取正文开头', () => {
    const parsed = parseMemoryFile('装依赖用 pnpm');
    assert.equal(parsed.type, 'user');
    assert.equal(parsed.description, '装依赖用 pnpm');
    assert.equal(parsed.updated, '');
  });

  it('仓库目录名带路径哈希，同名仓库分得开', () => {
    assert.match(projectKey(REPO), /^my-agent-[0-9a-f]{8}$/);
    assert.notEqual(projectKey(REPO), projectKey('/tmp/my-agent'));
  });
});

describe('looksLikeSecret', () => {
  it('认出常见的 key 和密码', () => {
    assert.ok(looksLikeSecret('key 是 sk_9f8e7d6c5b4a3f2e1d0c'));
    assert.ok(looksLikeSecret('sk-ant_a1b2c3d4e5f6a7b8c9d0'));
    assert.ok(looksLikeSecret('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9abc'));
    assert.ok(looksLikeSecret('-----BEGIN OPENSSH PRIVATE KEY-----'));
    assert.ok(looksLikeSecret('测试账号密码：Abc12345!'));
  });

  it('配置名和普通说明不算', () => {
    assert.equal(looksLikeSecret('审查模型用 XIAOHEI_REVIEW_MODEL，默认 api/claude-deepseek-v4.1-flash'), false);
    assert.equal(looksLikeSecret('key 放在 .env 的 XIAOHEI_API_KEY 里，不要提交'), false);
    assert.equal(looksLikeSecret('密码用 1Password 管'), false);
  });
});

describe('MemoryStore.apply', () => {
  it('新建、更新、删除都落盘并记进历史', () =>
    withStore(async (store) => {
      const created = await store.apply(SESSION, null, [save('prefer-pnpm')], DAY);
      assert.deepEqual(created.rejected, []);
      assert.equal(created.write?.changes[0].op, 'create');

      const updated = await store.apply(SESSION, null, [save('prefer-pnpm', { content: '新的内容' })], DAY);
      assert.equal(updated.write?.changes[0].op, 'update');
      assert.equal((await store.list('global', null))[0].content, '新的内容');

      const removed = await store.apply(SESSION, null, [{ op: 'delete', bucket: 'global', name: 'prefer-pnpm' }], DAY);
      assert.equal(removed.write?.changes[0].op, 'delete');
      assert.deepEqual(await store.list('global', null), []);
      assert.deepEqual((await store.timeline(SESSION)).map((item) => item.changes[0].op), ['create', 'update', 'delete']);
    }));

  it('内容没变就不写', () =>
    withStore(async (store) => {
      await store.apply(SESSION, null, [save('same')], DAY);
      const again = await store.apply(SESSION, null, [save('same')], new Date(2026, 11, 9));
      assert.equal(again.write, undefined);
      assert.equal((await store.timeline(SESSION)).length, 1);
    }));

  it('不合规的改动跳过，合规的照写', () =>
    withStore(async (store) => {
      const result = await store.apply(
        SESSION,
        null,
        [
          save('../escape'),
          { op: 'save', bucket: 'project', name: 'no-repo', type: 'project', description: 'x', content: 'y' },
        ],
        DAY,
      );
      assert.equal(result.write, undefined);
      assert.equal(result.rejected.length, 2);
      assert.match(result.rejected[0], /名字/);
      assert.match(result.rejected[1], /没有绑定仓库/);

      const secret = await store.apply(SESSION, null, [save('token', { content: 'sk_9f8e7d6c5b4a3f2e1d0c' })], DAY);
      assert.match(secret.rejected[0], /密钥/);
      const long = await store.apply(SESSION, null, [save('long', { content: 'x'.repeat(MEMORY_LIMITS.contentChars + 1) })], DAY);
      assert.match(long.rejected[0], /超过/);
      assert.deepEqual(await readdir(path.join(store.root, 'global')).catch(() => []), []);
    }));

  it('一问最多改两条', () =>
    withStore(async (store) => {
      const result = await store.apply(SESSION, null, [save('a'), save('b'), save('c')], DAY);
      assert.equal(result.write?.changes.length, 2);
      assert.match(result.rejected[0], /最多改 2 条/);
    }));

  it('摘要到上限不能新增，但能更新已有的（把摘要改短）', () =>
    withStore(async (store) => {
      await fillSummary(store.root, 'global');
      const extra = await store.apply(SESSION, null, [save('extra', { description: '新的：一句' })], DAY);
      assert.match(extra.rejected[0], /摘要已经到上限/);
      const shrink = await store.apply(SESSION, null, [save('fill-0', { description: '短' })], DAY);
      assert.equal(shrink.write?.changes[0].op, 'update');
      // 正文再长也不影响：正文不进提示词。
      const long = await store.apply(SESSION, null, [save('fill-1', { description: '短', content: 'x'.repeat(MEMORY_LIMITS.contentChars) })], DAY);
      assert.equal(long.write?.changes[0].op, 'update');
    }));

  it('摘要到上限被拦下的那条不能悄悄丢：带着用量回给界面，重开会话还在', () =>
    withStore(async (store) => {
      const used = await fillSummary(store.root, 'global');
      const extra = await store.apply(SESSION, null, [save('extra', { description: '用户说「提交」就是 commit+push' })], DAY);

      // 只有被拦下的：没有任何改动，但仍有一次整理的结果可以显示。
      assert.deepEqual(extra.write?.changes, []);
      assert.equal(extra.write?.blocked?.length, 1);
      assert.equal(extra.write?.blocked?.[0].used, used);
      assert.equal(extra.write?.blocked?.[0].limit, MEMORY_LIMITS.buckets.global.summaryChars);

      const item = memoryItem(extra.write!);
      assert.deepEqual(item.changes, []);
      assert.deepEqual(item.blocked, [
        {
          path: '/memories/global/extra.md',
          description: '用户说「提交」就是 commit+push',
          used,
          limit: MEMORY_LIMITS.buckets.global.summaryChars,
        },
      ]);

      // 重开会话：从落盘的记录里还能读出来。
      const items = await store.timeline(SESSION);
      assert.equal(items.at(-1)?.blocked?.[0].description, '用户说「提交」就是 commit+push');
      // 记忆本身没被写进去。
      assert.ok(!(await store.list('global', null)).some((entry) => entry.name === 'extra'));
    }));

  it('一问里一条写成、一条被拦下：同一行里都有，撤销只撤写成的那条', () =>
    withStore(async (store) => {
      // 装满了：把已有的一条改短腾出位置能通过，再新增一条长的就被拦下。
      await fillSummary(store.root, 'global');
      const before = (await store.list('global', null)).find((entry) => entry.name === 'fill-0')!;
      const mixed = await store.apply(
        SESSION,
        null,
        [save('fill-0', { description: '短' }), save('extra', { description: '长'.repeat(MEMORY_LIMITS.descriptionChars) })],
        DAY,
      );
      assert.equal(mixed.write?.changes.length, 1);
      assert.equal(mixed.write?.blocked?.length, 1);
      assert.equal(await store.undo(SESSION, mixed.write!.id), 'undone');
      // 撤销把改短的那条放回去了，被拦下的本来就没写。
      assert.equal((await store.list('global', null)).find((entry) => entry.name === 'fill-0')?.description, before.description);
    }));

  it('不是因为满了被拒的（名字不合规之类）不提示用户', () =>
    withStore(async (store) => {
      const result = await store.apply(SESSION, null, [save('../escape')], DAY);
      assert.equal(result.write, undefined);
    }));

  it('project 记忆按仓库分开', () =>
    withStore(async (store) => {
      await store.apply(SESSION, REPO, [save('repo-rule', { bucket: 'project', type: 'project' })], DAY);
      assert.equal((await store.list('project', REPO)).length, 1);
      assert.equal((await store.list('project', '/tmp/other')).length, 0);
      assert.equal((await store.list('global', null)).length, 0);
    }));
});

describe('MemoryStore.undo', () => {
  it('撤销新建是删掉，撤销更新是改回去', () =>
    withStore(async (store) => {
      const first = await store.apply(SESSION, null, [save('pref', { content: '旧' })], DAY);
      const second = await store.apply(SESSION, null, [save('pref', { content: '新' })], DAY);
      assert.equal(await store.undo(SESSION, second.write!.id), 'undone');
      assert.equal((await store.list('global', null))[0].content, '旧');
      assert.equal(await store.undo(SESSION, first.write!.id), 'undone');
      assert.deepEqual(await store.list('global', null), []);
      assert.deepEqual((await store.timeline(SESSION)).map((item) => item.state), ['undone', 'undone']);
      assert.equal(await store.undo(SESSION, first.write!.id), 'missing');
    }));

  it('撤销删除会把文件放回来', () =>
    withStore(async (store) => {
      await store.apply(SESSION, null, [save('keep')], DAY);
      const removed = await store.apply(SESSION, null, [{ op: 'delete', bucket: 'global', name: 'keep' }], DAY);
      assert.equal(await store.undo(SESSION, removed.write!.id), 'undone');
      assert.equal((await store.list('global', null))[0].name, 'keep');
    }));

  it('文件之后又被改过就不撤', () =>
    withStore(async (store) => {
      const created = await store.apply(SESSION, null, [save('pref')], DAY);
      await writeFile(path.join(store.root, 'global', 'pref.md'), '用户自己改过', 'utf8');
      assert.equal(await store.undo(SESSION, created.write!.id), 'conflict');
      assert.equal(await readFile(path.join(store.root, 'global', 'pref.md'), 'utf8'), '用户自己改过');
    }));

  it('删会话只清写入历史，记忆本身留着', () =>
    withStore(async (store) => {
      await store.apply(SESSION, null, [save('pref')], DAY);
      await store.forgetSession(SESSION);
      assert.deepEqual(await store.timeline(SESSION), []);
      assert.equal((await store.list('global', null)).length, 1);
    }));
});

describe('MemoryStore.view', () => {
  it('列目录、列条目、读全文', () =>
    withStore(async (store) => {
      await store.apply(SESSION, REPO, [save('pref'), save('rule', { bucket: 'project', type: 'project' })], DAY);
      assert.match(await store.view('/memories', REPO), /\/memories\/project/);
      assert.match(await store.view('/memories/global', REPO), /\/memories\/global\/pref\.md \[feedback\]/);
      assert.match(await store.view('/memories/project/rule.md', REPO), /rule 的内容/);
    }));

  it('目录外的路径、没绑仓库的 project 都拒绝', () =>
    withStore(async (store) => {
      await assert.rejects(store.view('/memories/global/../../../etc/passwd.md', null), /路径不对/);
      await assert.rejects(store.view('/etc/passwd', null), /路径不对/);
      await assert.rejects(store.view('/memories/project', null), /没有绑定仓库/);
      await assert.rejects(store.view('/memories/global/missing.md', null), /没有这条记忆/);
    }));
});

describe('frozenMemoryContext', () => {
  it('第一问生成并写进会话，之后一直用这一份', () =>
    withStore(async (store) => {
      const branch: { type: string; customType?: string; data?: unknown }[] = [];
      const session = {
        getBranch: () => branch,
        appendCustomEntry: (customType: string, data?: unknown) => {
          branch.push({ type: 'custom', customType, data });
          return String(branch.length);
        },
      };
      await store.apply(SESSION, null, [save('first')], DAY);
      let selfReads = 0;
      const self = async () => {
        selfReads += 1;
        return '小黑自己：测试性格';
      };
      const context = await frozenMemoryContext(session, store, null, undefined, self);
      assert.match(context.text, /关于 first/);
      assert.equal(context.self, '小黑自己：测试性格');
      assert.equal(branch.filter((entry) => entry.customType === MEMORY_CONTEXT_ENTRY).length, 1);

      await store.apply(SESSION, null, [save('second')], DAY);
      assert.deepEqual(await frozenMemoryContext(session, store, null, undefined, self), context);
      assert.equal(branch.length, 1);
      assert.equal(selfReads, 1);
      assert.doesNotMatch(context.text, /second/);
    }));

  it('老会话冻结的只有记忆正文，照旧读得出来；性格取不到也不挡记忆', () =>
    withStore(async (store) => {
      const branch = [{ type: 'custom', customType: MEMORY_CONTEXT_ENTRY, data: { text: '老的记忆' } }];
      const old = { getBranch: () => branch, appendCustomEntry: () => 'x' };
      assert.deepEqual(await frozenMemoryContext(old, store, null), { text: '老的记忆' });

      const fresh: { type: string; customType?: string; data?: unknown }[] = [];
      const session = { getBranch: () => fresh, appendCustomEntry: (customType: string, data?: unknown) => (fresh.push({ type: 'custom', customType, data }), '1') };
      const context = await frozenMemoryContext(session, store, null, undefined, () => Promise.reject(new Error('读不了')));
      assert.equal(context.self, undefined);
      assert.match(context.text, /全局记忆/);
    }));
});

describe('MemoryStore.context', () => {
  it('user 类全局记忆常驻全文，其余全局记忆和仓库记忆只放摘要', () =>
    withStore(async (store) => {
      await store.apply(
        SESSION,
        REPO,
        [
          save('call-me', { type: 'user', description: '称呼用户时：叫主人' }),
          save('pref', { description: '装依赖时：用 pnpm' }),
        ],
        DAY,
      );
      await store.apply(SESSION, REPO, [save('rule', { bucket: 'project', type: 'project', description: '发版前：先跑 eval' })], DAY);
      const context = await store.context(REPO);
      assert.match(context, /全局记忆（\/memories\/global，常驻全文）[\s\S]*### \/memories\/global\/call-me\.md \[user\] 称呼用户时：叫主人\ncall-me 的内容/);
      assert.match(context, /全局记忆（\/memories\/global，只有摘要）：\n- pref \[feedback\] 装依赖时：用 pnpm\n\n/);
      assert.match(context, /仓库记忆（\/memories\/project，只有摘要）：\n- rule \[project\] 发版前：先跑 eval$/);
      assert.doesNotMatch(context, /pref 的内容|rule 的内容/);
    }));

  it('只有 feedback 类时没有常驻那一段', () =>
    withStore(async (store) => {
      await store.apply(SESSION, null, [save('pref')], DAY);
      const context = await store.context(null);
      assert.doesNotMatch(context, /常驻全文/);
      assert.match(context, /^全局记忆（\/memories\/global，只有摘要）：\n- pref \[feedback\] 关于 pref$/);
    }));

  it('常驻的 user 类超过 pinnedChars 时，后面的退成摘要', () =>
    withStore(async (store) => {
      // 手改的文件不经过 apply 的上限，加载时要自己兜住。
      const dir = path.join(store.root, 'global');
      await mkdir(dir, { recursive: true });
      const write = (name: string, size: number) =>
        writeFile(path.join(dir, `${name}.md`), formatMemoryFile({ type: 'user', description: `摘要 ${name}`, content: `${name}:${'x'.repeat(size)}`, updated: '' }));
      await write('a-small', 10);
      await write('b-big', MEMORY_LIMITS.pinnedChars);
      await write('c-small', 10);
      const context = await store.context(null);
      assert.match(context, /a-small:x/);
      assert.doesNotMatch(context, /b-big:x/);
      // 放不下的退成摘要，后面放得下的照样常驻。按名字顺序逐条判断，同样的记忆总是同样的文本。
      assert.match(context, /c-small:x/);
      assert.match(context, /只有摘要）：\n- b-big \[user\] 摘要 b-big$/m);
    }));

  it('上限按摘要算：进上下文的那几行加起来就是计价的数', () =>
    withStore(async (store) => {
      await store.apply(SESSION, null, [save('a', { description: '甲：一句' }), save('b', { description: '乙：一句' })], DAY);
      await store.apply(SESSION, REPO, [save('c', { bucket: 'project', description: '丙：一句' })], DAY);
      const global = await store.list('global', null);
      const project = await store.list('project', REPO);
      assert.equal(summaryCharsOf(global), global.reduce((sum, entry) => sum + summaryLine(entry).length + 1, 0));
      // 和拼进提示词的是同一份：摘要合计 = 记忆段里那几个摘要行 + 小节标题。
      const text = formatMemoryContext(global, project);
      const lines = text.split('\n').filter((line) => line.startsWith('- '));
      assert.equal(lines.length, 3);
      assert.equal(lines.reduce((sum, line) => sum + line.length + 1, 0), summaryCharsOf([...global, ...project]));
      assert.ok(lines.every((line) => !line.includes('/memories/')));
      // 摘要行平均不超过 100 字：5000 字的上限能放 50 行上下。
      assert.ok(summaryCharsOf(global) / global.length < 100);
    }));

  it('没有记忆时说明还没有，没绑仓库时不提仓库记忆', () =>
    withStore(async (store) => {
      assert.equal(await store.context(REPO), '全局记忆（/memories/global）：还没有\n\n仓库记忆（/memories/project）：还没有');
      assert.equal(await store.context(null), '全局记忆（/memories/global）：还没有');
    }));
});

describe('日记', () => {
  const OTHER = '/Users/someone/Code/other-repo';
  const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);

  it('凌晨 4 点前算前一天', () => {
    assert.equal(diaryDay(at(4, 3, 59)), '2026-12-03');
    assert.equal(diaryDay(at(4, 4, 0)), '2026-12-04');
  });

  it('仓库会话记进仓库目录，自由对话记进 free；像密钥的不记，过长的截断', () =>
    withStore(async (store, root) => {
      assert.equal(await store.appendDiary(REPO, '侧栏分组改成\n右键菜单', at(3, 10, 5)), '10:05 侧栏分组改成 右键菜单');
      await store.appendDiary(REPO, '又改了状态圆点', at(3, 11, 0));
      await store.appendDiary(null, '中午吃了牛肉面', at(3, 12, 30));
      assert.equal(await store.appendDiary(null, 'key 是 sk_9f8e7d6c5b4a3f2e1d0c', at(3, 13)), undefined);
      assert.equal(await store.appendDiary(null, '   ', at(3, 13)), undefined);
      const long = await store.appendDiary(null, 'x'.repeat(500), at(3, 14));
      assert.equal(long?.length, '14:00 '.length + DIARY_LIMITS.lineChars);

      assert.equal(
        await readFile(path.join(root, 'projects', projectKey(REPO), 'diary', '2026-12-03.md'), 'utf8'),
        '# 2026-12-03\n\n- 10:05 侧栏分组改成 右键菜单\n- 11:00 又改了状态圆点\n',
      );
      assert.match(await readFile(path.join(root, 'free', 'diary', '2026-12-03.md'), 'utf8'), /- 12:30 中午吃了牛肉面\n- 14:00 x+…\n$/);
      // 日记目录不算长期记忆。
      assert.deepEqual(await store.list('project', REPO), []);
      assert.deepEqual(await store.diaryToday(REPO, at(3, 20)), ['10:05 侧栏分组改成 右键菜单', '11:00 又改了状态圆点']);
      assert.deepEqual(await store.diaryToday(REPO, at(4, 10)), []);
    }));

  it('只留 14 天：写入时清自己的目录，pruneDiaries 清所有目录', () =>
    withStore(async (store, root) => {
      await store.appendDiary(REPO, '很早以前', at(1, 10));
      await store.appendDiary(OTHER, '很早以前', at(1, 10));
      await store.appendDiary(REPO, '第 14 天', at(14, 10));
      const repoDiary = path.join(root, 'projects', projectKey(REPO), 'diary');
      const otherDiary = path.join(root, 'projects', projectKey(OTHER), 'diary');
      assert.deepEqual((await readdir(repoDiary)).sort(), ['2026-12-01.md', '2026-12-14.md']);
      await store.appendDiary(REPO, '第 15 天', at(15, 10));
      assert.deepEqual((await readdir(repoDiary)).sort(), ['2026-12-14.md', '2026-12-15.md']);
      assert.deepEqual(await readdir(otherDiary), ['2026-12-01.md']);
      await store.pruneDiaries(at(15, 10));
      assert.deepEqual(await readdir(otherDiary), []);
    }));

  it('按预算挑：最新一天占不满全部，上一个活跃日总有位置', () => {
    const line = (index: number) => `${String(index).padStart(2, '0')} ${'x'.repeat(94)}`; // 加上「- 」和换行每行占 100
    const days = [
      { day: '2026-12-07', lines: Array.from({ length: 15 }, (_, index) => line(index)) },
      { day: '2026-12-04', lines: Array.from({ length: 15 }, (_, index) => line(index)) },
      { day: '2026-12-01', lines: [line(0)] },
    ];
    const picked = pickDiary(days, 1000);
    assert.deepEqual(
      picked.map((day) => [day.day, day.lines.length, day.omitted]),
      [
        ['2026-12-04', 4, 11],
        ['2026-12-07', 6, 9],
      ],
    );
    assert.equal(picked[1].lines.at(-1), line(14));
    // 只有一天时整个预算都给它。
    assert.equal(pickDiary(days.slice(0, 1), 1000)[0].lines.length, 10);
    assert.deepEqual(pickDiary([], 1000), []);
  });

  it('仓库会话加载本仓库的日记，不带别的仓库和近况', () =>
    withStore(async (store) => {
      await store.appendDiary(REPO, '定了日记按仓库分存', at(6, 18, 20));
      await store.appendDiary(REPO, '开始实现第一步', at(7, 10, 2));
      await store.appendDiary(OTHER, '别的仓库的事', at(7, 11));
      const context = await store.context(REPO, { now: at(7, 12) });
      assert.match(
        context,
        /仓库记忆（\/memories\/project）：还没有\n\n最近的日记（\/memories\/project\/diary，[^\n]*）：\n2026-12-06\n- 18:20 定了日记按仓库分存\n2026-12-07\n- 10:02 开始实现第一步$/,
      );
      assert.doesNotMatch(context, /别的仓库|近况/);
      // 14 天以前的不加载。
      assert.doesNotMatch(await store.context(REPO, { now: at(25, 12) }), /最近的日记/);
    }));

  it('自由对话加载各仓库近况（会话标题 + 最新的日记）和自己的日记', () =>
    withStore(async (store) => {
      for (const [index, text] of ['一', '二', '三', '四'].entries()) await store.appendDiary(REPO, `进展${text}`, at(5 + index, 10));
      await store.appendDiary(null, '中午吃了牛肉面', at(7, 12));
      const sessions = [
        { projectRoot: OTHER, title: '修登录页白屏', updatedAt: at(2, 15).toISOString() },
        { projectRoot: REPO, title: '记忆系统重新设计', updatedAt: at(7, 11).toISOString() },
        { projectRoot: REPO, title: '新会话', updatedAt: at(7, 11).toISOString() },
        { projectRoot: REPO, title: '一个月前的会话', updatedAt: new Date(2026, 10, 1, 11).toISOString() },
        { projectRoot: OTHER, title: '坏时间', updatedAt: 'not-a-date' },
      ];
      const context = await store.context(null, { sessions, now: at(14, 12) });
      assert.match(
        context,
        /近况（[^\n]*）：\n\nmy-agent（最近 12-08）\n会话：12-07 记忆系统重新设计\n- 12-06 10:00 进展二\n- 12-07 10:00 进展三\n- 12-08 10:00 进展四\n\nother-repo（最近 12-02）\n会话：12-02 修登录页白屏/,
      );
      assert.doesNotMatch(context, /新会话|一个月前|坏时间|进展一/);
      assert.match(context, /最近的日记（\/memories\/free\/diary，[^\n]*）：\n2026-12-07\n- 12:00 中午吃了牛肉面$/);
      // 没有会话也没有日记时不加这两段。
      assert.equal(await store.context(null, { now: at(30, 12) }), '全局记忆（/memories/global）：还没有');
    }));

  it('近况放不下的仓库只列名字', () =>
    withStore(async (store) => {
      const sessions = Array.from({ length: 12 }, (_, index) => ({
        projectRoot: `/Code/repo-${String(index).padStart(2, '0')}`,
        title: '很长的会话标题'.repeat(20),
        updatedAt: at(7, 10, index).toISOString(),
      }));
      const context = await store.context(null, { sessions, now: at(7, 12) });
      const recent = context.slice(context.indexOf('近况'));
      assert.ok(recent.length <= DIARY_LIMITS.recentChars + 200);
      assert.match(recent, /放不下的仓库：repo-11$/);
    }));

  it('memory_view 能看所有仓库的长期记忆和日记，重名仓库要用完整目录名', () =>
    withStore(async (store) => {
      await store.apply(SESSION, REPO, [save('rule', { bucket: 'project', type: 'project' })], DAY);
      await store.appendDiary(REPO, '定了日记按仓库分存', at(7, 10));
      await store.appendDiary(null, '中午吃了牛肉面', at(7, 12));

      assert.match(await store.view('/memories', null), /\/memories\/projects/);
      assert.equal(await store.view('/memories/projects', null), '/memories/projects/my-agent：长期记忆 1 条，日记最近 2026-12-07');
      assert.equal(
        await store.view('/memories/projects/my-agent', null),
        '/memories/projects/my-agent/rule.md [project] 关于 rule\n/memories/projects/my-agent/diary：日记 1 天，最近 2026-12-07',
      );
      assert.match(await store.view('/memories/projects/my-agent/rule.md', null), /rule 的内容/);
      assert.match(await store.view('/memories/projects/my-agent/diary/2026-12-07.md', null), /- 10:00 定了日记按仓库分存/);
      assert.match(await store.view('/memories/project/diary', REPO), /\/memories\/project\/diary\/2026-12-07\.md/);
      assert.match(await store.view('/memories/free/diary/2026-12-07.md', REPO), /牛肉面/);

      await assert.rejects(store.view('/memories/projects/..', null), /仓库名不对/);
      await assert.rejects(store.view('/memories/projects/my-agent/diary/../../x.md', null), /路径不对/);
      await assert.rejects(store.view('/memories/projects/my-agent/diary/2026-01-01.md', null), /没有这一天的日记/);
      await assert.rejects(store.view('/memories/free/rule.md', null), /路径不对/);
      await assert.rejects(store.view('/memories/global/diary', null), /路径不对/);

      // 同名的两个仓库：去掉哈希的名字不再唯一，只认完整目录名。
      await store.appendDiary('/tmp/my-agent', '另一个同名仓库', at(7, 10));
      await assert.rejects(store.view('/memories/projects/my-agent', null), /没有这个仓库/);
      assert.match(await store.view(`/memories/projects/${projectKey('/tmp/my-agent')}/diary`, null), /2026-12-07\.md/);
    }));
});

describe('mergeMemoryItems', () => {
  it('按时间插在那一问的回复后面', () => {
    const items: TimelineItem[] = [
      { id: 'user-10', kind: 'user', text: '问', timestamp: 10 },
      { id: 'assistant-20', kind: 'assistant', text: '答', timestamp: 20, state: 'complete' },
      { id: 'user-30', kind: 'user', text: '再问', timestamp: 30 },
    ];
    const memory: TimelineItem = { id: 'mem-1', kind: 'memory', timestamp: 25, changes: [], state: 'saved' };
    assert.deepEqual(mergeMemoryItems(items, [memory]).map((item) => item.id), ['user-10', 'assistant-20', 'mem-1', 'user-30']);
  });
});

describe('parseActions', () => {
  it('取出合规形状的 action，其余丢掉', () => {
    const raw = `好的：{"actions":[
      {"op":"save","bucket":"global","name":"prefer-pnpm","type":"feedback","description":"用 pnpm {不用 npm}","content":"因为锁文件"},
      {"op":"delete","bucket":"project","name":"old"},
      {"op":"save","bucket":"global","name":"bad-type","type":"note","description":"x","content":"y"},
      {"op":"rename","bucket":"global","name":"x"},
      {"op":"delete","bucket":"elsewhere","name":"x"}
    ]}`;
    assert.deepEqual(parseActions(raw), [
      { op: 'save', bucket: 'global', name: 'prefer-pnpm', type: 'feedback', description: '用 pnpm {不用 npm}', content: '因为锁文件' },
      { op: 'delete', bucket: 'project', name: 'old' },
    ]);
  });

  it('空动作是不记，格式不对是没抽成', () => {
    assert.deepEqual(parseActions('{"actions":[]}'), []);
    assert.equal(parseActions('{"decision":"allow"}'), undefined);
    assert.equal(parseActions('不记'), undefined);
  });
});

describe('抽取结果的防护', () => {
  it('同一问里对同一条既 save 又 delete：只留 save，不让它变成一次误删', () => {
    const raw = JSON.stringify({
      actions: [
        { op: 'save', bucket: 'global', name: 'merged', type: 'feedback', description: '合并后', content: '内容' },
        { op: 'delete', bucket: 'global', name: 'merged' },
      ],
      diary: '',
    });
    assert.deepEqual(parseActions(raw)?.map((action) => `${action.op}:${action.name}`), ['save:merged']);
  });

  it('合并一对：覆盖一条、删掉另一条，两个动作都保留', () => {
    const raw = JSON.stringify({
      actions: [
        { op: 'save', bucket: 'global', name: 'a', type: 'feedback', description: '合并后', content: '内容' },
        { op: 'delete', bucket: 'global', name: 'b' },
      ],
      diary: '',
    });
    assert.deepEqual(parseActions(raw)?.map((action) => `${action.op}:${action.name}`), ['save:a', 'delete:b']);
  });

  it('名字一样但目录不同不算同一条', () => {
    const raw = JSON.stringify({
      actions: [
        { op: 'save', bucket: 'global', name: 'x', type: 'feedback', description: 'd', content: 'c' },
        { op: 'delete', bucket: 'project', name: 'x' },
      ],
      diary: '',
    });
    assert.equal(parseActions(raw)?.length, 2);
  });
});

describe('agent 接入记忆', () => {
  it('有记忆时记忆段在最后；没有时 prompt 不变', () => {
    const prompt = systemPromptFor(true, false, '', '仓库记忆（/memories/project，只有摘要）：\n- /memories/project/a.md [project] 测试');
    assert.ok(prompt.endsWith('- /memories/project/a.md [project] 测试'));
    assert.match(prompt, /用户这次没提也一样/);
    assert.match(prompt, /动手做仓库里的事之前先对一遍/);
    assert.match(prompt, /全局记忆里只有摘要的条目同样处理/);
    assert.equal(systemPromptFor(true, false, ''), systemPromptFor(true, false, '', undefined));
    assert.doesNotMatch(systemPromptFor(true, false), /memory_view/);
  });

  it('性格和心情排在记忆规则前面，老会话的字符串记忆照旧', () => {
    const memory = '全局记忆（/memories/global）：还没有';
    const prompt = systemPromptFor(true, false, '', { text: memory, self: '小黑自己：测试' });
    assert.ok(prompt.indexOf('小黑自己：测试') < prompt.indexOf('跨会话记忆：'));
    assert.ok(prompt.endsWith(memory));
    assert.equal(systemPromptFor(true, false, '', { text: memory }), systemPromptFor(true, false, '', memory));
  });

  it('自由对话没有仓库记忆那一条', () => {
    const prompt = systemPromptFor(false, false, '', '全局记忆（/memories/global）：还没有');
    assert.match(prompt, /用户这次没提也一样/);
    assert.match(prompt, /全局记忆里只有摘要的条目同样处理/);
    assert.doesNotMatch(prompt, /仓库记忆只给了摘要/);
  });

  it('自由对话问最近干了啥时先看近况，仓库会话没有这条；两边都知道日记可能过时', () => {
    const free = systemPromptFor(false, false, '', '全局记忆（/memories/global）：还没有');
    const repo = systemPromptFor(true, false, '', '全局记忆（/memories/global）：还没有');
    assert.match(free, /先看下面的近况[\s\S]*\/memories\/projects\/<仓库>/);
    assert.doesNotMatch(repo, /先看下面的近况/);
    for (const prompt of [free, repo]) assert.match(prompt, /日记和近况是每问后自动记的短期记录/);
  });

  it('memory_view 排在 search_web 后面、浏览器工具前面', () => {
    const tools = chatToolNames(true, true);
    assert.equal(tools[tools.indexOf('search_web') + 1], 'memory_view');
    assert.deepEqual(chatToolNames(false), chatToolNames(false, false));
    assert.ok(!chatToolNames(false).includes('memory_view'));
  });
});
