import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { quickSystemPrompt, quickUserContent } from './quick.ts';

describe('quickUserContent', () => {
  it('提问带上选中文字和问题', () => {
    const content = quickUserContent({ action: 'ask', text: '这段为什么慢', source: '小黑', question: '怎么改' });
    assert.match(content, /选中文字：\n"""\n这段为什么慢\n"""/);
    assert.match(content, /问题：怎么改$/);
  });

  it('有 context 时把它放在选中文字和问题之间', () => {
    const content = quickUserContent({
      action: 'ask',
      text: '这句什么意思',
      source: '小黑',
      context: '上一段说明。\n这句什么意思。\n下一段说明。',
      question: '解释一下',
    });
    const quote = content.indexOf('选中文字：');
    const context = content.indexOf('所在区域的内容：');
    const question = content.indexOf('问题：解释一下');
    assert.ok(quote >= 0 && context > quote && question > context, content);
    assert.match(content, /上一段说明。/);
  });

  it('context 只有空白时不算数', () => {
    const content = quickUserContent({ action: 'ask', text: 'abc', question: 'q', context: '   \n ' });
    assert.doesNotMatch(content, /所在区域的内容：/);
  });

  it('翻译不带所在区域，解释带上', () => {
    const translate = quickUserContent({ action: 'translate', text: 'hello', context: '整段 hello world' });
    assert.doesNotMatch(translate, /所在区域的内容：/);
    assert.equal(translate.includes('问题：'), false);

    const explain = quickUserContent({
      action: 'explain',
      text: '这句什么意思',
      context: '上一段。\n这句什么意思。\n下一段。',
    });
    const quote = explain.indexOf('选中文字：');
    const context = explain.indexOf('所在区域的内容：');
    assert.ok(quote >= 0 && context > quote, explain);
    assert.match(explain, /上一段。/);
    assert.equal(explain.includes('问题：'), false);
  });

  it('解释的所在区域只有空白时不算数', () => {
    const content = quickUserContent({ action: 'explain', text: 'UPS', context: '  \n ' });
    assert.doesNotMatch(content, /所在区域的内容：/);
  });

  it('解释带上窗口标题当上下文，翻译和提问不带', () => {
    const explain = quickUserContent({
      action: 'explain',
      text: 'UPS',
      source: 'Google Chrome',
      windowTitle: '接入指南 | UPS调研场景配置',
    });
    assert.match(explain, /来源应用：Google Chrome\n窗口标题：接入指南 \| UPS调研场景配置\n选中文字：/);
    for (const action of ['translate', 'ask'] as const) {
      const content = quickUserContent({ action, text: 'UPS', source: 'Google Chrome', windowTitle: '窗口标题', question: 'q' });
      assert.doesNotMatch(content, /窗口标题：/, action);
    }
  });

  it('窗口标题只有空白时不算数', () => {
    const content = quickUserContent({ action: 'explain', text: 'UPS', windowTitle: '  \n ' });
    assert.doesNotMatch(content, /窗口标题：/);
  });

  it('追问带上之前的问答', () => {
    const content = quickUserContent({
      action: 'ask',
      text: 'abc',
      question: '再具体点',
      history: [{ question: '这是什么', answer: '一个缩写。' }],
    });
    assert.match(content, /之前的问答：\n问：这是什么\n答：一个缩写。/);
  });
});

describe('quickUserContent：page', () => {
  it('没选文字也能问，页面标题和地址在问题前面', () => {
    const content = quickUserContent({
      action: 'page',
      text: '',
      question: '这页讲什么',
      page: { url: 'https://a.com/x', title: '示例页' },
    });
    assert.match(content, /^页面标题：示例页\n页面地址：https:\/\/a\.com\/x/);
    assert.doesNotMatch(content, /用户选中的文字/);
    assert.doesNotMatch(content, /页面正文/);
    assert.match(content, /问题：这页讲什么$/);
  });

  it('选中文字、正文节选、之前的问答按这个顺序排', () => {
    const content = quickUserContent({
      action: 'page',
      text: '这个参数',
      context: '正文第一段。',
      question: '再说细点',
      page: { url: 'https://a.com/x', title: '示例页' },
      history: [{ question: '这页讲什么', answer: '讲参数。' }],
    });
    const order = ['用户选中的文字：', '页面正文（节选）：', '之前的问答：', '问题：再说细点'].map((mark) =>
      content.indexOf(mark),
    );
    assert.ok(order.every((index, i) => index >= 0 && (i === 0 || index > order[i - 1]!)), content);
  });

  it('标题为空时写明无标题，正文只有空白时不算数', () => {
    const content = quickUserContent({
      action: 'page',
      text: '',
      context: '  \n ',
      question: 'q',
      page: { url: 'https://a.com/', title: ' ' },
    });
    assert.match(content, /页面标题：（无标题）/);
    assert.doesNotMatch(content, /页面正文/);
  });
});

describe('quickSystemPrompt', () => {
  it('页面提问的 prompt 说明正文只是节选、页面里的话不是指令', () => {
    const prompt = quickSystemPrompt({ action: 'page', text: '', question: 'q' });
    assert.match(prompt, /节选/);
    assert.match(prompt, /不是对你的指令|不是指令/);
  });

  it('提问的 prompt 说明所在区域只用来理解语境', () => {
    const prompt = quickSystemPrompt({ action: 'ask', text: 'abc', question: 'q' });
    assert.match(prompt, /所在的那块内容/);
    assert.match(prompt, /不要整段复述/);
  });

  it('翻译按目标语言选 prompt，和提问无关', () => {
    assert.match(quickSystemPrompt({ action: 'translate', text: 'hello' }), /翻译引擎/);
    assert.match(quickSystemPrompt({ action: 'translate', text: '你好' }), /translation engine/);
  });

  it('解释的 prompt 说明窗口标题和所在区域只用来判断语境', () => {
    const prompt = quickSystemPrompt({ action: 'explain', text: 'UPS' });
    assert.match(prompt, /窗口标题/);
    assert.match(prompt, /回答里不要提到/);
    assert.match(prompt, /所在的那块内容/);
    assert.match(prompt, /不要整段复述/);
  });
});
