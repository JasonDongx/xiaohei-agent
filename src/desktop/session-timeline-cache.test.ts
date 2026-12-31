import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Message } from '@earendil-works/pi-ai';
import { openChatSession } from './chat-sessions.ts';
import { SessionTimelineCache } from './session-timeline-cache.ts';

function user(text: string, timestamp: number): Message {
  return { role: 'user', content: text, timestamp };
}

async function withDir(check: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), 'xiaohei-timeline-cache-')));
  try {
    await check(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe('SessionTimelineCache', () => {
  it('文件没变就复用上次解析的条目，文件追加后重新解析', () =>
    withDir(async (dataDir) => {
      const manager = await openChatSession(dataDir, 'session-a', dataDir);
      manager.appendMessage(user('第一问', 1));
      const cache = new SessionTimelineCache(dataDir);
      const first = await cache.read('session-a', dataDir);
      assert.equal(first.length, 1);
      const second = await cache.read('session-a', dataDir);
      assert.strictEqual(second, first, '文件没变就复用同一份解析结果');

      manager.appendMessage(user('第二问', 2));
      const third = await cache.read('session-a', dataDir);
      assert.equal(third.length, 2);
      assert.notStrictEqual(third, first);
    }));

  it('同一份文件并发读只解析一次（切会话时对话和右栏上下文会一起拉）', () =>
    withDir(async (dataDir) => {
      const manager = await openChatSession(dataDir, 'session-a', dataDir);
      manager.appendMessage(user('你好', 1));
      const cache = new SessionTimelineCache(dataDir);
      const [first, second] = await Promise.all([cache.read('session-a', dataDir), cache.read('session-a', dataDir)]);
      assert.strictEqual(second, first, '两个请求拿到同一份解析结果');
    }));

  it('按最近最少使用淘汰：超过上限后最久没打开的会话要重新解析', () =>
    withDir(async (dataDir) => {
      for (const id of ['session-a', 'session-b', 'session-c']) {
        const manager = await openChatSession(dataDir, id, dataDir);
        manager.appendMessage(user(id, 1));
      }
      const cache = new SessionTimelineCache(dataDir, 2);
      const a1 = await cache.read('session-a', dataDir);
      const b1 = await cache.read('session-b', dataDir);
      // 再读一次 a，a 变成最近用过，后面淘汰的是 b。
      const a2 = await cache.read('session-a', dataDir);
      assert.strictEqual(a2, a1);
      const c1 = await cache.read('session-c', dataDir);
      assert.notStrictEqual(c1, a1);
      assert.strictEqual(await cache.read('session-a', dataDir), a1, 'a 还在（最近用过）');
      assert.notStrictEqual(await cache.read('session-b', dataDir), b1, 'b 被挤掉了');
    }));

  it('forget 清掉会话缓存；没有记录文件的新会话照常读空对话', () =>
    withDir(async (dataDir) => {
      const manager = await openChatSession(dataDir, 'session-a', dataDir);
      manager.appendMessage(user('你好', 1));
      const cache = new SessionTimelineCache(dataDir);
      const first = await cache.read('session-a', dataDir);
      cache.forget('session-a');
      const again = await cache.read('session-a', dataDir);
      assert.notStrictEqual(again, first);
      assert.equal(again.length, 1);

      const fresh = await cache.read('session-new', dataDir);
      assert.deepEqual(fresh, []);
    }));

  it('右栏上下文分项走同一份缓存：空会话是 null，追加记录后跟着失效', () =>
    withDir(async (dataDir) => {
      const manager = await openChatSession(dataDir, 'session-a', dataDir);
      manager.appendMessage(user('你好', 1));
      const cache = new SessionTimelineCache(dataDir);
      assert.equal(await cache.breakdown('session-a', dataDir, true), null);
      assert.equal(await cache.breakdown('session-a', dataDir, false), null);
      manager.appendMessage(user('再问一句', 2));
      assert.equal((await cache.read('session-a', dataDir)).length, 2);
    }));
});
