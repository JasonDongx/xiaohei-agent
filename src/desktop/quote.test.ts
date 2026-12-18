import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addQuote, quotesFromText, splitQuotes, toQuoteBlock, withQuotes } from '../../desktop/renderer/src/quote.ts';

describe('toQuoteBlock', () => {
  it('每行前面加「> 」', () => {
    assert.equal(toQuoteBlock('第一行\n第二行'), '> 第一行\n> 第二行');
  });

  it('空行只留「>」，连续空行压成一行，首尾空白去掉', () => {
    assert.equal(toQuoteBlock('\n  甲\n\n\n\n乙  \n'), '> 甲\n>\n> 乙');
  });

  it('只有空白时返回空串', () => {
    assert.equal(toQuoteBlock(' \n\t '), '');
  });

  it('统一成 \\n 换行', () => {
    assert.equal(toQuoteBlock('甲\r\n乙'), '> 甲\n> 乙');
  });
});

describe('addQuote', () => {
  it('加进末尾，整理掉首尾空白和多余空行', () => {
    assert.deepEqual(addQuote(['甲'], '\n 乙\n\n\n丙 \n'), ['甲', '乙\n\n丙']);
  });

  it('已经引过一模一样的：不重复加', () => {
    assert.deepEqual(addQuote(['甲', '乙'], ' 甲 '), ['甲', '乙']);
  });

  it('选中的只有空白：不加', () => {
    assert.deepEqual(addQuote(['甲'], '  \n '), ['甲']);
  });

  it('不改传进来的数组', () => {
    const quotes = ['甲'];
    addQuote(quotes, '乙');
    assert.deepEqual(quotes, ['甲']);
  });
});

describe('withQuotes', () => {
  it('没有引用：话原样返回', () => {
    assert.equal(withQuotes('帮我看看', []), '帮我看看');
  });

  it('引用在前，问题在后，中间空一行', () => {
    assert.equal(withQuotes('这是什么', ['素数']), '> 素数\n\n这是什么');
  });

  it('多段引用：块与块之间空一行', () => {
    assert.equal(withQuotes('问', ['甲', '乙\n丙']), '> 甲\n\n> 乙\n> 丙\n\n问');
  });

  it('只有引用没有话：只发引用块', () => {
    assert.equal(withQuotes('', ['甲']), '> 甲');
  });

  it('话是 skill 调用：引用放到后面，/名字 仍在开头', () => {
    assert.equal(withQuotes('/cr 看下这段', ['素数']), '/cr 看下这段\n\n> 素数');
    assert.equal(withQuotes('/skill:cr', ['素数']), '/skill:cr\n\n> 素数');
  });

  it('话以路径开头不算 skill：引用照常放前面', () => {
    assert.equal(withQuotes('/Users/me/a.ts 这个文件', ['素数']), '> 素数\n\n/Users/me/a.ts 这个文件');
  });
});

describe('quotesFromText', () => {
  it('没有引用：话原样返回', () => {
    assert.deepEqual(quotesFromText('普通一句话'), { quotes: [], text: '普通一句话' });
  });

  it('和 withQuotes 配套：拼出去再拆回来，内容不变', () => {
    const quotes = ['第一行\n第二行', '另一段'];
    assert.deepEqual(quotesFromText(withQuotes('问个问题', quotes)), { quotes, text: '问个问题' });
    assert.deepEqual(quotesFromText(withQuotes('/cr 看下', quotes)), { quotes, text: '/cr 看下' });
  });

  it('只有引用：话是空串', () => {
    assert.deepEqual(quotesFromText('> 甲'), { quotes: ['甲'], text: '' });
  });
});

describe('splitQuotes', () => {
  it('没有引用返回空数组，调用方照原样显示', () => {
    assert.deepEqual(splitQuotes('普通的一句话\n第二行'), []);
    assert.deepEqual(splitQuotes(''), []);
  });

  it('引用在前、问题在后', () => {
    assert.deepEqual(splitQuotes('> 素数\n\n这是什么'), [
      { kind: 'quote', text: '素数' },
      { kind: 'text', text: '这是什么' },
    ]);
  });

  it('引用里的空行保留，多行引用是一个块', () => {
    assert.deepEqual(splitQuotes('> 甲\n>\n> 乙\n\n问题'), [
      { kind: 'quote', text: '甲\n\n乙' },
      { kind: 'text', text: '问题' },
    ]);
  });

  it('文字、引用、文字交错', () => {
    assert.deepEqual(splitQuotes('先说一句\n\n> 引文\n\n再问一句'), [
      { kind: 'text', text: '先说一句' },
      { kind: 'quote', text: '引文' },
      { kind: 'text', text: '再问一句' },
    ]);
  });

  it('两个引用块之间隔着空行，仍是两个块', () => {
    assert.deepEqual(splitQuotes('> 甲\n\n> 乙\n\n问题'), [
      { kind: 'quote', text: '甲' },
      { kind: 'quote', text: '乙' },
      { kind: 'text', text: '问题' },
    ]);
  });

  it('「>」后面没有空格也算引用', () => {
    assert.deepEqual(splitQuotes('>紧贴着\n问'), [
      { kind: 'quote', text: '紧贴着' },
      { kind: 'text', text: '问' },
    ]);
  });

  it('和 withQuotes 配套：拼出去再拆出来，内容不变', () => {
    const text = withQuotes('问个问题', ['第一行\n第二行', '另一段']);
    assert.deepEqual(splitQuotes(text), [
      { kind: 'quote', text: '第一行\n第二行' },
      { kind: 'quote', text: '另一段' },
      { kind: 'text', text: '问个问题' },
    ]);
  });
});
