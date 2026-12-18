import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { piSessionsDir } from './chat-sessions.ts';
import { SessionQuestionIndex } from './session-search.ts';

const header = JSON.stringify({ type: 'session', id: 's1', timestamp: '2026-12-14T00:00:00.000Z' });

/** 会话记录里的一行。content 直接给字符串，够让 userText 取出来了。 */
function line(role: 'user' | 'assistant', content: string, timestamp = 1): string {
  return JSON.stringify({ type: 'message', id: `m${timestamp}`, message: { role, content, timestamp } });
}

/** pi 的 _expandSkillCommand 展开出来的样子。 */
const expanded = (name: string, args?: string) =>
  `<skill name="${name}" location="/Users/me/.agents/skills/${name}/SKILL.md">\nReferences are relative to /Users/me/.agents/skills/${name}.\n\n# 正文\n这里的词不该被搜到\n</skill>${args ? `\n\n${args}` : ''}`;

async function withIndex(
  files: Record<string, string[]>,
  check: (index: SessionQuestionIndex, dataDir: string) => Promise<void>,
): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-search-'));
  try {
    await mkdir(piSessionsDir(dataDir), { recursive: true });
    for (const [id, lines] of Object.entries(files)) {
      await writeFile(path.join(piSessionsDir(dataDir), `${id}.jsonl`), [header, ...lines].join('\n'));
    }
    await check(new SessionQuestionIndex(dataDir), dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe('SessionQuestionIndex', () => {
  it('在用户提问里找，带命中条数和那句话的片段（取最近一次）', async () => {
    await withIndex(
      {
        s1: [line('user', '侧栏搜索能不能也搜提问记录', 1), line('assistant', '可以', 2), line('user', '再搜一下侧栏', 3)],
        s2: [line('user', '把对话框放宽一点', 1)],
      },
      async (index) => {
        const hits = await index.search('侧栏');
        assert.equal(hits.length, 1);
        assert.equal(hits[0].sessionId, 's1');
        assert.equal(hits[0].count, 2);
        assert.equal(hits[0].snippet, '再搜一下侧栏');
      },
    );
  });

  it('只看提问：回复和工具来的内容不算', async () => {
    await withIndex({ s1: [line('user', '早上好', 1), line('assistant', '侧栏搜索改好了', 2)] }, async (index) => {
      assert.deepEqual(await index.search('侧栏'), []);
    });
  });

  it('不区分大小写', async () => {
    await withIndex({ s1: [line('user', 'Fix the Search bar', 1)] }, async (index) => {
      assert.equal((await index.search('search')).length, 1);
    });
  });

  it('skill 展开的消息搜 /名字 和用户写的话，不搜 SKILL.md 正文', async () => {
    await withIndex({ s1: [line('user', expanded('aa', '只提交 src'), 1)] }, async (index) => {
      assert.equal((await index.search('aa')).length, 1);
      assert.equal((await index.search('只提交')).length, 1);
      assert.deepEqual(await index.search('这里的词'), []);
    });
  });

  it('长提问只截命中的上下文，两边带省略号', async () => {
    const text = `${'前'.repeat(100)}关键词${'后'.repeat(100)}`;
    await withIndex({ s1: [line('user', text, 1)] }, async (index) => {
      const [hit] = await index.search('关键词');
      assert.ok(hit);
      assert.ok(hit.snippet.startsWith('…'));
      assert.ok(hit.snippet.endsWith('…'));
      assert.ok(hit.snippet.includes('关键词'));
      assert.ok(hit.snippet.length <= 84);
    });
  });

  it('坏行、半行跳过，不影响别的提问', async () => {
    await withIndex({ s1: [line('user', '要搜的话', 1), '{"type":"message", 半行', '', '坏掉的一行'] }, async (index) => {
      assert.equal((await index.search('要搜')).length, 1);
    });
  });

  it('空搜索词返回空', async () => {
    await withIndex({ s1: [line('user', '随便什么', 1)] }, async (index) => {
      assert.deepEqual(await index.search('   '), []);
    });
  });

  it('会话改了之后下一搜就能看到新提问，删掉后不再出现', async () => {
    await withIndex({ s1: [line('user', '苹果', 1)] }, async (index, dataDir) => {
      assert.deepEqual(await index.search('香蕉'), []);
      const file = path.join(piSessionsDir(dataDir), 's1.jsonl');
      await writeFile(file, [header, line('user', '苹果', 1), line('user', '想买香蕉', 2)].join('\n'));
      assert.equal((await index.search('香蕉')).length, 1);
      await unlink(file);
      assert.deepEqual(await index.search('苹果'), []);
    });
  });

  it('没有会话目录时当没命中，不报错', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-search-'));
    try {
      assert.deepEqual(await new SessionQuestionIndex(dataDir).search('任何词'), []);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
