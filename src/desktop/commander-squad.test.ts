import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_DISPATCH_MODELS,
  addSquadMember,
  countOfKind,
  DEFAULT_COMMANDER_SQUAD,
  dispatchModelOf,
  isDispatchModel,
  MAX_PER_KIND,
  MAX_SQUAD,
  memberIdOf,
  memberNameOf,
  membersOfKind,
  normalizeCommanderModels,
  normalizeSquad,
  parseMemberId,
  pickIdleMember,
  removeSquadMember,
  squadMembers,
  squadOf,
  squadSize,
} from './commander-squad.ts';
import type { CommanderTaskView } from './protocol.ts';

function task(patch: Partial<CommanderTaskView>): CommanderTaskView {
  return {
    id: 'task-1',
    title: 't',
    goal: 'g',
    agent: 'xiaohei',
    workspaceId: null,
    status: 'running',
    permission: 'auto',
    worktree: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    events: [],
    ...patch,
  };
}

describe('指挥官队伍（commander-squad）', () => {
  it('默认队伍是三类各 1 人', () => {
    assert.deepEqual([...DEFAULT_COMMANDER_SQUAD], ['xiaohei-1', 'claude-1', 'codex-1']);
    assert.deepEqual(squadOf(undefined), ['xiaohei-1', 'claude-1', 'codex-1']);
    assert.equal(squadSize(DEFAULT_COMMANDER_SQUAD), 3);
    for (const kind of ['xiaohei', 'claude', 'codex'] as const) {
      assert.equal(countOfKind(DEFAULT_COMMANDER_SQUAD, kind), 1);
    }
  });

  it('成员 id 解析：<角色>-<1..4>，别的都不合法', () => {
    assert.deepEqual(parseMemberId('xiaohei-2'), { id: 'xiaohei-2', kind: 'xiaohei', index: 2 });
    assert.deepEqual(parseMemberId(' CLX-1 '), null);
    assert.equal(parseMemberId('xiaohei-0'), null);
    assert.equal(parseMemberId('xiaohei-5'), null);
    assert.equal(parseMemberId('nobody-1'), null);
    assert.equal(parseMemberId('xiaohei'), null);
    assert.equal(memberIdOf('claude', 3), 'claude-3');
  });

  it('normalizeSquad：按角色和序号排好；非法、超员、空队都返回 null', () => {
    assert.deepEqual(normalizeSquad(['codex-1', 'xiaohei-2', 'xiaohei-1', 'claude-1']), [
      'xiaohei-1',
      'xiaohei-2',
      'claude-1',
      'codex-1',
    ]);
    // 重复的宽容去重
    assert.deepEqual(normalizeSquad(['xiaohei-1', 'xiaohei-1']), ['xiaohei-1']);
    // 空队不合法
    assert.equal(normalizeSquad([]), null);
    // 某类超过 4 人
    assert.equal(normalizeSquad(['xiaohei-1', 'xiaohei-2', 'xiaohei-3', 'xiaohei-4', 'xiaohei-5']), null);
    // 不认识的成员
    assert.equal(normalizeSquad(['xiaohei-9']), null);
    assert.equal(normalizeSquad(['nobody-1']), null);
    assert.equal(normalizeSquad('xiaohei-1'), null);
    assert.equal(normalizeSquad([1]), null);
    // 满编 12 人合法
    const full = ['xiaohei', 'claude', 'codex'].flatMap((kind) =>
      Array.from({ length: MAX_PER_KIND }, (_, index) => `${kind}-${index + 1}`),
    );
    assert.equal(full.length, MAX_SQUAD);
    assert.equal(normalizeSquad(full)?.length, 12);
  });

  it('squadOf：没配置或配置坏了都回默认三人', () => {
    assert.deepEqual(squadOf(['xiaohei-1', 'xiaohei-2']), ['xiaohei-1', 'xiaohei-2']);
    assert.deepEqual(squadOf([]), ['xiaohei-1', 'claude-1', 'codex-1']);
    assert.deepEqual(squadOf(['bad']), ['xiaohei-1', 'claude-1', 'codex-1']);
  });

  it('显示名：该类只有 1 人用原名，2 人及以上带序号', () => {
    const single = squadMembers(['xiaohei-1', 'claude-1']);
    assert.deepEqual(
      single.map((member) => member.name),
      ['小黑', 'Claude Code'],
    );
    const multi = squadMembers(['xiaohei-2', 'xiaohei-1', 'claude-1']);
    assert.deepEqual(
      multi.map((member) => `${member.id}=${member.name}`),
      ['xiaohei-1=小黑 1', 'xiaohei-2=小黑 2', 'claude-1=Claude Code'],
    );
    assert.equal(memberNameOf(['xiaohei-1', 'xiaohei-2'], 'xiaohei-2'), '小黑 2');
    assert.equal(memberNameOf(['xiaohei-1'], 'claude-1'), undefined);
    assert.deepEqual(membersOfKind(['xiaohei-2', 'xiaohei-1', 'claude-1'], 'xiaohei'), ['xiaohei-1', 'xiaohei-2']);
  });

  it('加人补最小空号，每类封顶 4 人、全队封顶 12 人', () => {
    let squad = ['xiaohei-1', 'xiaohei-3'];
    squad = addSquadMember(squad, 'xiaohei');
    assert.deepEqual(squad, ['xiaohei-1', 'xiaohei-2', 'xiaohei-3']);
    squad = addSquadMember(squad, 'xiaohei');
    assert.equal(countOfKind(squad, 'xiaohei'), 4);
    // 已经 4 人：再加不变
    assert.deepEqual(addSquadMember(squad, 'xiaohei'), squad);
    // 加到满编 12
    const full = ['xiaohei', 'claude', 'codex'].flatMap((kind) =>
      Array.from({ length: 4 }, (_, index) => `${kind}-${index + 1}`),
    );
    assert.deepEqual(addSquadMember(full, 'xiaohei'), full);
  });

  it('减人默认去该类序号最大的，也可以指定成员', () => {
    const squad = ['xiaohei-1', 'xiaohei-2', 'xiaohei-3', 'claude-1'];
    assert.deepEqual(removeSquadMember(squad, 'xiaohei'), ['xiaohei-1', 'xiaohei-2', 'claude-1']);
    assert.deepEqual(removeSquadMember(squad, 'xiaohei', 'xiaohei-2'), ['xiaohei-1', 'xiaohei-3', 'claude-1']);
    // 没有该类成员：原样
    assert.deepEqual(removeSquadMember(['xiaohei-1'], 'claude'), ['xiaohei-1']);
  });

  it('pickIdleMember：挑该类活跃任务最少的，并列取序号最小的', () => {
    const squad = ['xiaohei-1', 'xiaohei-2', 'claude-1'];
    const active = [
      task({ id: 'a', agent: 'xiaohei', memberId: 'xiaohei-1', status: 'running' }),
      task({ id: 'b', agent: 'xiaohei', memberId: 'xiaohei-2', status: 'done' }),
    ];
    assert.equal(pickIdleMember('xiaohei', squad, active), 'xiaohei-2');
    // 都空着：取 1 号
    assert.equal(pickIdleMember('xiaohei', squad, []), 'xiaohei-1');
    // 两个都忙一样多：并列取序号小的
    const both = [
      task({ id: 'a', agent: 'xiaohei', memberId: 'xiaohei-1', status: 'running' }),
      task({ id: 'b', agent: 'xiaohei', memberId: 'xiaohei-2', status: 'queued' }),
    ];
    assert.equal(pickIdleMember('xiaohei', squad, both), 'xiaohei-1');
    // 一类都没入队：undefined
    assert.equal(pickIdleMember('codex', squad, []), undefined);
  });
});

describe('派单模型配置（commander-squad 里的模型部分）', () => {
  it('三个角色默认都是 auto（按 1M 上下文写），各用各的写法', () => {
    assert.deepEqual(DEFAULT_DISPATCH_MODELS, {
      xiaohei: 'magpie/auto/deepseek-v4.1-flash',
      claude: 'claude-auto[1m]',
      codex: 'auto(free)[1M]',
    });
    for (const kind of ['xiaohei', 'claude', 'codex'] as const) {
      assert.equal(dispatchModelOf(undefined, kind), DEFAULT_DISPATCH_MODELS[kind]);
    }
  });

  it('normalizeCommanderModels：只留改过的角色，和默认一样的值不存，空值跳过', () => {
    assert.deepEqual(normalizeCommanderModels(undefined), {});
    assert.deepEqual(normalizeCommanderModels({}), {});
    assert.deepEqual(normalizeCommanderModels({ codex: ' MiniMax-M3[1M] ', claude: '', xiaohei: null }), {
      codex: 'MiniMax-M3[1M]',
    });
    // 写成默认值等于没改
    assert.deepEqual(normalizeCommanderModels({ codex: 'auto(free)[1M]' }), {});
    // 不认识的键忽略
    assert.deepEqual(normalizeCommanderModels({ nobody: 'x', codex: 'DeepSeek-V4.1-Flash' }), {
      codex: 'DeepSeek-V4.1-Flash',
    });
  });

  it('normalizeCommanderModels：不是对象、带空白 / 怪字符、太长的模型名返回 null', () => {
    assert.equal(normalizeCommanderModels('auto'), null);
    assert.equal(normalizeCommanderModels(['auto']), null);
    assert.equal(normalizeCommanderModels({ codex: 'auto free' }), null);
    assert.equal(normalizeCommanderModels({ codex: 'auto;rm -rf' }), null);
    assert.equal(normalizeCommanderModels({ codex: 42 }), null);
    assert.equal(normalizeCommanderModels({ codex: 'x'.repeat(101) }), null);
    assert.equal(isDispatchModel('auto（免费）'), false);
  });

  it('dispatchModelOf：配了用配的，没配或存的坏了回落默认 auto', () => {
    assert.equal(dispatchModelOf({ codex: 'MiniMax-M3[1M]' }, 'codex'), 'MiniMax-M3[1M]');
    assert.equal(dispatchModelOf({ codex: 'MiniMax-M3[1M]' }, 'claude'), DEFAULT_DISPATCH_MODELS.claude);
    assert.equal(dispatchModelOf({ claude: 'bad model' }, 'claude'), DEFAULT_DISPATCH_MODELS.claude);
  });
});
