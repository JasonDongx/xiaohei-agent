import { useLayoutEffect, useRef } from 'react';
import type { BrowserActionView, TimelineItem } from '../../../src/desktop/protocol.ts';
import { placeBrowser } from './BrowserDock.tsx';
import { BrowserZoomControl } from './BrowserZoomControl.tsx';
import { Icon } from './Icon.tsx';

type BrowserItem = Extract<TimelineItem, { kind: 'browser' }>;

/**
 * 对话里的浏览器卡片。正在用的时候是一块 420px 高的网页，
 * 一轮跑完收成一行摘要：地址、标题、做过的操作，点「重新打开」再显示网页。
 */
export function BrowserCard({
  item,
  sessionId,
  browserZoom,
  onBrowserZoom,
  onReopen,
  onClose,
}: {
  item: BrowserItem;
  sessionId: string;
  browserZoom: number;
  onBrowserZoom(zoom: number): void;
  onReopen(cardId: string): void;
  onClose(cardId: string): void;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);

  // 网页真正的 <webview> 在 App 顶层，这里只负责把自己的位置报过去：滚动、窗口变化、右栏开合都跟着走。
  useLayoutEffect(() => {
    if (item.state !== 'live') return;
    const body = bodyRef.current;
    if (!body) return;
    let frame = 0;
    const scroller = body.closest('.conversation-stage');
    const update = () => {
      frame = 0;
      // 同时报上对话区（滚动容器）的可见范围：网页在顶层盖着，滚出去的那截要裁掉，不然会盖住输入框。
      placeBrowser(sessionId, body.getBoundingClientRect(), scroller?.getBoundingClientRect() ?? null);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    scroller?.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    const observer = new ResizeObserver(schedule);
    observer.observe(body);
    // 对话区自己变矮变高（输入框长高、排队托盘出现）也要跟着裁，不只是卡片变尺寸的时候。
    if (scroller) observer.observe(scroller);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      scroller?.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      observer.disconnect();
      placeBrowser(sessionId, null);
    };
  }, [item.state, sessionId]);

  const title = item.title || '浏览器';
  const url = prettyUrl(item.url);

  if (item.state === 'done') {
    return (
      <article className="browser-card is-done">
        <div className="browser-card-head">
          <Icon name="globe" className="browser-card-icon" />
          <span className="browser-card-title">{title}</span>
          {url ? <span className="browser-card-url">{url}</span> : null}
          <button type="button" className="browser-card-action" onClick={() => onReopen(item.id)}>
            重新打开
          </button>
        </div>
        {item.actions.length > 0 ? <BrowserActions actions={item.actions} /> : null}
      </article>
    );
  }

  return (
    <article className="browser-card">
      <div className="browser-card-head">
        <Icon name="globe" className="browser-card-icon" />
        <span className="browser-card-title">{title}</span>
        {url ? <span className="browser-card-url">{url}</span> : null}
        <BrowserZoomControl value={browserZoom} onChange={onBrowserZoom} />
        <button type="button" className="browser-card-action" onClick={() => onClose(item.id)}>
          关闭
        </button>
      </div>
      <div className="browser-card-body" ref={bodyRef}>
        {/* 网页本身由 App 顶层的 BrowserDock 盖在这里。 */}
        <span className="browser-card-placeholder">正在打开…</span>
      </div>
      {item.actions.length > 0 ? <BrowserActions actions={item.actions} /> : null}
    </article>
  );
}

/** 做过的操作：默认只露最后三条，点开看全部。 */
function BrowserActions({ actions }: { actions: BrowserActionView[] }) {
  const recent = actions.slice(-3);
  const hidden = actions.length - recent.length;
  return (
    <details className="browser-actions">
      <summary>
        <span>{actions.length} 步操作</span>
        {hidden > 0 ? <span className="browser-actions-more">还有 {hidden} 步</span> : null}
        <Icon name="chevron" className="browser-actions-caret" />
      </summary>
      <ol>
        {actions.map((action, index) => (
          <li key={index} className={action.error ? 'is-error' : undefined}>
            {action.text}
          </li>
        ))}
      </ol>
    </details>
  );
}

/** 地址太长只留域名和路径开头，完整地址在 title 上。 */
function prettyUrl(url: string): string {
  if (!url) return '';
  return url.replace(/^https?:\/\//, '').replace(/\/$/, '');
}
