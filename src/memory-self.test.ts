import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MemoryStore } from './memory.ts';
import { SELF_LIMITS, SelfConflictError, SelfStore, formatSelfBlock, isMoodFresh } from './memory-self.ts';

const NOW = new Date(2026, 11, 15, 10, 0, 0);

async function withSelf(check: (self: SelfStore, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'xiaohei-self-'));
  try {
    await check(new SelfStore(root), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe('性格', () => {
  it('没写过时用内置的默认那一版；写过就用自己那版，撤回后回到默认', () =>
    withSelf(async (self) => {
      const builtin = await self.effectivePersona();
      assert.equal(builtin.builtin, true);
      assert.match(builtin.text, /编程搭子/);
      const change = await self.setPersona('我是我自己的性格。', 'user', { basis: null });
      assert.deepEqual(await self.effectivePersona(), { text: '我是我自己的性格。', updated: (await self.persona())!.updated, builtin: false });
      await self.undoPersona(change!);
      assert.equal((await self.effectivePersona()).builtin, true);
    }));

  it('默认性格进提示词时写明是内置的，不冒充主人写的', () =>
    withSelf(async (self) => {
      const block = formatSelfBlock(await self.effectivePersona(), null)!;
      assert.match(block, /内置的默认性格/);
      await self.setPersona('我自己的一版。', 'user', { basis: null });
      const own = formatSelfBlock(await self.effectivePersona(), null)!;
      assert.match(own, /\/memories\/self\/persona\.md/);
      assert.doesNotMatch(own, /内置/);
    }));

  it('照着看到的那一版写；之后又被改过就不写，免得盖掉', () =>
    withSelf(async (self) => {
      assert.equal(await self.persona(), null);
      await self.setPersona('我是小黑，说话轻快。', 'dream', { basis: null, now: NOW });
      assert.equal((await self.persona())?.text, '我是小黑，说话轻快。');
      await assert.rejects(self.setPersona('另一版', 'dream', { basis: null }), SelfConflictError);
      await self.setPersona('我是小黑，说话轻快，被夸会得意一下。', 'user', { basis: '我是小黑，说话轻快。' });
      assert.equal(await self.setPersona('我是小黑，说话轻快，被夸会得意一下。', 'user', { basis: '我是小黑，说话轻快，被夸会得意一下。' }), undefined);
    }));

  it('每次改动都记下来，能撤回；撤回之后又改过就不撤', () =>
    withSelf(async (self) => {
      const first = await self.setPersona('第一版', 'dream', { basis: null });
      const second = await self.setPersona('第二版', 'user', { basis: '第一版' });
      const history = await self.personaHistory();
      assert.deepEqual(history.map((item) => [item.source, item.before, item.after]), [
        ['user', '第一版', '第二版'],
        ['dream', null, '第一版'],
      ]);
      assert.equal(await self.undoPersona(first!), 'conflict');
      assert.equal(await self.undoPersona(second!), 'undone');
      assert.equal((await self.persona())?.text, '第一版');
      assert.equal(await self.undoPersona(first!), 'undone');
      assert.equal(await self.persona(), null);
      assert.equal(await self.undoPersona('persona-nope'), 'missing');
    }));

  it('太长、空的、像密钥的都不写', () =>
    withSelf(async (self) => {
      await assert.rejects(self.setPersona('x'.repeat(SELF_LIMITS.personaChars + 1), 'user', { basis: null }), /超过/);
      await assert.rejects(self.setPersona('  ', 'user', { basis: null }), /空/);
      await assert.rejects(self.setPersona('密码: hunter2hunter2', 'user', { basis: null }), /密钥/);
    }));
});

describe('心情', () => {
  it('写给今天和昨天的带上，再早的算淡掉了；凌晨 4 点前还算前一天', () =>
    withSelf(async (self) => {
      await self.setMood('2026-12-14', '有点蔫，想扳回来', NOW);
      assert.equal((await self.currentMood(NOW))?.text, '有点蔫，想扳回来');
      assert.equal(await self.currentMood(new Date(2026, 11, 16, 10, 0, 0)), null);
      assert.ok(isMoodFresh('2026-12-14', new Date(2026, 11, 16, 3, 0, 0)));
      await self.clearMood();
      assert.equal(await self.mood(), null);
    }));
});

describe('formatSelfBlock', () => {
  it('两样都没有时不加；有就带上规则：不改变判断，被认真问时照实说', () => {
    assert.equal(formatSelfBlock(null, null), undefined);
    const block = formatSelfBlock({ text: '我是小黑', updated: '' }, { day: '2026-12-15', text: '今天很开心', updated: '' })!;
    assert.match(block, /不改变技术判断/);
    assert.match(block, /照实说/);
    assert.ok(block.indexOf('我是小黑') < block.indexOf('今天很开心'));
  });

  it('memory_view 能读性格和心情', () =>
    withSelf(async (self, root) => {
      const memory = new MemoryStore(root);
      assert.match(await memory.view('/memories/self', null), /persona\.md：还没有/);
      await self.setPersona('我是小黑', 'user', { basis: null });
      assert.equal(await memory.view('/memories/self/persona.md', null), '/memories/self/persona.md\n\n我是小黑');
      await assert.rejects(memory.view('/memories/self/mood.md', null), /还没有/);
    }));
});
