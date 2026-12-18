import { useEffect, useRef } from 'react';
import { BROWSER_PARTITION, browserSessionSrc } from '../../../src/desktop/browser-pane.ts';

/**
 * 对话里的浏览器卡片是渲染进程的一个 <webview>，但它不能直接挂在卡片里：
 * 会话切到后台、卡片从 DOM 上消失时，AI 还在操作那个页面（并行的会话都是这样）。
 * 所以 webview 统一挂在 App 顶层的这一个宿主里，用固定定位盖在卡片上报的位置上；
 * 卡片没了就把 webview 挪到屏幕外，页面照样活着。
 */
/** 每个会话的宿主：host 是裁剪框，page 是整张卡片大小的网页。 */
const hosts = new Map<string, { host: HTMLElement; page: HTMLElement }>();

/**
 * 卡片把自己在视口里的位置报过来。rect 为 null 表示现在看不见。
 * clip 是对话区（滚动容器）的可见范围：webview 在顶层 fixed 定位，不会被滚动容器裁掉，
 * 不在这里裁的话，卡片滚到对话区底下时网页会盖住输入框。
 */
export function placeBrowser(sessionId: string, rect: DOMRect | null, clip: DOMRect | null = null): void {
  const entry = hosts.get(sessionId);
  if (!entry) return;
  const { host, page } = entry;
  if (!rect || rect.width < 2 || rect.height < 2) {
    host.style.transform = 'translate(-100000px, -100000px)';
    return;
  }
  let left = rect.left;
  let top = rect.top;
  let right = rect.right;
  let bottom = rect.bottom;
  if (clip) {
    left = Math.max(left, clip.left);
    top = Math.max(top, clip.top);
    right = Math.min(right, clip.right);
    bottom = Math.min(bottom, clip.bottom);
  }
  if (right - left < 1 || bottom - top < 1) {
    host.style.transform = 'translate(-100000px, -100000px)';
    return;
  }
  // 用 transform 而不是 left/top：跟着滚动走时不触发布局，便宜。
  host.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  host.style.width = `${Math.round(right - left)}px`;
  host.style.height = `${Math.round(bottom - top)}px`;
  // 网页保持整张卡片的尺寸（改尺寸会让页面重排），往左上挪同样多，多出来的那截由外框 overflow 裁掉。
  page.style.transform = `translate(${Math.round(rect.left - left)}px, ${Math.round(rect.top - top)}px)`;
  page.style.width = `${Math.round(rect.width)}px`;
  page.style.height = `${Math.round(rect.height)}px`;
}

export type DockBrowser = {
  /** 按会话一张：同一会话同时只有一个正在显示的卡片。 */
  sessionId: string;
  cardId: string;
  /** 打开时想去的地址；空表示用主进程的默认页。 */
  url: string;
};

type WebviewElement = HTMLElement & {
  getWebContentsId(): number;
  loadURL(url: string): Promise<void>;
};

type BrowserDockProps = {
  cards: DockBrowser[];
  onTitle(sessionId: string, cardId: string, title: string): void;
  onUrl(sessionId: string, cardId: string, url: string): void;
};

/** 所有正在显示的浏览器页面。放在 App 最外层，和会话列表、消息流互不影响。 */
export function BrowserDock({ cards, onTitle, onUrl }: BrowserDockProps) {
  return (
    <div className="browser-dock" aria-hidden="true">
      {cards.map((card) => (
        <BrowserPane key={card.sessionId} card={card} onTitle={onTitle} onUrl={onUrl} />
      ))}
    </div>
  );
}

function BrowserPane({
  card,
  onTitle,
  onUrl,
}: {
  card: DockBrowser;
  onTitle(sessionId: string, cardId: string, title: string): void;
  onUrl(sessionId: string, cardId: string, url: string): void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const latest = useRef({ card, onTitle, onUrl });
  latest.current = { card, onTitle, onUrl };

  useEffect(() => {
    const host = hostRef.current;
    const page = pageRef.current;
    if (!host || !page) return;
    hosts.set(card.sessionId, { host, page });
    host.style.transform = 'translate(-100000px, -100000px)';

    const view = document.createElement('webview') as WebviewElement;
    view.className = 'browser-webview';
    view.setAttribute('partition', BROWSER_PARTITION);
    // 卡片滚出视口、或者会话切到后台后，AI 还要点它：别让 Chromium 把定时器和渲染降频。
    view.setAttribute('webpreferences', 'backgroundThrottling=no');
    view.setAttribute('src', browserSessionSrc(card.sessionId));
    page.appendChild(view);

    const register = () => {
      try {
        const contentsId = view.getWebContentsId();
        void window.xiaoheiDesktop?.registerBrowser(card.sessionId, contentsId);
      } catch {
        // 还没 attach 上，再等下一次 dom-ready。
      }
    };
    const onNavigate = (event: Event) => {
      const url = (event as Event & { url?: unknown }).url;
      if (typeof url === 'string' && /^https?:/i.test(url)) {
        latest.current.onUrl(card.sessionId, latest.current.card.cardId, url);
      }
    };
    const onPageTitle = (event: Event) => {
      const title = (event as Event & { title?: unknown }).title;
      if (typeof title === 'string' && title.trim()) {
        latest.current.onTitle(card.sessionId, latest.current.card.cardId, title.trim());
      }
    };

    view.addEventListener('dom-ready', register);
    view.addEventListener('did-navigate', onNavigate);
    view.addEventListener('did-navigate-in-page', onNavigate);
    view.addEventListener('page-title-updated', onPageTitle);

    return () => {
      view.removeEventListener('dom-ready', register);
      view.removeEventListener('did-navigate', onNavigate);
      view.removeEventListener('did-navigate-in-page', onNavigate);
      view.removeEventListener('page-title-updated', onPageTitle);
      if (hosts.get(card.sessionId)?.host === host) hosts.delete(card.sessionId);
      // 卸载 webview 会销毁它的 guest 进程，主进程那边的映射跟着清掉。
      view.remove();
    };
  }, [card.sessionId]);

  return (
    <div className="browser-view-host" ref={hostRef}>
      <div className="browser-view-page" ref={pageRef} />
    </div>
  );
}
