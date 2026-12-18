import type { ImageRef, TimelineItem } from './protocol.ts';

/**
 * 一次读多少轮对话。一轮是一次提问加它后面所有的回复和工具调用，按「用户提问」来切。
 * 不按条数切：一轮里常有几十条工具调用，按条切会把提问本身切没了。
 */
export const MAX_TURNS = 50;

export type TimelineWindow = {
  items: TimelineItem[];
  /** 前面还有没读到的更早的对话。 */
  hasMore: boolean;
  /** 前面还有几轮没读到。 */
  olderTurns: number;
};

/**
 * 取一段对话：最近的 turns 轮；给了 before 就取这条之前的 turns 轮。
 * - before 用条目 id 而不是下标：会话还在长新内容，下标会错位。找不到它返回 undefined。
 * - 第一条提问之前的零碎（比如压缩提示）算在第一轮里，读到第一轮时一起带上。
 */
export function recentTurns(items: readonly TimelineItem[], turns: number, before?: string): TimelineWindow | undefined {
  let end = items.length;
  if (before !== undefined) {
    end = items.findIndex((item) => item.id === before);
    if (end < 0) return undefined;
  }
  const starts: number[] = [];
  for (let index = 0; index < end; index++) if (items[index]!.kind === 'user') starts.push(index);
  // 前面一条提问都没有：没有「轮」可数，整段都给。
  const from = starts.length === 0 ? 0 : starts[Math.max(0, starts.length - turns)]!;
  // 取到了最早的一轮：它前面的零碎一起给。
  const start = from === starts[0] ? 0 : from;
  const older = starts.filter((index) => index < start).length;
  return { items: items.slice(start, end), hasMore: start > 0, olderTurns: older };
}

/** 把提问里的图片内容换成引用：手机先看缩略图，点开才取原图。其余条目原样返回。 */
export function withImageRefs(items: readonly TimelineItem[]): TimelineItem[] {
  return items.map((item) => {
    if (item.kind !== 'user' || !item.images?.length) return item;
    const { images, ...rest } = item;
    const imageRefs: ImageRef[] = images.map((image) => ({
      mimeType: image.mimeType,
      ...(image.name === undefined ? {} : { name: image.name }),
      bytes: Buffer.byteLength(image.data, 'base64'),
    }));
    return { ...rest, imageRefs };
  });
}
