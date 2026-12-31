import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyMention, atToken, matchMentions } from '../../desktop/renderer/src/mention-menu.ts';

const AGENTS = [
  { id: 'xiaohei', name: '小黑', detail: '应用内新开会话，有记忆、浏览器，会话能在侧栏打开；不确定仓库时先判断' },
  { id: 'claude', name: 'Claude Code', detail: '大改动、多文件重构、架构' },
  { id: 'codex', name: 'Codex', detail: '独立实现、第二意见、只读 review' },
];

describe('@ 菜单的触发和补全', () => {
  it('开头或空白后面的 @ 才弹，邮箱不算', () => {
    assert.deepEqual(atToken('@', 1), { start: 0, end: 1, query: '' });
    assert.deepEqual(atToken('@cla', 4), { start: 0, end: 4, query: 'cla' });
    assert.deepEqual(atToken('帮我派给 @claude', 12), { start: 5, end: 12, query: 'claude' });
    assert.equal(atToken('发到 guodong@example.com', 22), null);
    assert.equal(atToken('@Claude Code 修一下', 17), null, '选完在写正文时不弹');
    assert.equal(atToken('a/b@c', 5), null);
    assert.equal(atToken('@', 0), null, '光标在 @ 前面不算');
  });

  it('按名字筛：包含搜索词就留下，空搜索词全列', () => {
    assert.deepEqual(matchMentions(AGENTS, '').map((agent) => agent.id), ['xiaohei', 'claude', 'codex']);
    assert.deepEqual(matchMentions(AGENTS, 'cla').map((agent) => agent.id), ['claude']);
    assert.deepEqual(matchMentions(AGENTS, 'CLAUDE').map((agent) => agent.id), ['claude']);
    assert.deepEqual(matchMentions(AGENTS, 'codex').map((agent) => agent.id), ['codex']);
    assert.deepEqual(matchMentions(AGENTS, 'zzz'), []);
  });

  it('选中后替换光标处的 @xxx，名字后面补一个空格，光标落在名字后面', () => {
    assert.deepEqual(applyMention('@claude 修一下', 'Claude Code', 7), {
      text: '@Claude Code 修一下',
      caret: 13,
    });
    assert.deepEqual(applyMention('派给 @cl', 'Claude Code', 6), {
      text: '派给 @Claude Code ',
      caret: 16,
    });
    // 后面已经有空格就跳过去，停在名字后
    assert.deepEqual(applyMention('@cla 修一下', 'Claude Code', 4), {
      text: '@Claude Code 修一下',
      caret: 13,
    });
  });
});
