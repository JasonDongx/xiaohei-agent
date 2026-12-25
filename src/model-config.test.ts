// 各模型能选的思考档位：发不支持的档位会被上游 400，没有 off 的模型还要保证不会发 thinking: disabled。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CONTEXT_LIMIT_OPTIONS, DEFAULT_ENABLED_MODELS, capContextWindow, contextLimitForRef, contextLimitFromEnv, contextLimitFromTable, contextLimitLabel, defaultEffortFor, effortLevelsFor, groupModelRefsByProvider, isContextLimit, MAX_ENABLED_MODELS, normalizeModelRef, parseEnabledModels, parseModelRef, resolveEffort } from './model-config.ts';

const ADAPTIVE = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
const GENERIC = ['off', 'low', 'medium', 'high'];
const MINIMAX = ['low', 'medium', 'high', 'xhigh', 'max'];

describe('effortLevelsFor', () => {
  it('sonnet 5.5 走 Anthropic 六档，前后缀都不影响判断', () => {
    for (const ref of [
      'api/claude-sonnet-5.5',
      'api/claude-sonnet-5.5[1M]',
      'api/claude-kr-claude-sonnet-5.5',
      'claude-sonnet-5.5',
    ]) {
      assert.deepEqual([...effortLevelsFor(ref)], ADAPTIVE, ref);
      assert.equal(defaultEffortFor(ref), 'high', ref);
    }
  });

  it('sonnet 5 也是六档，不是通用档', () => {
    assert.deepEqual([...effortLevelsFor('api/claude-sonnet-5')], ADAPTIVE);
  });

  it('老 sonnet（5 以前）保持通用四档', () => {
    assert.deepEqual([...effortLevelsFor('api/claude-sonnet-4-5')], GENERIC);
    assert.deepEqual([...effortLevelsFor('api/claude-sonnet-45')], GENERIC);
  });

  it('opus 和 deepseek 的档位没被这次改动带偏', () => {
    assert.deepEqual([...effortLevelsFor('api/claude-kr-claude-opus-5.5')], ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual([...effortLevelsFor('api/claude-deepseek-v4.1-flash')], ['off', 'low', 'high', 'max']);
  });

  it('minimax m4 走官方五档，没有 off，默认 high', () => {
    for (const ref of ['api/claude-MiniMax-M4', 'api/minimax-m4', 'MiniMax-M4']) {
      assert.deepEqual([...effortLevelsFor(ref)], MINIMAX, ref);
      assert.equal(defaultEffortFor(ref), 'high', ref);
    }
  });

  it('minimax m3.1 flash 跟 m4 一样五档，能关思考的档位会被折回 high', () => {
    assert.deepEqual([...effortLevelsFor('api/claude-MiniMax-M3.1-Flash')], MINIMAX);
    assert.equal(resolveEffort('api/claude-MiniMax-M3.1-Flash', 'off'), 'high');
  });

  it('glm 5.3 / 5.3-flash / 5.4 只认 low / high / max，始终思考没有 off', () => {
    for (const ref of ['api/claude-glm-5.3', 'api/claude-glm-5.3-flash', 'api/claude-glm-5.4']) {
      assert.deepEqual([...effortLevelsFor(ref)], ['low', 'high', 'max'], ref);
      assert.equal(defaultEffortFor(ref), 'high', ref);
    }
  });

  it('kimi k3 / k3.1 pro 也是 low / high / max，kr 前缀不影响', () => {
    for (const ref of ['api/claude-kimi-k3', 'api/claude-kimi-k3.1-pro', 'api/claude-kr-kimi-k3']) {
      assert.deepEqual([...effortLevelsFor(ref)], ['low', 'high', 'max'], ref);
      assert.equal(defaultEffortFor(ref), 'high', ref);
    }
  });

  it('qwen3.7 / 3.8 没有 high、max，默认 xhigh；qwen4 没有 medium、max', () => {
    for (const ref of ['api/claude-qwen3.7-plus', 'api/claude-qwen3.8-max', 'api/claude-qwen3.8-flash']) {
      assert.deepEqual([...effortLevelsFor(ref)], ['off', 'low', 'medium', 'xhigh'], ref);
      assert.equal(defaultEffortFor(ref), 'xhigh', ref);
    }
    assert.deepEqual([...effortLevelsFor('api/claude-qwen4-max')], ['off', 'low', 'high', 'xhigh']);
    assert.equal(defaultEffortFor('api/claude-qwen4-max'), 'high');
  });

  it('gpt-6.1 / 6.2 sol 五档不能关，gpt-5.6 系列六档能关', () => {
    for (const ref of ['api/claude-gpt-6.1-sol', 'api/claude-gpt-6.2-sol']) {
      assert.deepEqual([...effortLevelsFor(ref)], ['low', 'medium', 'high', 'xhigh', 'max'], ref);
      assert.equal(defaultEffortFor(ref), 'high', ref);
    }
    for (const ref of ['api/claude-kr-gpt-5.6-luna', 'api/claude-kr-gpt-5.6-sol', 'api/claude-kr-gpt-5.6-terra']) {
      assert.deepEqual([...effortLevelsFor(ref)], ADAPTIVE, ref);
      assert.equal(defaultEffortFor(ref), 'high', ref);
    }
  });

  it('混元 hy4 只有 off / high 两档', () => {
    for (const ref of ['api/claude-hy4', 'api/claude-hy4-flash']) {
      assert.deepEqual([...effortLevelsFor(ref)], ['off', 'high'], ref);
      assert.equal(defaultEffortFor(ref), 'high', ref);
    }
  });

  it('haiku 5.5 六档，haiku 4.5 是预算式思考的老模型走通用四档', () => {
    assert.deepEqual([...effortLevelsFor('api/claude-kr-claude-haiku-5-5')], ADAPTIVE);
    assert.equal(defaultEffortFor('api/claude-kr-claude-haiku-5-5'), 'high');
    assert.deepEqual([...effortLevelsFor('api/claude-kr-claude-haiku-4-5-20251001')], GENERIC);
  });

  it('amazon ergo 五档不能关', () => {
    assert.deepEqual([...effortLevelsFor('api/claude-kr-amazon-ergo')], MINIMAX);
    assert.equal(defaultEffortFor('api/claude-kr-amazon-ergo'), 'high');
  });
});

describe('resolveEffort', () => {
  it('sonnet 5.5 记成哪档就是哪档，包括 off', () => {
    assert.equal(resolveEffort('api/claude-sonnet-5.5', 'off'), 'off');
    assert.equal(resolveEffort('api/claude-sonnet-5.5', 'xhigh'), 'xhigh');
    assert.equal(resolveEffort('api/claude-sonnet-5.5', 'max'), 'max');
  });

  it('opus 记成 off 时折回 high，不会真发 thinking: disabled', () => {
    assert.equal(resolveEffort('api/claude-kr-claude-opus-5.5', 'off'), 'high');
  });

  it('minimax m4 记成 off 时也折回 high', () => {
    assert.equal(resolveEffort('api/claude-MiniMax-M4', 'off'), 'high');
    assert.equal(resolveEffort('api/claude-MiniMax-M4', 'max'), 'max');
  });

  it('glm 记成 off 时折回 high，不会真发 thinking: disabled', () => {
    assert.equal(resolveEffort('api/claude-glm-5.4', 'off'), 'high');
    assert.equal(resolveEffort('api/claude-glm-5.4', 'max'), 'max');
  });

  it('qwen3 记成 high（它没有这档）时折回 xhigh', () => {
    assert.equal(resolveEffort('api/claude-qwen3.8-flash', 'high'), 'xhigh');
    assert.equal(resolveEffort('api/claude-qwen3.8-flash', 'medium'), 'medium');
  });
});

describe('groupModelRefsByProvider', () => {
  it('同一来源被隔开时仍只归成一组，保留来源和组内顺序', () => {
    assert.deepEqual(
      groupModelRefsByProvider([
        'magpie/claude-deepseek-v4.1-flash',
        'magpie/claude-gpt-6.2-sol',
        'anthropic/claude-opus-5.5',
        'magpie/claude-kimi-k3.1-pro',
        'custom-1/gpt-6.2-sol',
        'custom-2/gpt-6.2-sol',
      ]),
      [
        {
          provider: 'magpie',
          refs: ['magpie/claude-deepseek-v4.1-flash', 'magpie/claude-gpt-6.2-sol', 'magpie/claude-kimi-k3.1-pro'],
        },
        { provider: 'anthropic', refs: ['anthropic/claude-opus-5.5'] },
        { provider: 'custom-1', refs: ['custom-1/gpt-6.2-sol'] },
        { provider: 'custom-2', refs: ['custom-2/gpt-6.2-sol'] },
      ],
    );
  });
});

describe('parseEnabledModels', () => {
  const CURRENT = 'magpie/claude-fake';

  it('主进程推来的勾选列表：原样用，当前模型补在末尾', () => {
    const raw = JSON.stringify(['anthropic/claude-opus-5.5', 'deepseek/deepseek-v4.1-flash']);
    assert.deepEqual(parseEnabledModels(raw, CURRENT), ['anthropic/claude-opus-5.5', 'deepseek/deepseek-v4.1-flash', CURRENT]);
  });

  it('当前模型已经在列表里就不重复', () => {
    assert.deepEqual(parseEnabledModels(JSON.stringify([CURRENT, 'custom-1/gpt-6.2-sol']), CURRENT), [CURRENT, 'custom-1/gpt-6.2-sol']);
  });

  it('没推过（浏览器预览、终端入口）：用默认勾选，再加当前模型', () => {
    assert.deepEqual(parseEnabledModels(undefined, CURRENT), [...DEFAULT_ENABLED_MODELS, CURRENT]);
    assert.deepEqual(parseEnabledModels('', CURRENT), [...DEFAULT_ENABLED_MODELS, CURRENT]);
    assert.deepEqual(parseEnabledModels('   ', CURRENT), [...DEFAULT_ENABLED_MODELS, CURRENT]);
  });

  it('内容坏了（不是 JSON、不是数组）：按没推过处理，不抛错', () => {
    for (const raw of ['not json', '{"a":1}', '"api/x"', '42', 'null']) {
      assert.deepEqual(parseEnabledModels(raw, CURRENT), [...DEFAULT_ENABLED_MODELS, CURRENT], raw);
    }
  });

  it('数组里不是字符串、格式不对的项丢掉，不带来源的补成 magpie/，旧 api/ 别名归一，重复的合并', () => {
    const raw = JSON.stringify(['api/a', 5, null, '', 'magpie/a', 'b', 'legacy/model-a', { x: 1 }]);
    assert.deepEqual(parseEnabledModels(raw, CURRENT), ['magpie/a', 'magpie/b', CURRENT]);
  });

  it('勾选为空：只剩当前模型', () => {
    assert.deepEqual(parseEnabledModels('[]', CURRENT), [CURRENT]);
  });

  it('数量有上限，当前模型仍然在', () => {
    const many = JSON.stringify(Array.from({ length: MAX_ENABLED_MODELS + 20 }, (_, index) => `glm/glm-${index}`));
    const result = parseEnabledModels(many, CURRENT);
    assert.ok(result.length <= MAX_ENABLED_MODELS + 1);
  });
});
describe('上下文上限', () => {
  it('0 是合法值（不设上限），其他值要在范围内且是整数', () => {
    assert.equal(isContextLimit(0), true);
    assert.equal(isContextLimit(200_000), true);
    assert.equal(isContextLimit(2_000_000), true);
    assert.equal(isContextLimit(49_999), false);
    assert.equal(isContextLimit(2_000_001), false);
    assert.equal(isContextLimit(200_000.5), false);
    assert.equal(isContextLimit(Number.NaN), false);
  });

  it('实际窗口取模型窗口和上限里小的那个；上限为 0 时不压', () => {
    assert.equal(capContextWindow(1_000_000, 200_000), 200_000);
    assert.equal(capContextWindow(200_000, 1_000_000), 200_000);
    assert.equal(capContextWindow(1_000_000, 0), 1_000_000);
  });

  it('环境变量：没填、0、写坏了都当不设上限', () => {
    assert.equal(contextLimitFromEnv({}), 0);
    assert.equal(contextLimitFromEnv({ XIAOHEI_CONTEXT_LIMIT: '  ' }), 0);
    assert.equal(contextLimitFromEnv({ XIAOHEI_CONTEXT_LIMIT: '0' }), 0);
    assert.equal(contextLimitFromEnv({ XIAOHEI_CONTEXT_LIMIT: 'abc' }), 0);
    assert.equal(contextLimitFromEnv({ XIAOHEI_CONTEXT_LIMIT: '100' }), 0);
    assert.equal(contextLimitFromEnv({ XIAOHEI_CONTEXT_LIMIT: '200000' }), 200_000);
  });

  it('可选的几档都在合法范围内，且都有名字', () => {
    for (const option of CONTEXT_LIMIT_OPTIONS) {
      assert.equal(isContextLimit(option.value), true, option.label);
      assert.ok(option.label, String(option.value));
      assert.equal(contextLimitLabel(option.value), option.label);
    }
    assert.equal(contextLimitLabel(0), '不限');
  });

  it('不在选项表里的值按 K 显示', () => {
    assert.equal(contextLimitLabel(300_000), '300K');
  });

  it('整表：没这个模型、JSON 坏了、值不合法都当没记', () => {
    const ref = 'api/deepseek-v4-pro';
    assert.equal(contextLimitFromTable(undefined, ref), undefined);
    assert.equal(contextLimitFromTable('', ref), undefined);
    assert.equal(contextLimitFromTable('{不是 json', ref), undefined);
    assert.equal(contextLimitFromTable('[]', ref), undefined);
    assert.equal(contextLimitFromTable(JSON.stringify({ 'api/other': 200_000 }), ref), undefined);
    assert.equal(contextLimitFromTable(JSON.stringify({ [ref]: 100 }), ref), undefined);
    assert.equal(contextLimitFromTable(JSON.stringify({ [ref]: '200000' }), ref), undefined);
    assert.equal(contextLimitFromTable(JSON.stringify({ [ref]: 200_000 }), ref), 200_000);
    assert.equal(contextLimitFromTable(JSON.stringify({ [ref]: 0 }), ref), 0);
  });

  it('生效的上限：表里记了用表的，没记用全局兜底', () => {
    const ref = 'api/deepseek-v4-pro';
    assert.equal(contextLimitForRef({}, ref), 0);
    assert.equal(contextLimitForRef({ XIAOHEI_CONTEXT_LIMIT: '500000' }, ref), 500_000);
    assert.equal(contextLimitForRef({ XIAOHEI_CONTEXT_LIMIT: '500000', XIAOHEI_CONTEXT_LIMITS: JSON.stringify({ [ref]: 200_000 }) }, ref), 200_000);
    assert.equal(contextLimitForRef({ XIAOHEI_CONTEXT_LIMIT: '500000', XIAOHEI_CONTEXT_LIMITS: JSON.stringify({ 'api/other': 200_000 }) }, ref), 500_000);
  });
});

describe('parseModelRef 来源 id 与带 / 的模型 id', () => {
  it('来源按第一个 / 切，剩下的整段当 id', () => {
    assert.deepEqual(parseModelRef('magpie/auto/deepseek-v4.1-flash'), { provider: 'magpie', id: 'auto/deepseek-v4.1-flash' });
    assert.deepEqual(parseModelRef('magpie/trae-cn/minimax-m4'), { provider: 'magpie', id: 'trae-cn/minimax-m4' });
    assert.equal(normalizeModelRef('magpie/auto/deepseek-v4.1-flash'), 'magpie/auto/deepseek-v4.1-flash');
  });

  it('旧 api/ 别名归一成 magpie/；新预设和自定义来源都能当来源', () => {
    assert.deepEqual(parseModelRef('api/auto/deepseek-v4.1-flash'), { provider: 'magpie', id: 'auto/deepseek-v4.1-flash' });
    assert.equal(normalizeModelRef('api/x'), 'magpie/x');
    assert.deepEqual(parseModelRef('anthropic/claude-opus-5-5'), { provider: 'anthropic', id: 'claude-opus-5-5' });
    assert.deepEqual(parseModelRef('custom-1/anthropic/claude-opus-5-5'), { provider: 'custom-1', id: 'anthropic/claude-opus-5-5' });
    assert.deepEqual(parseModelRef('gemini/gemini-3.2-pro'), { provider: 'gemini', id: 'gemini-3.2-pro' });
  });

  it('不带 / 的写法当作默认来源 magpie；不认识的来源判非法', () => {
    assert.equal(normalizeModelRef('deepseek-flash'), 'magpie/deepseek-flash');
    assert.equal(normalizeModelRef('auto/deepseek-v4.1-flash'), '');
    assert.equal(normalizeModelRef('legacy/model-a'), '');
    assert.equal(normalizeModelRef('custom-0/x'), '');
  });

  it('空段、以 / 开头或结尾、超过三段的都拒绝', () => {
    for (const value of ['api/', 'api//x', 'api/a/', 'api/a//b', 'api/a/b/c/d']) {
      assert.equal(parseModelRef(value), null, value);
    }
  });
});
