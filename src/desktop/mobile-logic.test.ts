import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  canSend,
  cleanPairingCode,
  formatBytes,
  guessDeviceName,
  approvalModeLabel,
  homeSections,
  isNetworkError,
  mergeLatest,
  pairingCodeFromHash,
  RECENT_LIMIT,
  relativeTime,
  ruleMeaning,
  scopeName,
  visibleOnPhone,
} from '../../desktop/renderer/src/mobile/logic.ts';
import type { SessionView, TimelineItem } from './protocol.ts';

function session(id: string, patch: Partial<SessionView> = {}): SessionView {
  return {
    id,
    workspaceId: null,
    title: `会话 ${id}`,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-02T00:00:00Z',
    ...patch,
  };
}

describe('visibleOnPhone', () => {
  it('归档的不显示；没用过的空会话不显示，除非正在跑', () => {
    assert.equal(visibleOnPhone(session('a')), true);
    assert.equal(visibleOnPhone(session('a', { archivedAt: '2026-12-03T00:00:00Z' })), false);
    const unused = { title: '新会话', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' };
    assert.equal(visibleOnPhone(session('a', unused)), false);
    assert.equal(visibleOnPhone(session('a', { ...unused, activeRun: { runId: 'r', startedAt: '2026-12-01T00:00:00Z' } })), true);
    // 归档的即使在跑也不显示：归档本来就不允许对运行中的会话做。
    assert.equal(visibleOnPhone(session('a', { archivedAt: '2026-12-03T00:00:00Z' })), false);
  });

  it('定时任务的运行记录不显示；用户接管之后显示', () => {
    const meta = { taskId: 't1', title: '每天看一眼' } as never;
    assert.equal(visibleOnPhone(session('a', { schedule: meta })), false);
    assert.equal(visibleOnPhone(session('a', { schedule: { ...(meta as object), takenOver: true } as never })), true);
  });
});

describe('homeSections', () => {
  it('在等确认的、在跑的、最近的各归各的组，互不重复', () => {
    const sections = homeSections([
      session('idle', { updatedAt: '2026-12-05T00:00:00Z' }),
      session('run', { activeRun: { runId: 'r1', startedAt: '2026-12-06T00:00:00Z' } }),
      session('wait', { activeRun: { runId: 'r2', startedAt: '2026-12-06T00:00:00Z', waiting: { count: 1, title: '执行命令' } } }),
    ]);
    assert.deepEqual(sections.waiting.map((item) => item.id), ['wait']);
    assert.deepEqual(sections.running.map((item) => item.id), ['run']);
    assert.deepEqual(sections.recent.map((item) => item.id), ['idle']);
  });

  it('最近：置顶的先，其余按更新时间从新到旧', () => {
    const sections = homeSections([
      session('old', { updatedAt: '2026-12-01T00:00:00Z' }),
      session('new', { updatedAt: '2026-12-09T00:00:00Z' }),
      session('pin', { updatedAt: '2026-12-02T00:00:00Z', pinnedAt: '2026-12-02T00:00:00Z' }),
    ]);
    assert.deepEqual(sections.recent.map((item) => item.id), ['pin', 'new', 'old']);
  });

  it('最近只列有限条', () => {
    const many = Array.from({ length: RECENT_LIMIT + 10 }, (_, index) =>
      session(`s${index}`, { updatedAt: `2026-12-02T00:${String(index % 60).padStart(2, '0')}:00Z` }),
    );
    assert.equal(homeSections(many).recent.length, RECENT_LIMIT);
  });

  it('空列表也能用', () => {
    assert.deepEqual(homeSections([]), { waiting: [], running: [], recent: [] });
  });
});

describe('relativeTime', () => {
  const now = new Date('2026-12-10T12:00:00');
  it('刚刚、几分钟前、几小时前', () => {
    assert.equal(relativeTime('2026-12-10T11:59:40', now), '刚刚');
    assert.equal(relativeTime('2026-12-10T11:55:00', now), '5 分钟前');
    assert.equal(relativeTime('2026-12-10T09:00:00', now), '3 小时前');
  });
  it('跨天按日历算：昨天、几天前、日期、带年份', () => {
    assert.equal(relativeTime('2026-12-09T23:00:00', now), '13 小时前', '不满 24 小时按小时说');
    assert.equal(relativeTime('2026-12-09T08:00:00', now), '昨天');
    assert.equal(relativeTime('2026-12-07T08:00:00', now), '3 天前');
    assert.equal(relativeTime('2026-11-20T08:00:00', now), '11月20日');
    assert.equal(relativeTime('2025-11-20T08:00:00', now), '2025年11月20日');
  });
  it('时间格式不对或在未来：不崩', () => {
    assert.equal(relativeTime('不是时间', now), '');
    assert.equal(relativeTime('2026-12-10T12:30:00', now), '刚刚');
  });
});

describe('配对码', () => {
  it('cleanPairingCode：大小写、空格、连字符都不用在意，最多 8 位', () => {
    assert.equal(cleanPairingCode('abcd-efgh'), 'ABCDEFGH');
    assert.equal(cleanPairingCode(' ab cd ef gh '), 'ABCDEFGH');
    assert.equal(cleanPairingCode('ABCDEFGHJKL'), 'ABCDEFGH');
    assert.equal(cleanPairingCode('!!!'), '');
  });

  it('pairingCodeFromHash：从 #pair= 取，不像配对码的当没有', () => {
    assert.equal(pairingCodeFromHash('#pair=ABCDEFGH'), 'ABCDEFGH');
    assert.equal(pairingCodeFromHash('#pair=abcd-efgh'), 'ABCDEFGH');
    assert.equal(pairingCodeFromHash('#pair=ABCDEFGH&x=1'), 'ABCDEFGH');
    assert.equal(pairingCodeFromHash('#pair=ABC'), '');
    assert.equal(pairingCodeFromHash('#/s/abc'), '');
    assert.equal(pairingCodeFromHash(''), '');
  });
});

describe('其它小函数', () => {
  it('guessDeviceName 只分系统', () => {
    assert.equal(guessDeviceName('Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36'), 'Android 手机');
    assert.equal(guessDeviceName('Mozilla/5.0 (Linux; Android 14; Pad) Chrome/140 Safari/537.36'), 'Android 平板');
    assert.equal(guessDeviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)'), 'iPhone');
    assert.equal(guessDeviceName('curl/8'), '手机');
  });

  it('scopeName：自由对话、仓库名、找不到的仓库', () => {
    const workspaces = [{ id: 'w1', name: 'my-agent' }];
    assert.equal(scopeName({ workspaceId: null }, workspaces), '自由对话');
    assert.equal(scopeName({ workspaceId: 'w1' }, workspaces), 'my-agent');
    assert.equal(scopeName({ workspaceId: 'gone' }, workspaces), '仓库');
  });

  it('canSend：有字或有图才能发，只有空白不行', () => {
    assert.equal(canSend('', 0), false);
    assert.equal(canSend('  \n ', 0), false);
    assert.equal(canSend('你好', 0), true);
    assert.equal(canSend('', 1), true);
  });

  it('isNetworkError 只认 fetch 的网络错误，不认服务端回的错', () => {
    assert.equal(isNetworkError(new TypeError('fetch failed')), true);
    assert.equal(isNetworkError(new Error('这台设备还没配对')), false);
  });
});

import {
  applyFontStep,
  DEFAULT_FONT_STEP,
  FONT_STEPS,
  fontStep,
  readFontStep,
  saveFontStep,
} from '../../desktop/renderer/src/mobile/font-scale.ts';
import { modelChoices, modelLabel, providerLabel, splitModelRef } from '../../desktop/renderer/src/mobile/models.ts';

describe('字体大小', () => {
  const memory = () => {
    const data = new Map<string, string>();
    return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value), data };
  };

  it('四档，从小到大，标准是 1 倍', () => {
    assert.deepEqual(FONT_STEPS.map((step) => step.id), ['small', 'standard', 'large', 'xlarge']);
    assert.equal(fontStep('standard').scale, 1);
    const scales = FONT_STEPS.map((step) => step.scale);
    assert.deepEqual(scales, [...scales].sort((a, b) => a - b));
  });

  it('不认识的档位、空值都当标准', () => {
    for (const bad of ['huge', '', null, undefined, '1.5']) assert.equal(fontStep(bad).id, DEFAULT_FONT_STEP);
  });

  it('存了就读得回来；没存过是标准；存进去的是认识的档位', () => {
    const storage = memory();
    assert.equal(readFontStep(storage).id, 'standard');
    saveFontStep('large', storage);
    assert.equal(readFontStep(storage).id, 'large');
    saveFontStep('nonsense', storage);
    assert.equal(storage.data.get('xiaohei-font-scale'), 'standard', '乱写的档位存成标准，不把脏值落盘');
  });

  it('存储读写会抛错（隐私模式）也不崩，当标准', () => {
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    assert.equal(readFontStep(broken).id, 'standard');
    assert.doesNotThrow(() => saveFontStep('large', broken));
  });

  it('应用到根节点：界面、回复正文、代码三个缩放变量一起变', () => {
    const set = new Map<string, string>();
    applyFontStep(fontStep('xlarge'), { style: { setProperty: (key: string, value: string) => void set.set(key, value) } } as never);
    assert.deepEqual([...set.entries()], [['--m-scale', '1.3'], ['--prose-scale', '1.3'], ['--code-scale', '1.3']]);
  });

  it('--m-scale 只声明在 html（:root）上，不写进 body', () => {
    // 写在 body 上会盖掉 html 的内联值（自定义属性不往上找），body 以下全按 1 算，界面字号就不跟着变了。
    const css = readFileSync(new URL('../../desktop/renderer/src/mobile/mobile.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors = [...css.matchAll(/--m-scale\s*:/g)].map((match) => {
      const before = css.slice(0, match.index);
      return before.slice(before.lastIndexOf('}') + 1, before.lastIndexOf('{')).trim();
    });
    assert.ok(selectors.length > 0, 'CSS 里应该有 --m-scale 的声明');
    for (const selector of selectors) assert.ok(!/\bbody\b/.test(selector), `--m-scale 不能写进 body 的规则，现在是「${selector}」`);
    assert.ok(selectors.some((selector) => /:root|\bhtml\b/.test(selector)), '默认值要声明在 html / :root 上');
  });
});

describe('模型选择器的显示', () => {
  it('拆来源和 id；没有来源前缀就整个当 id', () => {
    assert.deepEqual(splitModelRef('api/deepseek-flash'), { provider: 'api', id: 'deepseek-flash' });
    assert.deepEqual(splitModelRef('plain-model'), { provider: '', id: 'plain-model' });
    assert.deepEqual(splitModelRef('/weird'), { provider: '', id: '/weird' });
  });

  it('短名去掉来源和开头的 claude-；只剩 claude- 本身时不去', () => {
    assert.equal(modelLabel('api/claude-deepseek-v4.1-flash'), 'deepseek-v4.1-flash');
    assert.equal(modelLabel('api/claude-haiku-5-5'), 'haiku-5-5');
    assert.equal(modelLabel('api/claude-kr-claude-opus-5.5'), 'kr-claude-opus-5.5');
    assert.equal(modelLabel('api/glm-5.3'), 'glm-5.3');
    assert.equal(modelLabel('api/claude-'), 'claude-');
  });

  it('来源的人话名字；不认识的来源原样显示', () => {
    assert.equal(providerLabel('api/x'), '通用 API');
    assert.equal(providerLabel('other/x'), 'other');
    assert.equal(providerLabel('x'), '');
  });

  it('选择器列勾选的，当前模型不在里面时补上；不重复', () => {
    assert.deepEqual(modelChoices(['api/a', 'api/b'], 'api/b'), ['api/a', 'api/b']);
    assert.deepEqual(modelChoices(['api/a', 'api/b'], 'api/old'), ['api/a', 'api/b', 'api/old']);
    assert.deepEqual(modelChoices([], 'api/old'), ['api/old']);
    assert.deepEqual(modelChoices(['api/a', 'api/a'], ''), ['api/a']);
  });
});

describe('白名单和确认模式的说法', () => {
  it('ruleMeaning：星号规则放行一类命令，其余只放行这一条（和电脑设置页一致）', () => {
    assert.equal(ruleMeaning('git status *'), '放行以 git status 开头的命令');
    assert.equal(ruleMeaning('npm run build *'), '放行以 npm run build 开头的命令');
    assert.equal(ruleMeaning('echo hello > out.txt'), '只放行这一条命令');
    assert.equal(ruleMeaning('ls*'), '只放行这一条命令', '星号前面没有空格不算「以……开头」的写法');
  });

  it('approvalModeLabel：三档有人话，不认识的原样给', () => {
    assert.match(approvalModeLabel('manual'), /^手动/);
    assert.match(approvalModeLabel('auto'), /^自动/);
    assert.match(approvalModeLabel('full'), /^全自动/);
    assert.equal(approvalModeLabel('weird'), 'weird');
  });
});

describe('mergeLatest', () => {
  const item = (id: string): TimelineItem => ({ id, kind: 'user', text: id, timestamp: 0 });
  const ids = (items: readonly TimelineItem[]) => items.map((entry) => entry.id);
  const page = (list: string[], hasMore = false, olderTurns = 0) => ({ items: list.map(item), hasMore, olderTurns });

  it('已经往上翻出来的更早内容留着，最近这段换成新读到的', () => {
    const current = ['u1', 'a1', 'u2', 'a2', 'u3', 'a3'].map(item);
    const merged = mergeLatest(current, { hasMore: false, turns: 0 }, page(['u2', 'a2', 'u3', 'a3', 'u4', 'a4'], true, 1));
    assert.deepEqual(ids(merged.items), ['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4']);
    assert.deepEqual(merged.older, { hasMore: false, turns: 0 }, '前面有没有更早的，以已经翻到的位置为准');
  });

  it('最近这段刚好是现在的开头：整个换成新的，更早的状态跟着新的走', () => {
    const current = ['u3', 'a3'].map(item);
    const merged = mergeLatest(current, { hasMore: true, turns: 2 }, page(['u3', 'a3', 'u4'], true, 2));
    assert.deepEqual(ids(merged.items), ['u3', 'a3', 'u4']);
    assert.deepEqual(merged.older, { hasMore: true, turns: 2 });
  });

  it('隔了很多新内容、找不到衔接点：整个换成新的，不拼出断档', () => {
    const current = ['u1', 'a1', 'u2', 'a2'].map(item);
    const merged = mergeLatest(current, { hasMore: false, turns: 0 }, page(['u9', 'a9'], true, 8));
    assert.deepEqual(ids(merged.items), ['u9', 'a9']);
    assert.deepEqual(merged.older, { hasMore: true, turns: 8 });
  });

  it('空会话、第一次读：直接用新的', () => {
    assert.deepEqual(mergeLatest([], { hasMore: false, turns: 0 }, page([])), { items: [], older: { hasMore: false, turns: 0 } });
    const merged = mergeLatest([], { hasMore: false, turns: 0 }, page(['u1', 'a1'], true, 3));
    assert.deepEqual(ids(merged.items), ['u1', 'a1']);
    assert.deepEqual(merged.older, { hasMore: true, turns: 3 });
  });
});

describe('formatBytes', () => {
  it('B / KB / MB，看不懂的值不写', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(800), '800 B');
    assert.equal(formatBytes(2048), '2 KB');
    assert.equal(formatBytes(1_900_000), '1.8 MB');
    assert.equal(formatBytes(-1), '');
    assert.equal(formatBytes(Number.NaN), '');
  });
});
