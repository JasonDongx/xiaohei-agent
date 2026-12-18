import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { systemPromptFor } from './agent.ts';
import {
  DEFAULT_STYLE,
  STYLE_PRESETS,
  STYLE_TEXT_LIMIT,
  parseStyleSettings,
  styleBlockFor,
  styleTextFor,
  styleTextFromEnv,
  validateStyleSettings,
} from './style-config.ts';

describe('styleTextFor', () => {
  it('默认不加任何东西', () => {
    assert.equal(styleTextFor(DEFAULT_STYLE), '');
  });

  it('没改过时用预设文案', () => {
    assert.equal(styleTextFor({ preset: 'minimal', texts: {} }), STYLE_PRESETS.minimal.prompt);
    assert.equal(styleTextFor({ preset: 'cute', texts: {} }), STYLE_PRESETS.cute.prompt);
  });

  it('改过的文案优先，只有空白时回落到预设', () => {
    assert.equal(styleTextFor({ preset: 'minimal', texts: { minimal: '只写一句' } }), '只写一句');
    assert.equal(styleTextFor({ preset: 'minimal', texts: { minimal: '   ' } }), STYLE_PRESETS.minimal.prompt);
  });

  it('自定义没内容时不加风格', () => {
    assert.equal(styleTextFor({ preset: 'custom', texts: {} }), '');
  });
});

describe('styleBlockFor', () => {
  it('空文案返回空字符串，prompt 保持原样', () => {
    assert.equal(styleBlockFor(''), '');
    assert.equal(styleBlockFor('  \n '), '');
  });

  it('带上从属关系，文案在最后', () => {
    const block = styleBlockFor('- 只说结论');
    assert.match(block, /只影响措辞和语气/);
    assert.match(block, /以它们为准/);
    assert.ok(block.endsWith('- 只说结论'));
  });
});

describe('systemPromptFor', () => {
  it('没有风格时和原来的 prompt 逐字节一致', () => {
    assert.equal(systemPromptFor(true, false, ''), systemPromptFor(true, false));
    assert.equal(systemPromptFor(false, false, '').includes('回答风格'), false);
    assert.equal(systemPromptFor(true, true, '').includes('回答风格'), false);
  });

  it('风格段加在最后', () => {
    const prompt = systemPromptFor(false, true, '- 只说结论');
    assert.ok(prompt.endsWith('- 只说结论'));
    assert.match(prompt, /browser_open/);
  });
});

describe('validateStyleSettings', () => {
  it('接受预设和改过的文案，去掉首尾空白', () => {
    assert.deepEqual(validateStyleSettings({ preset: 'cute', texts: { cute: ' 温柔点 ' } }), {
      preset: 'cute',
      texts: { cute: '温柔点' },
    });
  });

  it('拒绝不认识的预设', () => {
    assert.throws(() => validateStyleSettings({ preset: 'funny', texts: {} }), /不认识的回答风格/);
  });

  it('拒绝改默认文案', () => {
    assert.throws(() => validateStyleSettings({ preset: 'default', texts: { default: 'x' } }), /默认风格不能改/);
  });

  it('拒绝超长文案', () => {
    assert.throws(
      () => validateStyleSettings({ preset: 'minimal', texts: { minimal: 'x'.repeat(STYLE_TEXT_LIMIT + 1) } }),
      /超过/,
    );
  });

  it('自定义必须有内容', () => {
    assert.throws(() => validateStyleSettings({ preset: 'custom', texts: {} }), /自定义风格要写下/);
    assert.throws(() => validateStyleSettings({ preset: 'custom', texts: { custom: '  ' } }), /自定义风格要写下/);
  });
});

describe('parseStyleSettings', () => {
  it('坏字段丢掉，不让启动失败', () => {
    assert.deepEqual(parseStyleSettings({ preset: 'nope', texts: { minimal: 'x', default: 'y', wtf: 'z' } }), {
      preset: 'default',
      texts: { minimal: 'x' },
    });
    assert.deepEqual(parseStyleSettings(null), { preset: 'default', texts: {} });
  });

  it('自定义没内容时退回默认', () => {
    assert.deepEqual(parseStyleSettings({ preset: 'custom', texts: {} }), { preset: 'default', texts: {} });
  });
});

describe('styleTextFromEnv', () => {
  it('从环境变量读，去掉首尾空白', () => {
    assert.equal(styleTextFromEnv({ XIAOHEI_STYLE: '  - 简短  ' }), '- 简短');
    assert.equal(styleTextFromEnv({}), '');
  });
});
