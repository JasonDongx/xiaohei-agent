import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseRssItems } from './web-search.ts';

describe('parseRssItems', () => {
  it('从 RSS 里取标题、链接和摘要', () => {
    const xml = `<?xml version="1.0"?><rss><channel>
      <item><title>DeepSeek &amp; 价格</title><link>https://example.com/a</link><description>第一行&#10;第二行</description></item>
      <item><title><![CDATA[第二条 <标题>]]></title><link>https://example.com/b</link><description><![CDATA[摘要中有 <b>HTML</b>]]></description></item>
      <item><title>没有链接的丢掉</title></item>
    </channel></rss>`;
    assert.deepEqual(parseRssItems(xml), [
      { title: 'DeepSeek & 价格', link: 'https://example.com/a', description: '第一行\n第二行' },
      { title: '第二条 <标题>', link: 'https://example.com/b', description: '摘要中有 <b>HTML</b>' },
    ]);
  });

  it('没有 item 时返回空列表', () => {
    assert.deepEqual(parseRssItems('<rss><channel></channel></rss>'), []);
  });
});
