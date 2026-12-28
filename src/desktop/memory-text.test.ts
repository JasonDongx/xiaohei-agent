import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MEMORY_SCOPE_LABELS, memoryBlockedText, memoryChangesText, memoryNoticeText, memoryScopes } from './memory-text.ts';
import type { MemoryBlockedView, MemoryChangeView } from './protocol.ts';

const create = (description: string): MemoryChangeView => ({ op: 'create', path: '/memories/global/a.md', description });
const blockedSummary: MemoryBlockedView = {
  path: '/memories/global/commit-means-push.md',
  description: '用户说「提交」时：commit 后直接 push',
  used: 4985,
  limit: 5000,
};

describe('记忆提示的文字', () => {
  it('同一类改动只写一次动词', () => {
    assert.equal(memoryChangesText([create('甲'), create('乙')]), '记住了：甲；乙');
    assert.equal(memoryChangesText([create('甲'), { op: 'delete', path: '/memories/global/b.md', description: '丙' }]), '记住了：甲；忘掉了：丙');
  });

  it('摘要到上限：写明是哪个目录、用了多少、怎么腾位置', () => {
    const text = memoryBlockedText([blockedSummary]);
    assert.match(text, /^没记上：「用户说「提交」时：commit 后直接 push」（全局记忆的摘要已到 4985\/5000 字）/);
    assert.match(text, /新版可重新告诉小黑/);
  });

  it('仓库记忆和全局记忆分开说', () => {
    const text = memoryBlockedText([{ ...blockedSummary, path: '/memories/project/x.md' }]);
    assert.match(text, /仓库记忆的摘要已到 4985\/5000 字/);
  });

  it('多条没记上的只带一句怎么办', () => {
    const text = memoryBlockedText([blockedSummary, { ...blockedSummary, description: '另一条' }]);
    assert.equal(text.match(/新版可重新告诉小黑/g)?.length, 1);
    assert.match(text, /「另一条」/);
  });

  it('没有被拦下的就什么都不加', () => {
    assert.equal(memoryBlockedText([]), '');
    assert.equal(memoryNoticeText({ changes: [create('甲')] }), '记住了：甲');
  });

  it('既有改动又有被拦下的：改动在前', () => {
    assert.match(memoryNoticeText({ changes: [create('甲')], blocked: [blockedSummary] }), /^记住了：甲；没记上：/);
  });

  it('只有被拦下的：整行就是提示', () => {
    assert.match(memoryNoticeText({ changes: [], blocked: [blockedSummary] }), /^没记上：/);
  });

  it('显式改记忆冲突时，时间线提示未修改，不误报成功', () => {
    assert.equal(memoryNoticeText({ changes: [], failure: '原条目已改过；这次没改记忆。' }), '原条目已改过；这次没改记忆。');
  });

  it('改动记在哪个目录：按路径分全局和仓库，同一个不重复列', () => {
    assert.deepEqual(memoryScopes([create('甲')]), ['global']);
    assert.deepEqual(memoryScopes([create('甲'), { ...create('乙'), path: '/memories/project/b.md' }]), ['global', 'project']);
    assert.deepEqual(memoryScopes([create('甲'), { ...create('丙'), path: '/memories/project/c.md' }, { ...create('乙'), path: '/memories/global/d.md' }]), ['global', 'project']);
    assert.deepEqual(memoryScopes([]), []);
    assert.equal(MEMORY_SCOPE_LABELS.global.text, '全局');
    assert.equal(MEMORY_SCOPE_LABELS.project.text, '仓库');
  });
});
