import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applySkill, matchSkills, sameUserText, slashToken } from '../../desktop/renderer/src/skill-menu.ts';
import { hoistSkillMention } from '../skill-mention.ts';
import { toSkillCommand } from '../skill-command.ts';

describe('slashToken', () => {
  const query = (text: string, caret: number) => slashToken(text, caret)?.query ?? null;

  it('光标在开头的 /xxx 里就弹', () => {
    assert.equal(query('/', 1), '');
    assert.equal(query('/la', 3), 'la');
    assert.equal(query('/skill:la', 9), 'la');
    assert.equal(query('/la 后面的话', 2), 'la');
    assert.deepEqual(slashToken('/la 后面的话', 2), { start: 0, end: 3, query: 'la' });
  });

  it('输入一段话之后再打 /，句中和换行后也弹', () => {
    assert.equal(query('帮我 /', 4), '');
    assert.equal(query('帮我 /aa', 6), 'aa');
    assert.equal(query('帮我提交\n/a', 7), 'a');
    assert.equal(query('/aa 提交 /l', 9), 'l');
    assert.deepEqual(slashToken('帮我 /aa 提交', 5), { start: 3, end: 6, query: 'aa' });
  });

  it('写参数时、路径、不在 / 开头的词都不弹', () => {
    assert.equal(query('/aa ', 4), null);
    assert.equal(query('/aa 提交', 6), null);
    assert.equal(query('/Users/me', 9), null);
    assert.equal(query('看看 /Users/me', 12), null);
    assert.equal(query('改 a/b', 5), null);
    assert.equal(query('帮我/aa', 6), null);
    assert.equal(query('帮我 /aa ', 7), null);
    assert.equal(query('', 0), null);
    assert.equal(query('/aa', 0), null);
    assert.equal(query('x /aa', 2), null);
  });
});

describe('matchSkills', () => {
  const skills = [
    { name: 'plan-helper', description: '需求与规划', path: '/skills/plan-helper/SKILL.md' },
    { name: 'doc-approval', description: '文档审批', path: '/skills/doc-approval/SKILL.md' },
    { name: 'alpha-approve', description: '替用户完成审批', path: '/skills/alpha-approve/SKILL.md' },
    { name: 'aa', description: '快速 commit 并 push', path: '/skills/aa/SKILL.md' },
    { name: 'doc-meeting', description: '预约会议走 doc-calendar', path: '/skills/doc-meeting/SKILL.md' },
    { name: 'doc-calendar', description: '日历', path: '/skills/doc-calendar/SKILL.md' },
  ];
  it('名字开头对上的排前面，名字包含的其次', () => {
    assert.deepEqual(matchSkills(skills, 'app').map((s) => s.name), ['alpha-approve', 'doc-approval']);
    assert.deepEqual(matchSkills(skills, 'doc-a').map((s) => s.name), ['doc-approval']);
    assert.deepEqual(matchSkills(skills, 'a').map((s) => s.name).slice(0, 2), ['aa', 'alpha-approve']);
  });
  it('名字对上了就不按说明搜；都对不上才看说明', () => {
    assert.deepEqual(matchSkills(skills, 'doc-ca').map((s) => s.name), ['doc-calendar']);
    assert.deepEqual(matchSkills(skills, '审批').map((s) => s.name), ['alpha-approve', 'doc-approval']);
    assert.deepEqual(matchSkills(skills, '没有这个'), []);
  });
  it('空查询按名字列全部', () => {
    assert.deepEqual(matchSkills(skills, '').map((s) => s.name), [
      'aa',
      'alpha-approve',
      'doc-approval',
      'doc-calendar',
      'doc-meeting',
      'plan-helper',
    ]);
  });
});

describe('applySkill', () => {
  it('开头：换掉 /xxx，保留后面写的话', () => {
    assert.deepEqual(applySkill('/do', 'doc-msg', 3), { text: '/doc-msg ', caret: 9 });
    assert.deepEqual(applySkill('/do 给张三发消息', 'doc-msg', 2), { text: '/doc-msg 给张三发消息', caret: 9 });
    assert.deepEqual(applySkill('/\n第二行', 'aa', 1), { text: '/aa\n第二行', caret: 3 });
  });

  it('句中：就留在原位，前后的字一个不挪', () => {
    assert.deepEqual(applySkill('帮我提交 /a', 'aa', 7), { text: '帮我提交 /aa ', caret: 9 });
    assert.deepEqual(applySkill('帮我 /a 只提交 src', 'aa', 5), { text: '帮我 /aa 只提交 src', caret: 7 });
    assert.deepEqual(applySkill('第一行\n/a', 'aa', 6), { text: '第一行\n/aa ', caret: 8 });
    assert.deepEqual(applySkill('第一行\n/a\n第三行', 'aa', 6), { text: '第一行\n/aa\n第三行', caret: 7 });
  });

  it('句中选完，发送前先躲到开头，Host 展开不受影响', () => {
    const { text } = applySkill('帮我提交 /a', 'aa', 7);
    assert.equal(text, '帮我提交 /aa ');
    assert.equal(toSkillCommand(hoistSkillMention(text.trim(), 'aa'), ['aa']), '/skill:aa 帮我提交');
  });
});

describe('sameUserText', () => {
  it('skill 调用按「/名字 参数」比', () => {
    assert.ok(sameUserText('/aa 只提交 src', { skill: 'aa', text: '只提交 src' }));
    assert.ok(sameUserText('/skill:aa\n只提交 src', { skill: 'aa', text: '只提交 src' }));
    assert.ok(sameUserText('/aa', { skill: 'aa', text: '' }));
    assert.ok(!sameUserText('/aa 别的', { skill: 'aa', text: '只提交 src' }));
    assert.ok(sameUserText('你好', { text: '你好' }));
    assert.ok(!sameUserText('/aa', { text: '/bb' }));
  });

  it('句中留下的 /名字 也能对上 Host 拆好的条目', () => {
    assert.ok(sameUserText('帮我提交 /aa', { skill: 'aa', text: '帮我提交' }));
    assert.ok(sameUserText('第一行\n/aa\n第三行', { skill: 'aa', text: '第一行\n第三行' }));
    assert.ok(!sameUserText('帮我提交 /bb', { skill: 'aa', text: '帮我提交' }));
  });
});
