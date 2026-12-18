// /v1/models 的 id 后缀是上下文窗口唯一的来源：解析错了，压缩阈值就跟着错。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseModels } from './model-catalog.ts';
import { contextWindowFromLabel } from './model-config.ts';

describe('contextWindowFromLabel', () => {
  it('认 K / M 结尾的标注，大小写都行', () => {
    assert.equal(contextWindowFromLabel('claude-sonnet-5[1M]'), 1_000_000);
    assert.equal(contextWindowFromLabel('claude-sonnet-5[1m]'), 1_000_000);
    assert.equal(contextWindowFromLabel('some-model[200K]'), 200_000);
    assert.equal(contextWindowFromLabel('some-model[1.5M]'), 1_500_000);
  });

  it('没标、标的不是窗口、标在中间的都当没标', () => {
    assert.equal(contextWindowFromLabel('claude-sonnet-5'), undefined);
    assert.equal(contextWindowFromLabel('claude-sonnet-5[beta]'), undefined);
    assert.equal(contextWindowFromLabel('claude-sonnet-5[0M]'), undefined);
    assert.equal(contextWindowFromLabel('claude[1M]-sonnet-5'), undefined);
  });
});

describe('parseModels', () => {
  it('去掉后缀当 id，标的窗口按去掉后缀的 id 记下', () => {
    const { models, windows } = parseModels('api', {
      data: [{ id: 'claude-sonnet-5[1M]', display_name: 'Sonnet 5' }, { id: 'claude-deepseek-v4.1-flash' }],
    });
    assert.deepEqual(
      models.map((model) => model.ref),
      ['api/claude-sonnet-5', 'api/claude-deepseek-v4.1-flash'],
    );
    assert.deepEqual([...windows], [['claude-sonnet-5', 1_000_000]]);
  });

  it('带后缀和不带后缀的同一个模型只列一次，标的窗口照样记上', () => {
    const { models, windows } = parseModels('api', {
      data: [{ id: 'claude-sonnet-5' }, { id: 'claude-sonnet-5[1M]' }],
    });
    assert.equal(models.length, 1);
    assert.equal(windows.get('claude-sonnet-5'), 1_000_000);
  });

  it('带 / 的模型 id（Magpie 的 provider/model）也能解析，照着 list 里的 ref 列出来', () => {
    const { models } = parseModels('api', {
      data: [
        { id: 'auto/deepseek-v4.1-flash', display_name: 'DeepSeek V4.1 Flash' },
        { id: 'trae-cn/minimax-m4', display_name: 'MiniMax-M4' },
      ],
    });
    assert.deepEqual(
      models.map((model) => model.ref),
      ['api/auto/deepseek-v4.1-flash', 'api/trae-cn/minimax-m4'],
    );
  });

  it('接口给的 context_window / context_length 和 max_output_tokens 也记下（如 Magpie 的 minimax-m4：116000 / 16000）', () => {
    const { windows, maxOutputs } = parseModels('api', {
      data: [
        { id: 'trae-cn/minimax-m4', context_window: 116_000, max_output_tokens: 16_000 },
        { id: 'some/model', context_length: 256_000, max_completion_tokens: 32_768 },
      ],
    });
    assert.deepEqual([...windows], [
      ['trae-cn/minimax-m4', 116_000],
      ['some/model', 256_000],
    ]);
    assert.deepEqual([...maxOutputs], [
      ['trae-cn/minimax-m4', 16_000],
      ['some/model', 32_768],
    ]);
  });

  it('不是正整数的窗口 / 最大输出当没给，id 后缀仍然优先', () => {
    const { windows, maxOutputs } = parseModels('api', {
      data: [
        { id: 'claude-sonnet-5[1M]', context_window: 200_000, max_output_tokens: 0 },
        { id: 'x/y', context_window: '116000', max_output_tokens: -1 },
      ],
    });
    assert.equal(windows.get('claude-sonnet-5'), 1_000_000);
    assert.equal(windows.has('x/y'), false);
    assert.equal(maxOutputs.size, 0);
  });
});
