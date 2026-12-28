import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PAGE_TEXT_LIMIT } from './browser-pane.ts';
import { parseQuickRequest } from './server.ts';

const page = { url: 'https://a.com/x', title: '示例页' };

describe('parseQuickRequest：page', () => {
  it('不选文字也能围绕整个页面提问', () => {
    const request = parseQuickRequest({ action: 'page', question: '这页讲什么', page });
    assert.equal(request.action, 'page');
    assert.equal(request.text, '');
    assert.deepEqual(request.page, page);
    assert.deepEqual(request.history, []);
  });

  it('选中文字、正文节选和历史照收', () => {
    const request = parseQuickRequest({
      action: 'page',
      text: ' 这个参数 ',
      question: '再说细点',
      context: '正文。',
      history: [{ question: 'a', answer: 'b' }],
      page,
    });
    assert.equal(request.text, '这个参数');
    assert.equal(request.context, '正文。');
    assert.deepEqual(request.history, [{ question: 'a', answer: 'b' }]);
  });

  it('缺问题、缺页面信息、正文超过上限都拒绝', () => {
    assert.throws(() => parseQuickRequest({ action: 'page', page }), /question/);
    assert.throws(() => parseQuickRequest({ action: 'page', question: 'q' }), /page/);
    assert.throws(
      () => parseQuickRequest({ action: 'page', question: 'q', page, context: 'x'.repeat(PAGE_TEXT_LIMIT + 1) }),
      /页面正文超过/,
    );
  });

  it('正文刚好到上限可以；超长的标题和地址截断而不是报错', () => {
    const request = parseQuickRequest({
      action: 'page',
      question: 'q',
      context: 'x'.repeat(PAGE_TEXT_LIMIT),
      page: { url: `https://a.com/${'p'.repeat(1000)}`, title: 't'.repeat(1000) },
    });
    assert.equal(request.context?.length, PAGE_TEXT_LIMIT);
    assert.equal(request.page?.title.length, 300);
    assert.equal(request.page?.url.length, 600);
  });
});

describe('parseQuickRequest：解释的窗口标题', () => {
  it('解释收下窗口标题并去掉首尾空白，超长截断', () => {
    assert.equal(parseQuickRequest({ action: 'explain', text: 'UPS', windowTitle: ' 接入指南 ' }).windowTitle, '接入指南');
    assert.equal(parseQuickRequest({ action: 'explain', text: 'UPS', windowTitle: 't'.repeat(400) }).windowTitle?.length, 300);
  });

  it('没给或只有空白时不带；翻译和提问不收', () => {
    assert.equal(parseQuickRequest({ action: 'explain', text: 'UPS' }).windowTitle, undefined);
    assert.equal(parseQuickRequest({ action: 'explain', text: 'UPS', windowTitle: '  ' }).windowTitle, undefined);
    assert.equal(parseQuickRequest({ action: 'translate', text: 'UPS', windowTitle: '窗口' }).windowTitle, undefined);
    assert.equal(parseQuickRequest({ action: 'ask', text: 'UPS', question: 'q', windowTitle: '窗口' }).windowTitle, undefined);
  });
});

describe('parseQuickRequest：解释的所在区域', () => {
  it('解释收下所在区域的内容并去掉首尾空白', () => {
    const request = parseQuickRequest({ action: 'explain', text: 'UPS', windowTitle: '接入指南', context: ' 整段 UPS 说明 ' });
    assert.equal(request.context, '整段 UPS 说明');
    assert.equal(request.windowTitle, '接入指南');
  });

  it('没给或只有空白时不带；超过上限拒绝', () => {
    assert.equal(parseQuickRequest({ action: 'explain', text: 'UPS' }).context, undefined);
    assert.equal(parseQuickRequest({ action: 'explain', text: 'UPS', context: '  \n ' }).context, undefined);
    assert.throws(
      () => parseQuickRequest({ action: 'explain', text: 'UPS', context: 'x'.repeat(6001) }),
      /所在区域的内容超过/,
    );
  });
});

describe('parseQuickRequest：原有动作不受影响', () => {
  it('ask 和 translate 仍然要求选中文字', () => {
    assert.throws(() => parseQuickRequest({ action: 'ask', question: 'q' }), /text/);
    assert.throws(() => parseQuickRequest({ action: 'translate', text: '  ' }), /没有选中文字/);
  });

  it('ask 的所在区域仍按原来的 6000 字限制', () => {
    assert.throws(
      () => parseQuickRequest({ action: 'ask', text: 'a', question: 'q', context: 'x'.repeat(6001) }),
      /所在区域的内容超过/,
    );
  });

  it('不认识的动作被拒绝，提示里有 page', () => {
    assert.throws(() => parseQuickRequest({ action: 'nope', text: 'a' }), /page/);
  });
});
