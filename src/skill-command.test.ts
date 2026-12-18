import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hoistSkillMention, skillInvocation, toSkillCommand, withoutSkillBody } from './skill-command.ts';
import { userItem } from './desktop/views.ts';

const NAMES = ['aa', 'lark-im'];
/** pi 的 _expandSkillCommand 展开出来的样子。 */
const expanded = (name: string, args?: string) =>
  `<skill name="${name}" location="/Users/me/.agents/skills/${name}/SKILL.md">\nReferences are relative to /Users/me/.agents/skills/${name}.\n\n# 正文\n默认不询问\n</skill>${args ? `\n\n${args}` : ''}`;

describe('toSkillCommand', () => {
  it('短写法换成 pi 的 /skill:名字', () => {
    assert.equal(toSkillCommand('/aa', NAMES), '/skill:aa');
    assert.equal(toSkillCommand('/lark-im 给张三发条消息', NAMES), '/skill:lark-im 给张三发条消息');
  });

  it('名字后面是换行也认，换成空格交给 pi', () => {
    assert.equal(toSkillCommand('/aa\n第一行\n第二行', NAMES), '/skill:aa 第一行\n第二行');
    assert.equal(toSkillCommand('/skill:aa\n参数', NAMES), '/skill:aa 参数');
  });

  it('句中的 `/名字` 不动，只有输入框主动选过的才在发送前挪到开头', () => {
    // 粘贴的一段话里写着 `/名字` 不能把整条消息变成 skill 调用。
    assert.equal(toSkillCommand('帮我 /aa 一下', NAMES), '帮我 /aa 一下');
    assert.equal(toSkillCommand('第一行\n/aa\n第三行', NAMES), '第一行\n/aa\n第三行');
    // 输入框选中后先 hoist 成开头写法，到这里只差 `/skill:` 前缀。
    assert.equal(toSkillCommand(hoistSkillMention('帮我 /aa 一下', 'aa'), NAMES), '/skill:aa 帮我 一下');
    assert.equal(toSkillCommand(hoistSkillMention('第一行\n/aa\n第三行', 'aa'), NAMES), '/skill:aa 第一行\n第三行');
  });

  it('不是已加载的 skill 就原样发', () => {
    assert.equal(toSkillCommand('/bb 你好', NAMES), '/bb 你好');
    assert.equal(toSkillCommand('/Users/me/a.ts 看看这个文件', NAMES), '/Users/me/a.ts 看看这个文件');
    assert.equal(toSkillCommand('帮我/aa 一下', NAMES), '帮我/aa 一下');
    assert.equal(toSkillCommand('/aa:x', NAMES), '/aa:x');
    assert.equal(toSkillCommand('/skill:bb', NAMES), '/skill:bb');
  });
});

describe('hoistSkillMention', () => {
  it('把句中的 /名字 摘下放到开头，两边的空格合并，换行结构保留', () => {
    assert.equal(hoistSkillMention('帮我提交 /aa', 'aa'), '/aa 帮我提交');
    assert.equal(hoistSkillMention('帮我 /aa 只提交 src', 'aa'), '/aa 帮我 只提交 src');
    assert.equal(hoistSkillMention('第一行\n/aa\n第三行', 'aa'), '/aa 第一行\n第三行');
    assert.equal(hoistSkillMention('第一行\n/aa', 'aa'), '/aa 第一行');
  });

  it('已经在开头、找不到这个名字、或者只是路径都不动', () => {
    assert.equal(hoistSkillMention('/aa 帮我提交', 'aa'), '/aa 帮我提交');
    assert.equal(hoistSkillMention('帮我 /bb 一下', 'aa'), '帮我 /bb 一下');
    assert.equal(hoistSkillMention('看 /Users/me/a.ts', 'aa'), '看 /Users/me/a.ts');
    assert.equal(hoistSkillMention('帮我/aa 一下', 'aa'), '帮我/aa 一下');
  });
});

describe('skillInvocation', () => {
  it('还原出 skill 名和用户写的话', () => {
    assert.deepEqual(skillInvocation(expanded('aa', '只提交 src')), { skill: 'aa', text: '只提交 src' });
    assert.deepEqual(skillInvocation(expanded('aa')), { skill: 'aa', text: '' });
    assert.equal(skillInvocation('普通消息'), undefined);
  });

  it('标题和记忆只看到 /名字 参数，看不到正文', () => {
    assert.equal(withoutSkillBody(expanded('aa', '只提交 src')), '/aa 只提交 src');
    assert.equal(withoutSkillBody(expanded('aa')), '/aa');
    assert.equal(withoutSkillBody('普通消息'), '普通消息');
  });

  it('时间线条目带 skill 字段，text 不含正文', () => {
    const item = userItem({ role: 'user', content: [{ type: 'text', text: expanded('lark-im', '发消息') }], timestamp: 1 });
    assert.equal(item.skill, 'lark-im');
    assert.equal(item.text, '发消息');
    assert.equal(userItem({ role: 'user', content: '你好', timestamp: 2 }).skill, undefined);
  });
});
