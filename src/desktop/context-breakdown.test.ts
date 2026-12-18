import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { memoryBlock } from '../agent.ts';
import { MEMORY_CONTEXT_ENTRY } from '../memory.ts';
import { contextBreakdown, contextSource, estimateTextTokens } from './context-breakdown.ts';

const memoryText = '全局记忆（/memories/global）：\n- 用 pnpm';
const tool = { name: 'read', description: '读文件', parameters: { type: 'object', properties: {} } };

function system(sections: Record<string, string | null>, toolsAdded = [tool]) {
  return { type: 'message', message: { role: 'system', content: '', sections, toolsAdded, timestamp: 1 } };
}

function reply(input: number) {
  return {
    type: 'message',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: '好' }],
      stopReason: 'stop',
      usage: { input, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: input + 5 },
      timestamp: 3,
    },
  };
}

const preamble = `你是小黑。\n\n${memoryBlock(true, memoryText)}`;
const skills = '<skills>\n<name>cr</name>\n</skills>';
const user = { type: 'message', message: { role: 'user', content: '看看', timestamp: 2 } };
const frozen = { type: 'custom', customType: MEMORY_CONTEXT_ENTRY, data: { text: memoryText } };

describe('estimateTextTokens', () => {
  it('中文一个字一个 token，其余四个字符一个', () => {
    assert.equal(estimateTextTokens('你好abcd'), 3);
    assert.equal(estimateTextTokens(''), 0);
  });
});

describe('contextBreakdown', () => {
  it('还没发过请求时为 null', () => {
    assert.equal(contextBreakdown([frozen, user], true), null);
  });

  it('记忆段从系统提示词里分出来，skill 段单独算', () => {
    const view = contextBreakdown([frozen, system({ preamble, skills })], true);
    assert.ok(view);
    assert.equal(view.memory, estimateTextTokens(memoryBlock(true, memoryText)));
    assert.equal(view.systemPrompt, estimateTextTokens('你是小黑。\n\n'));
    assert.equal(view.skills, estimateTextTokens(skills));
    assert.ok(view.tools > 0);
  });

  it('MCP 工具和 tool_search 单独算，不并进内置工具', () => {
    const mcpTool = { name: 'mcp__gitlab__get_issue', description: '读 issue', parameters: { type: 'object', properties: {} } };
    const search = { name: 'tool_search', description: '搜工具', parameters: { type: 'object', properties: {} } };
    const only = contextBreakdown([frozen, system({ preamble }, [tool])], true);
    const view = contextBreakdown([frozen, system({ preamble }, [tool, mcpTool, search])], true);
    assert.ok(only && view);
    assert.equal(only.mcp, 0);
    assert.equal(view.tools, only.tools);
    assert.equal(view.mcp, estimateTextTokens(JSON.stringify(mcpTool)) + estimateTextTokens(JSON.stringify(search)));
  });

  it('记忆段对不上（比如没有仓库那条规则）就整段算系统提示词', () => {
    const view = contextBreakdown([frozen, system({ preamble })], false);
    assert.equal(view?.memory, 0);
    assert.equal(view?.systemPrompt, estimateTextTokens(preamble));
  });

  it('按第一次回复的实际输入等比校准', () => {
    const raw = contextBreakdown([frozen, system({ preamble, skills }), user], true);
    assert.ok(raw);
    const estimated = raw.systemPrompt + raw.tools + raw.mcp + raw.skills + raw.memory + estimateTextTokens('看看');
    const view = contextBreakdown([frozen, system({ preamble, skills }), user, reply(estimated * 1.5)], true);
    assert.equal(view?.skills, Math.round(raw.skills * 1.5));
    assert.equal(view?.tools, Math.round(raw.tools * 1.5));
  });

  it('校准系数离谱时不校准', () => {
    const raw = contextBreakdown([system({ preamble, skills }), user], true);
    const view = contextBreakdown([system({ preamble, skills }), user, reply(1_000_000)], true);
    assert.deepEqual(view, raw);
  });

  it('后来的 system 消息改了 skill 段、去掉了工具，按回放后的结果算', () => {
    const later = { type: 'message', message: { role: 'system', content: '', sections: { skills: null }, toolsRemoved: [{ name: 'read' }], timestamp: 4 } };
    const view = contextBreakdown([system({ preamble, skills }), user, later], true);
    assert.equal(view?.skills, 0);
    assert.equal(view?.tools, 0);
  });
});

describe('contextSource', () => {
  const branch = [frozen, system({ preamble, skills }), user, reply(100)];

  it('还没发过请求时为 null', () => {
    assert.equal(contextSource([frozen, user], true, 'systemPrompt'), null);
  });

  it('系统提示词去掉记忆段和 skill 段，和分项是同一份切法', () => {
    const source = contextSource(branch, true, 'systemPrompt');
    assert.equal(source?.text, '你是小黑。\n\n');
    assert.equal(source?.filename, 'system-prompt.md');
    assert.equal(source?.truncated, false);
    assert.equal(contextSource(branch, true, 'skills')?.text, skills);
    assert.equal(contextSource(branch, true, 'memory')?.text, memoryBlock(true, memoryText));
  });

  it('记忆段对不上时系统提示词保留整段，记忆为空', () => {
    assert.equal(contextSource([frozen, system({ preamble })], false, 'systemPrompt')?.text, preamble);
    assert.equal(contextSource([frozen, system({ preamble })], false, 'memory')?.text, '');
  });

  it('工具按内置和 MCP 分开给，能当 JSON 解析', () => {
    const mcpTool = { name: 'mcp__gitlab__get_issue', description: '读 issue', parameters: { type: 'object', properties: {} } };
    const search = { name: 'tool_search', description: '搜工具', parameters: { type: 'object', properties: {} } };
    const entries = [frozen, system({ preamble }, [tool, mcpTool, search])];
    const tools = JSON.parse(contextSource(entries, true, 'tools')?.text ?? '[]') as { name: string }[];
    const mcp = JSON.parse(contextSource(entries, true, 'mcp')?.text ?? '[]') as { name: string }[];
    assert.deepEqual(tools.map((item) => item.name), ['read']);
    assert.deepEqual(mcp.map((item) => item.name), ['mcp__gitlab__get_issue', 'tool_search']);
    assert.equal(contextSource(entries, true, 'mcp')?.filename, 'mcp-tools.json');
  });

  it('对话消息按顺序给原文：思考、工具调用、工具结果都在，system 不算', () => {
    const assistant = {
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '想一想' },
          { type: 'text', text: '读一下' },
          { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.ts' } },
        ],
        stopReason: 'toolUse',
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
        timestamp: 4,
      },
    };
    const result = {
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'read',
        content: [{ type: 'text', text: '文件内容' }],
        isError: false,
        timestamp: 5,
      },
    };
    const text = contextSource([frozen, system({ preamble }), user, assistant, result], true, 'messages')?.text ?? '';
    const order = ['## 1 · 用户', '看看', '## 2 · 助手', '<思考>', '想一想', '读一下', '调用工具 read', '"path": "a.ts"', '## 3 · 工具结果（read）', '文件内容'];
    let at = -1;
    for (const piece of order) {
      const next = text.indexOf(piece, at + 1);
      assert.ok(next > at, `「${piece}」没按顺序出现`);
      at = next;
    }
    assert.ok(!text.includes('你是小黑'), 'system 消息不该算进对话消息');
  });

  it('出错的工具结果标出来，图片给占位', () => {
    const failed = {
      type: 'message',
      message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: '报错' }], isError: true, timestamp: 4 },
    };
    const image = {
      type: 'message',
      message: { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', data: '', mimeType: 'image/png' }], timestamp: 5 },
    };
    const text = contextSource([system({ preamble }), failed, image], true, 'messages')?.text ?? '';
    assert.ok(text.includes('## 1 · 工具结果（bash，出错）'));
    assert.ok(text.includes('[图片 image/png]'));
  });
});
