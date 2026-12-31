/** 对话里一张图的地址：thumb 是缩略图，full 是原图。同一张图永远不变，浏览器会长期缓存。 */
export function sessionImageUrl(sessionId: string, itemId: string, index: number, size: 'thumb' | 'full'): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(itemId)}/${index}?size=${size}`;
}
