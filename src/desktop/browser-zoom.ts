// 内置浏览器的网页显示比例，分两处各记各的：
// - 对话里的浏览器卡片（AI 用的那个）：默认 80%，多看些内容。
// - 侧栏「浏览器」页（用户自己开的）：默认 100%，用户调过就按用户的来。
// 只缩放网页内容本身，卡片和窗口尺寸不动；AI 读页面、点按钮走的是 DOM，跟这个比例无关。
// 档位和 Chromium 自己的缩放档一致：0.8 是 80%，1 是 100%。

export const BROWSER_ZOOM_LEVELS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5] as const;

/** 对话里的浏览器卡片的默认比例。 */
export const DEFAULT_BROWSER_ZOOM = 0.8;

/** 侧栏「浏览器」页的默认比例：用户自己开的页面，不擅自缩。 */
export const DEFAULT_BROWSER_PAGE_ZOOM = 1;

/** 只留合法档位：不是有限数字就用 fallback，别的值吸到最近的一档。 */
export function cleanBrowserZoom(value: unknown, fallback: number = DEFAULT_BROWSER_ZOOM): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  let nearest: number = fallback;
  let distance = Number.POSITIVE_INFINITY;
  for (const level of BROWSER_ZOOM_LEVELS) {
    const gap = Math.abs(level - value);
    if (gap < distance) {
      distance = gap;
      nearest = level;
    }
  }
  return nearest;
}

/** 调一档：direction 为 -1 缩小、1 放大，到两端就停在那里。 */
export function stepBrowserZoom(current: number, direction: -1 | 1): number {
  const levels: readonly number[] = BROWSER_ZOOM_LEVELS;
  const index = levels.indexOf(cleanBrowserZoom(current));
  const next = Math.min(levels.length - 1, Math.max(0, index + direction));
  return levels[next] ?? DEFAULT_BROWSER_ZOOM;
}
