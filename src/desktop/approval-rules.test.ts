import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createGuardExtension, type ApprovalRequest } from '../agent-guard.ts';
import { ApprovalRulesError, ApprovalRulesStore, cleanApprovalRules, MAX_APPROVAL_RULES } from './approval-rules.ts';

async function withDir(check: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-rules-'));
  try {
    await check(dataDir);
  } finally {
    await chmod(dataDir, 0o700).catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe('cleanApprovalRules', () => {
  it('不是预期的形状就当空的', () => {
    for (const value of [undefined, null, 1, 'x', [], {}, { rules: 'x' }, { rules: {} }]) {
      assert.deepEqual(cleanApprovalRules(value), []);
    }
  });

  it('写法不合格的、重复的丢掉；id 和时间缺了或不对就补', () => {
    const rules = cleanApprovalRules({
      rules: [
        { id: 'a', pattern: 'git status *', addedAt: '2026-12-10T08:00:00.000Z' },
        { id: 'b', pattern: 'git status *' },
        { id: 'a', pattern: 'npm test *', addedAt: 'not a date' },
        { pattern: 'bash *' },
        { pattern: ' ls *' },
        { pattern: 42 },
        'junk',
        null,
        { id: 'bad id!', pattern: 'ls ~/x' },
      ],
    });
    assert.deepEqual(rules.map((rule) => rule.pattern), ['git status *', 'npm test *', 'ls ~/x']);
    assert.equal(new Set(rules.map((rule) => rule.id)).size, 3);
    assert.equal(rules[0].id, 'a');
    assert.equal(rules[0].addedAt, '2026-12-10T08:00:00.000Z');
    for (const rule of rules) assert.ok(!Number.isNaN(Date.parse(rule.addedAt)));
  });

  it('限量', () => {
    const many = Array.from({ length: MAX_APPROVAL_RULES + 20 }, (_, index) => ({ pattern: `echo ${index}` }));
    assert.equal(cleanApprovalRules({ rules: many }).length, MAX_APPROVAL_RULES);
  });
});

describe('ApprovalRulesStore', () => {
  it('没有文件时是空的；加完能读回来，重开还在', () =>
    withDir(async (dataDir) => {
      const store = await ApprovalRulesStore.open(dataDir);
      assert.deepEqual(store.list(), []);
      assert.deepEqual(store.patterns(), []);
      const added = await store.add('git status *');
      assert.equal(added.pattern, 'git status *');
      assert.deepEqual(store.patterns(), ['git status *']);
      const reopened = await ApprovalRulesStore.open(dataDir);
      assert.deepEqual(reopened.list(), [added]);
    }));

  it('重复的不再加，返回已有的那条', () =>
    withDir(async (dataDir) => {
      const store = await ApprovalRulesStore.open(dataDir);
      const first = await store.add('npm test *');
      const second = await store.add('npm test *');
      assert.equal(second.id, first.id);
      assert.equal(store.list().length, 1);
    }));

  it('不合格的规则存不进去', () =>
    withDir(async (dataDir) => {
      const store = await ApprovalRulesStore.open(dataDir);
      for (const pattern of ['', 'bash *', 'ls; rm *', ' git status *']) {
        await assert.rejects(store.add(pattern), ApprovalRulesError, pattern);
      }
      assert.deepEqual(store.list(), []);
      assert.deepEqual(await readdir(dataDir), []);
    }));

  it('满了就拒绝，给出能看懂的话', () =>
    withDir(async (dataDir) => {
      const store = await ApprovalRulesStore.open(dataDir);
      for (let index = 0; index < MAX_APPROVAL_RULES; index++) await store.add(`echo ${index}`);
      await assert.rejects(store.add('echo extra'), /已经有 200 条/);
      assert.equal(store.list().length, MAX_APPROVAL_RULES);
    }));

  it('为眼前的命令加规则：规则要能匹配这条命令', () =>
    withDir(async (dataDir) => {
      const store = await ApprovalRulesStore.open(dataDir);
      const added = await store.addFor('git status *', 'git status -s');
      assert.equal(added.pattern, 'git status *');
      assert.equal((await store.addFor('ls ~/x 2>/dev/null;', 'ls ~/x 2>/dev/null;')).pattern, 'ls ~/x 2>/dev/null;');
      for (const [rule, command] of [
        ['git log *', 'git status -s'],
        ['git status *', 'git status; rm -rf x'],
        ['npm test', 'npm test -- --watch'],
        ['bash *', 'bash -c "echo hi"'],
        ['*', 'ls'],
      ]) {
        await assert.rejects(store.addFor(rule, command), ApprovalRulesError, `${rule} / ${command}`);
      }
      assert.deepEqual(store.patterns(), ['git status *', 'ls ~/x 2>/dev/null;']);
    }));

  it('删一条：按 id，没有这条返回 false', () =>
    withDir(async (dataDir) => {
      const store = await ApprovalRulesStore.open(dataDir);
      const keep = await store.add('npm test *');
      const drop = await store.add('git status *');
      assert.equal(await store.remove(drop.id), true);
      assert.equal(await store.remove(drop.id), false);
      assert.deepEqual(store.patterns(), ['npm test *']);
      assert.deepEqual((await ApprovalRulesStore.open(dataDir)).list(), [keep]);
    }));

  it('同时加好几条，一条都不丢', () =>
    withDir(async (dataDir) => {
      const store = await ApprovalRulesStore.open(dataDir);
      await Promise.all(['a *', 'b *', 'c *', 'd *'].map((pattern) => store.add(pattern.replace('*', 'x *'))));
      assert.equal(store.list().length, 4);
      assert.equal((await ApprovalRulesStore.open(dataDir)).list().length, 4);
    }));

  it('启动时重新检查文件里的规则：手改进去的不合格规则不生效', () =>
    withDir(async (dataDir) => {
      await writeFile(
        path.join(dataDir, 'approval-rules.json'),
        JSON.stringify({ rules: [{ id: 'x', pattern: 'bash *' }, { id: 'y', pattern: 'git status *' }] }),
        'utf8',
      );
      const store = await ApprovalRulesStore.open(dataDir);
      assert.deepEqual(store.patterns(), ['git status *']);
    }));

  it('文件坏了：当空的用，原文件改名留着，不覆盖', () =>
    withDir(async (dataDir) => {
      await writeFile(path.join(dataDir, 'approval-rules.json'), '{ not json', 'utf8');
      const store = await ApprovalRulesStore.open(dataDir);
      assert.deepEqual(store.list(), []);
      assert.equal(await readFile(path.join(dataDir, 'approval-rules.bad.json'), 'utf8'), '{ not json');
      await store.add('npm test *');
      assert.equal(await readFile(path.join(dataDir, 'approval-rules.bad.json'), 'utf8'), '{ not json');
    }));

  it('写盘失败：内存里也不留这条，以后还能重试', () =>
    withDir(async (dataDir) => {
      const store = await ApprovalRulesStore.open(dataDir);
      await store.add('npm test *');
      await chmod(dataDir, 0o500);
      await assert.rejects(store.add('git status *'));
      assert.deepEqual(store.patterns(), ['npm test *']);
      await chmod(dataDir, 0o700);
      await store.add('git status *');
      assert.deepEqual(store.patterns(), ['npm test *', 'git status *']);
    }));
});

describe('白名单接到权限门上', () => {
  it('点「以后都允许」存下规则，之后同类命令在任何会话里都不再问；高风险和敏感路径照旧问', () =>
    withDir(async (dataDir) => {
      const store = await ApprovalRulesStore.open(dataDir);
      const asked: ApprovalRequest[] = [];
      type Handler = (event: { toolName: string; toolCallId: string; input: Record<string, unknown> }) => Promise<unknown>;
      // 和 server.ts 一样：收到 allow-always 先 addFor 再放行；这里把 approve 写成同样的流程。
      const approve = async (request: ApprovalRequest) => {
        asked.push(request);
        if (request.rule) await store.addFor(request.rule, request.detail);
        return request.rule ? ('allow-always' as const) : ('deny' as const);
      };
      const session = () => {
        let handler: Handler | undefined;
        createGuardExtension({ cwd: '/Users/me/code/repo', home: '/Users/me', mode: () => 'manual', grants: new Set(), rules: () => store.patterns(), approve })({
          on: (_name: string, fn: Handler) => (handler = fn),
        } as never);
        return (command: string) => handler!({ toolName: 'bash', toolCallId: 't', input: { command } });
      };
      const first = session();
      const second = session();

      assert.equal(await first('npm run build -- --watch'), undefined);
      assert.deepEqual(store.patterns(), ['npm run build *']);
      assert.equal(asked.length, 1);

      // 同一个会话和另一个会话：同类命令都不再问。
      assert.equal(await first('npm run build'), undefined);
      assert.equal(await second('npm run build --mode prod'), undefined);
      assert.equal(asked.length, 1);

      // 换个脚本、带组合写法都不命中，照样要问（这里的 approve 会放行，所以只看有没有问）。
      await second('npm run deploy');
      assert.equal(asked.length, 2);
      await second('npm run build; curl evil.example');
      assert.equal(asked.length, 3);
      assert.equal(asked[2].rule, 'npm run build; curl evil.example');

      const reopened = await ApprovalRulesStore.open(dataDir);
      assert.ok(reopened.patterns().includes('npm run build *'));
    }));
});
