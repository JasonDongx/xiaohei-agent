// 「浏览器」页新标签页的导航数据：固定的快捷入口和最近打开的网站。
// 纯函数：Host 清洗 ui-prefs.json 和渲染进程（新标签页、记录访问）共用；整份存在 ui-prefs.json 的 browserNav 字段里。
import type { BrowserNav, BrowserShortcut, BrowserVisit } from './protocol.ts';

/** 快捷入口最多固定几个。 */
export const MAX_BROWSER_SHORTCUTS = 24;
/** 最近打开最多记几个；新标签页上只展示前 SHOWN_BROWSER_RECENT 个。 */
export const MAX_BROWSER_RECENT = 20;
export const SHOWN_BROWSER_RECENT = 8;

const MAX_TITLE = 120;

/** 只认 http(s) 地址：about:blank、chrome-error: 和别的协议都不记。返回规范化后的地址，不合法返回 null。 */
export function webAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** 网站的标识：协议 + 主机名 + 端口。最近打开按它去重，同一网站的不同页面只留最近一次。 */
export function siteOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/** 网站上显示的名字：主机名，去掉开头的 www.。 */
export function siteName(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./i, '');
  } catch {
    return url;
  }
}

function cleanTitle(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return (text || fallback).slice(0, MAX_TITLE);
}

function cleanShortcut(value: unknown): BrowserShortcut | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as { url?: unknown; title?: unknown };
  const url = webAddress(record.url);
  if (!url) return null;
  return { url, title: cleanTitle(record.title, siteName(url)) };
}

function cleanVisit(value: unknown): BrowserVisit | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as { url?: unknown; title?: unknown; visitedAt?: unknown };
  const url = webAddress(record.url);
  const visitedAt = typeof record.visitedAt === 'number' && Number.isFinite(record.visitedAt) && record.visitedAt > 0 ? record.visitedAt : 0;
  if (!url || !visitedAt) return null;
  return { url, title: cleanTitle(record.title, siteName(url)), visitedAt };
}

/** 只留合法的：地址必须是 http(s)；快捷入口按网址去重，最近打开按网站去重、最新的排前面。 */
export function cleanBrowserNav(value: unknown): BrowserNav {
  const record = value && typeof value === 'object' ? (value as { shortcuts?: unknown; recent?: unknown }) : {};
  const shortcuts: BrowserShortcut[] = [];
  const seenShortcuts = new Set<string>();
  for (const item of Array.isArray(record.shortcuts) ? record.shortcuts : []) {
    const shortcut = cleanShortcut(item);
    if (!shortcut || seenShortcuts.has(shortcut.url)) continue;
    seenShortcuts.add(shortcut.url);
    shortcuts.push(shortcut);
    if (shortcuts.length >= MAX_BROWSER_SHORTCUTS) break;
  }
  const recent: BrowserVisit[] = [];
  const seenSites = new Set<string>();
  const visits = (Array.isArray(record.recent) ? record.recent : [])
    .map(cleanVisit)
    .filter((visit): visit is BrowserVisit => visit !== null)
    .sort((a, b) => b.visitedAt - a.visitedAt);
  for (const visit of visits) {
    const site = siteOf(visit.url);
    if (seenSites.has(site)) continue;
    seenSites.add(site);
    recent.push(visit);
    if (recent.length >= MAX_BROWSER_RECENT) break;
  }
  return { shortcuts, recent };
}

/**
 * 记一次访问：同一网站只留最近一次，排在最前面，超过上限截掉。
 * 地址不是 http(s)（空白页、加载失败的页面）时返回 null，调用方不用改。
 */
export function recordBrowserVisit(recent: readonly BrowserVisit[], url: string, title: string, now: number): BrowserVisit[] | null {
  const address = webAddress(url);
  if (!address) return null;
  const site = siteOf(address);
  const visit: BrowserVisit = { url: address, title: cleanTitle(title, siteName(address)), visitedAt: now };
  const rest = recent.filter((item) => siteOf(item.url) !== site);
  return [visit, ...rest].slice(0, MAX_BROWSER_RECENT);
}

/** 加一个快捷入口：同一网址已经在就换成新的名字；地址不是 http(s) 或者已经满了时返回 null。 */
export function addBrowserShortcut(shortcuts: readonly BrowserShortcut[], url: string, title: string): BrowserShortcut[] | null {
  const address = webAddress(url);
  if (!address) return null;
  const shortcut: BrowserShortcut = { url: address, title: cleanTitle(title, siteName(address)) };
  const existing = shortcuts.findIndex((item) => item.url === address);
  if (existing >= 0) return shortcuts.map((item, index) => (index === existing ? shortcut : item));
  if (shortcuts.length >= MAX_BROWSER_SHORTCUTS) return null;
  return [...shortcuts, shortcut];
}

export function removeBrowserShortcut(shortcuts: readonly BrowserShortcut[], url: string): BrowserShortcut[] {
  return shortcuts.filter((item) => item.url !== url);
}

/** 最近打开里的时间：刚刚 / X 分钟前 / X 小时前 / X 天前，一周以前显示日期。 */
export function relativeVisitTime(visitedAt: number, now = Date.now()): string {
  const diff = now - visitedAt;
  // 时钟往回调过、时间在未来的也算刚刚。
  if (!Number.isFinite(diff) || diff < 60_000) return '刚刚';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  const date = new Date(visitedAt);
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}
