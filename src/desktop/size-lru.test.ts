import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SizeLru } from './size-lru.ts';

const make = (max: number) => new SizeLru<string, string>(max, (value) => value.length);

describe('SizeLru', () => {
  it('超过总量时先丢最久没用的', () => {
    const cache = make(10);
    cache.set('a', '1234');
    cache.set('b', '1234');
    cache.set('c', '1234');
    assert.equal(cache.get('a'), undefined);
    assert.equal(cache.get('b'), '1234');
    assert.equal(cache.size, 8);
  });

  it('读过的算最近用过，不会先被丢', () => {
    const cache = make(10);
    cache.set('a', '1234');
    cache.set('b', '1234');
    assert.equal(cache.get('a'), '1234');
    cache.set('c', '1234');
    assert.equal(cache.get('b'), undefined);
    assert.equal(cache.get('a'), '1234');
  });

  it('同一个 key 重复写，总量不重复算', () => {
    const cache = make(10);
    cache.set('a', '12345');
    cache.set('a', '123');
    assert.equal(cache.size, 3);
  });

  it('单个值就超过上限时不缓存，也不挤掉别的', () => {
    const cache = make(10);
    cache.set('a', '1234');
    cache.set('big', 'x'.repeat(11));
    assert.equal(cache.get('big'), undefined);
    assert.equal(cache.get('a'), '1234');
    assert.equal(cache.size, 4);
  });

  it('delete 和 clear 把总量归零', () => {
    const cache = make(10);
    cache.set('a', '12');
    cache.set('b', '34');
    cache.delete('a');
    assert.equal(cache.size, 2);
    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(cache.get('b'), undefined);
  });
});
