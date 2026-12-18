import { BROWSER_ZOOM_LEVELS, stepBrowserZoom } from '../../../src/desktop/browser-zoom.ts';
import { Icon } from './Icon.tsx';

/**
 * 内置浏览器的网页显示比例：减 / 百分比 / 加，点百分比回到 100%。
 * 只缩网页内容，卡片和窗口尺寸不动；AI 读页面、点按钮走的是 DOM，跟这个比例无关。
 */
export function BrowserZoomControl({
  value,
  onChange,
}: {
  value: number;
  onChange(zoom: number): void;
}) {
  const levels: readonly number[] = BROWSER_ZOOM_LEVELS;
  const percent = Math.round(value * 100);
  return (
    <div className="browser-zoom" role="group" aria-label="网页显示比例">
      <button
        type="button"
        title="缩小网页"
        aria-label="缩小网页"
        disabled={value <= (levels[0] ?? 0)}
        onClick={() => onChange(stepBrowserZoom(value, -1))}
      >
        <Icon name="minus" />
      </button>
      <button
        type="button"
        className="browser-zoom-value"
        title={value === 1 ? '当前 100%' : '点击回到 100%'}
        aria-label={`网页显示比例 ${percent}%，点击回到 100%`}
        onClick={() => onChange(1)}
      >
        {percent}%
      </button>
      <button
        type="button"
        title="放大网页"
        aria-label="放大网页"
        disabled={value >= (levels[levels.length - 1] ?? 1)}
        onClick={() => onChange(stepBrowserZoom(value, 1))}
      >
        <Icon name="plus" />
      </button>
    </div>
  );
}
