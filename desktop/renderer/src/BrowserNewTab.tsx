import { useEffect, useRef, useState, type FormEvent } from 'react';
import { resolveAddress } from '../../../src/desktop/browser-address.ts';
import { SHOWN_BROWSER_RECENT, relativeVisitTime, siteName, siteOf } from '../../../src/desktop/browser-nav.ts';
import type { BrowserNav } from '../../../src/desktop/protocol.ts';
import { Icon } from './Icon.tsx';

/** 网站图标的几套柔和底色（背景、字色）：按域名固定挑一套，不联网取 favicon，离线也在。 */
const SITE_TONES = [
  ['#e2efe6', '#2a6f4d'],
  ['#e5edf7', '#3a5f8f'],
  ['#f6eae1', '#a05a2c'],
  ['#f0e8f3', '#7a4a86'],
  ['#fbeaea', '#b04a4a'],
  ['#e5f0ef', '#3f7373'],
  ['#f4efdd', '#8a6d1f'],
] as const;

function siteTone(site: string): { background: string; color: string } {
  // FNV-1a：同一个域名每次挑到的颜色一样，不同的域名尽量错开。
  let hash = 2166136261;
  for (const char of site) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  const [background, color] = SITE_TONES[(hash >>> 0) % SITE_TONES.length];
  return { background, color };
}

/** 图标里放名字的第一个字：中文取第一个字，英文取大写首字母。 */
function siteInitial(title: string, site: string): string {
  const text = title.trim() || site;
  return Array.from(text)[0]?.toUpperCase() ?? '?';
}

function SiteIcon({ url, title, small = false }: { url: string; title: string; small?: boolean }) {
  const site = siteName(url);
  return (
    <span className={`web-nav-icon${small ? ' is-small' : ''}`} style={siteTone(site)} aria-hidden="true">
      {siteInitial(title, site)}
    </span>
  );
}

/**
 * 「浏览器」页空白标签上的导航：固定的快捷入口和最近打开的网站。
 * 快捷入口可增可删，最近打开的可以一键固定；按住 ⌘ / Ctrl 点在新标签里打开。
 */
export function BrowserNewTab({
  nav,
  onOpen,
  onAddShortcut,
  onRemoveShortcut,
}: {
  nav: BrowserNav;
  /** 打开一个地址；newTab 为 true 时另开一个标签（按住 ⌘ / Ctrl 点）。 */
  onOpen(url: string, newTab: boolean): void;
  onAddShortcut(url: string, title: string): void;
  onRemoveShortcut(url: string): void;
}) {
  const [adding, setAdding] = useState(false);
  const [urlDraft, setUrlDraft] = useState('');
  const [titleDraft, setTitleDraft] = useState('');
  const [error, setError] = useState('');
  const urlRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (adding) urlRef.current?.focus();
  }, [adding]);

  const recent = nav.recent.slice(0, SHOWN_BROWSER_RECENT);
  const fixedSites = new Set(nav.shortcuts.map((item) => siteOf(item.url)));
  const now = Date.now();

  function closeForm(): void {
    setAdding(false);
    setUrlDraft('');
    setTitleDraft('');
    setError('');
  }

  function submitShortcut(event: FormEvent): void {
    event.preventDefault();
    const result = resolveAddress(urlDraft);
    if (!result.ok) {
      setError(result.reason);
      return;
    }
    if (result.kind === 'search') {
      setError('这里填网址，比如 github.com');
      return;
    }
    onAddShortcut(result.url, titleDraft);
    closeForm();
  }

  return (
    <div className="web-nav">
      <div className="web-nav-inner">
        <header className="web-nav-head">
          <h1>新标签页</h1>
          <p>在上方输入网址或搜索，也可以从下面打开常去的网站。</p>
        </header>

        <section className="web-nav-section" aria-label="快捷入口">
          <h2 className="web-nav-section-title">快捷入口</h2>
          <div className="web-nav-shortcuts">
            {nav.shortcuts.map((shortcut) => {
              const name = shortcut.title || siteName(shortcut.url);
              return (
                <div key={shortcut.url} className="web-nav-shortcut">
                  <button
                    type="button"
                    className="web-nav-shortcut-main"
                    title={shortcut.url}
                    onClick={(event) => onOpen(shortcut.url, event.metaKey || event.ctrlKey)}
                  >
                    <SiteIcon url={shortcut.url} title={name} />
                    <span className="web-nav-shortcut-name">{name}</span>
                  </button>
                  <button
                    type="button"
                    className="web-nav-shortcut-remove"
                    aria-label={`移除 ${name}`}
                    title="移除快捷入口"
                    onClick={() => onRemoveShortcut(shortcut.url)}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              );
            })}
            <button
              type="button"
              className="web-nav-add"
              aria-expanded={adding}
              onClick={() => {
                setError('');
                setAdding(true);
              }}
            >
              <span className="web-nav-add-icon">
                <Icon name="plus" />
              </span>
              <span>添加快捷入口</span>
            </button>
          </div>
          {adding ? (
            <form
              className="web-nav-add-form"
              onSubmit={submitShortcut}
              onKeyDown={(event) => {
                if (event.key === 'Escape') closeForm();
              }}
            >
              <input
                ref={urlRef}
                className="web-nav-add-url"
                type="text"
                value={urlDraft}
                placeholder="网址，比如 github.com"
                aria-label="网址"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                onChange={(event) => {
                  setUrlDraft(event.target.value);
                  setError('');
                }}
              />
              <input
                className="web-nav-add-title"
                type="text"
                value={titleDraft}
                placeholder="名称（可选）"
                aria-label="名称"
                onChange={(event) => setTitleDraft(event.target.value)}
              />
              <button type="submit" className="web-nav-button is-primary" disabled={!urlDraft.trim()}>
                添加
              </button>
              <button type="button" className="web-nav-button" onClick={closeForm}>
                取消
              </button>
              {error ? (
                <p className="web-nav-error" role="alert">
                  {error}
                </p>
              ) : null}
            </form>
          ) : null}
        </section>

        <section className="web-nav-section" aria-label="最近打开">
          <h2 className="web-nav-section-title">最近打开</h2>
          {recent.length > 0 ? (
            <ul className="web-nav-recent">
              {recent.map((visit) => {
                const name = visit.title || siteName(visit.url);
                const fixed = fixedSites.has(siteOf(visit.url));
                return (
                  <li key={siteOf(visit.url)} className="web-nav-recent-item">
                    <button
                      type="button"
                      className="web-nav-recent-main"
                      title={visit.url}
                      onClick={(event) => onOpen(visit.url, event.metaKey || event.ctrlKey)}
                    >
                      <SiteIcon url={visit.url} title={visit.title} small />
                      <span className="web-nav-recent-title">{name}</span>
                      <span className="web-nav-recent-host">{siteName(visit.url)}</span>
                      <time className="web-nav-recent-time" dateTime={new Date(visit.visitedAt).toISOString()}>
                        {relativeVisitTime(visit.visitedAt, now)}
                      </time>
                    </button>
                    {fixed ? null : (
                      <button
                        type="button"
                        className="web-nav-recent-pin"
                        title="固定到快捷入口"
                        aria-label={`把 ${name} 固定到快捷入口`}
                        onClick={() => onAddShortcut(visit.url, siteName(visit.url))}
                      >
                        <Icon name="pin" />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="web-nav-empty">访问过的网站会出现在这里，常去的可以固定到上面的快捷入口。</p>
          )}
        </section>
      </div>
    </div>
  );
}
