import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { MAX_WEB_TABS, displayAddress, resolveAddress } from '../../../src/desktop/browser-address.ts';
import { BROWSER_PARTITION } from '../../../src/desktop/browser-pane.ts';
import type { BrowserTabEvent } from '../../../src/desktop/protocol.ts';
import { BrowserZoomControl } from './BrowserZoomControl.tsx';
import { logoUrl } from './brand.ts';
import { Icon } from './Icon.tsx';
import { SidebarToggle } from './SidebarToggle.tsx';
import { WebChat } from './WebChat.tsx';

type WebviewElement = HTMLElement & {
  getWebContentsId(): number;
  getURL(): string;
  getTitle(): string;
  reload(): void;
  stop(): void;
  loadURL(url: string): Promise<void>;
  goBack(): void;
  goForward(): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
};

type Tab = {
  id: number;
  url: string;
  title: string;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  /** 主框架加载失败的原因；空串表示没出错。 */
  error: string;
};

/** 标签背后的网页：不放进 React state，webview 自己有生命周期。 */
type TabRuntime = {
  view: WebviewElement;
  /** 挂上并 dom-ready 后才有。 */
  contentsId: number | null;
  /** 主进程接管完成，可以直接 loadURL 了。 */
  ready: boolean;
  /** 还没 ready 时用户要去的地址，ready 后马上加载。 */
  pendingUrl: string;
};

/** 选中文字带进对话栏的上限，远小于 Host 的 8000 字限制。 */
const SELECTION_LIMIT = 4000;

/**
 * 侧栏「浏览器」入口打开的页面：自由浏览，带标签和地址栏，右边可以随时问小黑。
 *
 * 和对话里 AI 用的浏览器卡片是两件事：这里的标签只属于用户，不属于任何会话，
 * 小黑的浏览器工具碰不到它们。切会话、切设置页都不销毁，只把整片挪出视口（见 App 里的 is-away）。
 * 登录态和卡片共用 persist:browser 分区。
 */
export function BrowserPage({
  desktop,
  active,
  request,
  zoom,
  onZoom,
  sidebarOpen,
  onToggleSidebar,
  onClose,
}: {
  desktop: boolean;
  /** 现在是不是停在这一页；不是就把整片挪出视口，网页照常活着。 */
  active: boolean;
  /** 从应用里点的链接：nonce 变了就在新标签打开这个地址。 */
  request: { url: string; nonce: number } | null;
  /** 网页内容的显示比例，和对话里的浏览器卡片分开记；默认 100%，用户调过就记住。 */
  zoom: number;
  onZoom(zoom: number): void;
  /** 左侧会话栏展开着没有：标签条最左边的侧栏开关跟着显示「收起」还是「展开」。 */
  sidebarOpen: boolean;
  onToggleSidebar(): void;
  onClose(): void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const runtimes = useRef(new Map<number, TabRuntime>());
  const seq = useRef(0);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeId, setActiveId] = useState(0);
  const [chatOpen, setChatOpen] = useState(false);
  /** 每个标签在网页里右键「问小黑」带来的选中文字。 */
  const [selections, setSelections] = useState<Record<number, string>>({});
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [addressError, setAddressError] = useState('');

  // 事件回调里要读最新的标签顺序和当前标签，用 ref 镜像一份。
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeRef = useRef(activeId);
  activeRef.current = activeId;
  /** 已经处理过的打开请求（挂载那次的也算），nonce 相同就不重复开。 */
  const handledRequest = useRef(0);

  const activeTab = tabs.find((tab) => tab.id === activeId);
  const activeBlank = !activeTab || isBlank(activeTab.url);

  function patchTab(id: number, patch: Partial<Tab>): void {
    setTabs((current) => current.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab)));
  }

  /** 新开一个标签并切过去。url 为空是空白页，等用户在地址栏输入。 */
  function openTab(url = ''): void {
    const host = hostRef.current;
    if (!host || runtimes.current.size >= MAX_WEB_TABS) return;
    const id = ++seq.current;
    const view = document.createElement('webview') as WebviewElement;
    view.className = 'web-view is-hidden';
    // 和对话里的卡片共用分区：登录一次，几处都在。
    view.setAttribute('partition', BROWSER_PARTITION);
    // 网页的 window.open / target=_blank 要先到主进程那里，由它转成新标签；不开这个会被 Chromium 直接拦掉。
    view.setAttribute('allowpopups', 'true');
    // 先停在空白页：主进程接管（干净 UA）之后才去真正的地址。
    view.setAttribute('src', 'about:blank');
    const runtime: TabRuntime = { view, contentsId: null, ready: false, pendingUrl: url };
    runtimes.current.set(id, runtime);
    wireTab(id, runtime);
    host.appendChild(view);
    setTabs((current) => [
      ...current,
      { id, url, title: '', loading: Boolean(url), canBack: false, canForward: false, error: '' },
    ]);
    setActiveId(id);
  }

  function wireTab(id: number, runtime: TabRuntime): void {
    const { view } = runtime;
    /** 从网页读当前地址、标题和前进后退状态；还没 dom-ready 时 webview 会抛，等下一次事件。 */
    const read = () => {
      try {
        const url = view.getURL();
        // 加载失败后 Chromium 会换成它自己的错误页，地址栏和重试要认原来想去的那个地址。
        if (url.startsWith('chrome-error:')) return;
        patchTab(id, {
          url,
          title: view.getTitle(),
          canBack: view.canGoBack(),
          canForward: view.canGoForward(),
        });
      } catch {
        // 还没 dom-ready，或者 webview 正在销毁。
      }
    };

    view.addEventListener('dom-ready', () => {
      if (runtime.contentsId !== null) return;
      try {
        runtime.contentsId = view.getWebContentsId();
      } catch {
        return;
      }
      const start = () => {
        runtime.ready = true;
        const url = runtime.pendingUrl;
        runtime.pendingUrl = '';
        if (url) loadInto(view, url);
      };
      const bridge = window.xiaoheiDesktop;
      if (!bridge) {
        start();
        return;
      }
      // 接管失败也照样打开：只是少了新窗口转标签和右键菜单。
      void bridge
        .attachBrowserTab(runtime.contentsId)
        .catch(() => undefined)
        .then(start);
    });
    view.addEventListener('did-start-loading', () => patchTab(id, { loading: true, error: '' }));
    view.addEventListener('did-stop-loading', () => {
      patchTab(id, { loading: false });
      read();
    });
    view.addEventListener('did-navigate', read);
    view.addEventListener('did-navigate-in-page', read);
    view.addEventListener('page-title-updated', (event) => {
      const title = (event as Event & { title?: unknown }).title;
      if (typeof title === 'string') patchTab(id, { title });
    });
    view.addEventListener('did-fail-load', (event) => {
      const failure = event as Event & {
        errorCode?: number;
        errorDescription?: string;
        validatedURL?: string;
        isMainFrame?: boolean;
      };
      // -3 是被新的跳转顶掉，不算失败。
      if (!failure.isMainFrame || failure.errorCode === -3) return;
      patchTab(id, {
        loading: false,
        url: failure.validatedURL || '',
        error: `${failure.errorDescription || '加载失败'}（${failure.errorCode ?? '?'}）`,
      });
    });
  }

  function navigateTab(id: number, url: string): void {
    const runtime = runtimes.current.get(id);
    if (!runtime) return;
    patchTab(id, { url, error: '', loading: true });
    if (runtime.ready) loadInto(runtime.view, url);
    else runtime.pendingUrl = url;
  }

  function closeTab(id: number): void {
    const runtime = runtimes.current.get(id);
    if (!runtime) return;
    // 卸载 webview 会销毁它的 guest 进程。
    runtime.view.remove();
    runtimes.current.delete(id);
    const order = tabsRef.current.map((tab) => tab.id);
    const index = order.indexOf(id);
    setTabs((current) => current.filter((tab) => tab.id !== id));
    setSelections((current) => {
      const { [id]: _dropped, ...rest } = current;
      return rest;
    });
    if (runtimes.current.size === 0) {
      // 最后一个标签关掉就换一个空白页：这一页常驻，不留空壳。
      openTab();
    } else if (activeRef.current === id) {
      const rest = order.filter((value) => value !== id);
      setActiveId(rest[Math.min(Math.max(index, 0), rest.length - 1)] ?? 0);
    }
  }

  function viewOfActive(): WebviewElement | undefined {
    return runtimes.current.get(activeId)?.view;
  }

  function submitAddress(event: FormEvent): void {
    event.preventDefault();
    const result = resolveAddress(draft);
    if (!result.ok) {
      setAddressError(result.reason);
      return;
    }
    setAddressError('');
    navigateTab(activeId, result.url);
    addressRef.current?.blur();
  }

  function onAddressKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Escape') addressRef.current?.blur();
  }

  async function readPageText(tabId: number): Promise<string> {
    const contentsId = runtimes.current.get(tabId)?.contentsId;
    const bridge = window.xiaoheiDesktop;
    if (contentsId == null || !bridge) throw new Error('页面还没准备好');
    return bridge.readBrowserTabText(contentsId);
  }

  /** 主进程转来的事：网页想开新窗口、右键选了「问小黑」。 */
  function handleTabEvent(event: BrowserTabEvent): void {
    let tabId: number | undefined;
    for (const [id, runtime] of runtimes.current) {
      if (runtime.contentsId === event.contentsId) tabId = id;
    }
    if (tabId === undefined) return;
    if (event.type === 'open-tab') {
      // 标签满了就在原标签里打开，别丢掉用户点的链接。
      if (runtimes.current.size >= MAX_WEB_TABS) navigateTab(tabId, event.url);
      else openTab(event.url);
      return;
    }
    const text = event.text.trim().slice(0, SELECTION_LIMIT);
    if (!text) return;
    setSelections((current) => ({ ...current, [tabId]: text }));
    setChatOpen(true);
  }

  /** 从应用里点的链接：新标签打开；标签开满了就在当前标签加载，不把链接弄丢。 */
  function openRequest(url: string): void {
    if (runtimes.current.size >= MAX_WEB_TABS) navigateTab(activeRef.current, url);
    else openTab(url);
  }

  // 订阅里的回调只会拿到第一次渲染时的函数；这里指向最新的，它们读的都是 ref，不会过期。
  const actions = useRef({ openTab, openRequest, handleTabEvent });
  actions.current = { openTab, openRequest, handleTabEvent };

  useEffect(() => {
    if (!desktop) return;
    // 刚挂上时如果是点链接进来的，直接开那个地址，不留一个空白标签。
    if (request) handledRequest.current = request.nonce;
    actions.current.openTab(request?.url ?? '');
    const off = window.xiaoheiDesktop?.onBrowserTabEvent((event) => actions.current.handleTabEvent(event));
    const loaded = runtimes.current;
    return () => {
      off?.();
      for (const runtime of loaded.values()) runtime.view.remove();
      loaded.clear();
      setTabs([]);
      setActiveId(0);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktop]);

  // 浏览器页已经在后台挂着时又点了应用里的链接：另开一个标签打开，不覆盖原来的标签。
  useEffect(() => {
    if (!desktop || !request || handledRequest.current === request.nonce) return;
    handledRequest.current = request.nonce;
    actions.current.openRequest(request.url);
  }, [desktop, request]);

  // 只显示当前标签的网页；其余的不用 display:none（会把 webview 尺寸算成 0），而是藏起来不接收点击。
  useEffect(() => {
    for (const [id, runtime] of runtimes.current) runtime.view.classList.toggle('is-hidden', id !== activeId);
  }, [activeId, tabs]);

  // 切到空白标签时把光标放进地址栏。
  useEffect(() => {
    if (active && activeBlank && activeId !== 0) addressRef.current?.focus();
  }, [active, activeId]);

  const shownAddress = editing ? draft : displayAddress(activeTab?.url ?? '');

  return (
    <div className={`web-page${active ? '' : ' is-away'}`} aria-hidden={!active}>
      <header className="web-head">
        <SidebarToggle open={sidebarOpen} onToggle={onToggleSidebar} />
        <div className="web-tabs" role="tablist" aria-label="标签页">
          {tabs.map((tab) => (
            <div key={tab.id} className={`web-tab${tab.id === activeId ? ' is-active' : ''}`}>
              <button
                type="button"
                role="tab"
                aria-selected={tab.id === activeId}
                className="web-tab-main"
                title={displayAddress(tab.url) || '新标签页'}
                onClick={() => setActiveId(tab.id)}
              >
                {tab.loading ? <Icon name="loader" className="web-tab-spin" /> : <Icon name="globe" />}
                <span>{tabLabel(tab)}</span>
              </button>
              <button
                type="button"
                className="web-tab-close"
                aria-label="关闭标签页"
                title="关闭标签页"
                onClick={() => closeTab(tab.id)}
              >
                <Icon name="close" />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="icon-button is-small web-tab-add"
            aria-label="新标签页"
            title={tabs.length >= MAX_WEB_TABS ? `最多同时开 ${MAX_WEB_TABS} 个标签` : '新标签页'}
            disabled={!desktop || tabs.length >= MAX_WEB_TABS}
            onClick={() => openTab()}
          >
            <Icon name="plus" />
          </button>
        </div>
        <button
          type="button"
          className="icon-button is-small web-head-close"
          title="收起，回到对话（网页保留）"
          aria-label="收起"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </header>

      <div className="web-toolbar">
        <button
          type="button"
          className="icon-button is-small"
          title="后退"
          aria-label="后退"
          disabled={!activeTab?.canBack}
          onClick={() => viewOfActive()?.goBack()}
        >
          <Icon name="arrowLeft" />
        </button>
        <button
          type="button"
          className="icon-button is-small"
          title="前进"
          aria-label="前进"
          disabled={!activeTab?.canForward}
          onClick={() => viewOfActive()?.goForward()}
        >
          <Icon name="arrowRight" />
        </button>
        {activeTab?.loading ? (
          <button
            type="button"
            className="icon-button is-small"
            title="停止加载"
            aria-label="停止加载"
            onClick={() => viewOfActive()?.stop()}
          >
            <Icon name="close" />
          </button>
        ) : (
          <button
            type="button"
            className="icon-button is-small"
            title="重新加载"
            aria-label="重新加载"
            disabled={activeBlank}
            onClick={() => viewOfActive()?.reload()}
          >
            <Icon name="reload" />
          </button>
        )}
        <form className="web-address" onSubmit={submitAddress}>
          <input
            ref={addressRef}
            type="text"
            value={shownAddress}
            placeholder="输入网址，或直接搜索"
            aria-label="地址栏"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={!desktop}
            onFocus={(event) => {
              setEditing(true);
              setDraft(displayAddress(activeTab?.url ?? ''));
              event.currentTarget.select();
            }}
            onBlur={() => {
              setEditing(false);
              setAddressError('');
            }}
            onChange={(event) => {
              setDraft(event.target.value);
              setAddressError('');
            }}
            onKeyDown={onAddressKeyDown}
          />
          {addressError ? <span className="web-address-error" role="alert">{addressError}</span> : null}
        </form>
        <BrowserZoomControl value={zoom} onChange={onZoom} />
        <button
          type="button"
          className={`web-ask-toggle${chatOpen ? ' is-on' : ''}`}
          title="问小黑：围绕当前网页提问"
          aria-pressed={chatOpen}
          onClick={() => setChatOpen((open) => !open)}
        >
          <img src={logoUrl} alt="" draggable={false} />
          问小黑
        </button>
      </div>

      <div className="web-main">
        <div className="web-body" ref={hostRef}>
          {desktop ? null : <p className="web-fallback">在桌面应用里打开，才能在这里浏览网页。</p>}
          {desktop && activeTab && activeBlank && !activeTab.error ? (
            <div className="web-overlay">
              <p className="web-overlay-title">新标签页</p>
              <p>在上面输入网址，或者直接搜索。</p>
            </div>
          ) : null}
          {activeTab?.error ? (
            <div className="web-overlay is-error" role="alert">
              <p className="web-overlay-title">打不开这个页面</p>
              <p className="web-overlay-url">{displayAddress(activeTab.url)}</p>
              <p>{activeTab.error}</p>
              <button type="button" className="web-overlay-retry" onClick={() => navigateTab(activeTab.id, activeTab.url)}>
                重试
              </button>
            </div>
          ) : null}
        </div>
        <aside className="web-chat-slot" hidden={!chatOpen}>
          {tabs.map((tab) => (
            <div key={tab.id} className="web-chat-pane" hidden={tab.id !== activeId}>
              <WebChat
                page={{ url: tab.url, title: tab.title }}
                selection={selections[tab.id] ?? ''}
                onClearSelection={() =>
                  setSelections((current) => {
                    const { [tab.id]: _dropped, ...rest } = current;
                    return rest;
                  })
                }
                readPageText={() => readPageText(tab.id)}
                focused={active && chatOpen && tab.id === activeId}
                onClose={() => setChatOpen(false)}
              />
            </div>
          ))}
        </aside>
      </div>
    </div>
  );
}

function loadInto(view: WebviewElement, url: string): void {
  // 被新的跳转顶掉会 reject（ERR_ABORTED），真正的失败走 did-fail-load。
  void view.loadURL(url).catch(() => undefined);
}

function isBlank(url: string): boolean {
  return !url || url === 'about:blank';
}

function tabLabel(tab: Tab): string {
  if (isBlank(tab.url)) return '新标签页';
  const title = tab.title.trim();
  if (title) return title;
  try {
    return new URL(tab.url).host || tab.url;
  } catch {
    return tab.url;
  }
}
