// 按「大小」而不是条数限额的 LRU：预览里缓存已读的文本，总量封顶，最久没用的先丢。

export class SizeLru<K, V> {
  readonly #items = new Map<K, { value: V; size: number }>();
  #total = 0;

  constructor(
    readonly maxSize: number,
    readonly sizeOf: (value: V) => number,
  ) {}

  get size(): number {
    return this.#total;
  }

  get(key: K): V | undefined {
    const item = this.#items.get(key);
    if (!item) return undefined;
    // 重新插入，挪到「最近用过」的一端。
    this.#items.delete(key);
    this.#items.set(key, item);
    return item.value;
  }

  /** 单个值就超过上限时不缓存（缓存了也会立刻把别的挤光）。 */
  set(key: K, value: V): void {
    this.delete(key);
    const size = this.sizeOf(value);
    if (size > this.maxSize) return;
    this.#items.set(key, { value, size });
    this.#total += size;
    for (const [oldest, item] of this.#items) {
      if (this.#total <= this.maxSize) break;
      this.#items.delete(oldest);
      this.#total -= item.size;
    }
  }

  delete(key: K): void {
    const item = this.#items.get(key);
    if (!item) return;
    this.#items.delete(key);
    this.#total -= item.size;
  }

  clear(): void {
    this.#items.clear();
    this.#total = 0;
  }
}
