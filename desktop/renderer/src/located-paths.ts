// 回复里的路径真的指向本机上的什么：攒一小批一起问 Host（POST /api/files/locate），结果按「仓库 + 原文」缓存在内存里。
// 找到的一直记着（之后删了，点开时预览页会报「文件不存在」）；没找到的过一会儿再有人用到就重新问：
// 模型常常先说要建某个文件、后面才建出来，同一个路径在后面的回复里应该能变成链接。
import { useEffect, useSyncExternalStore } from 'react';
import type { LocatedPathView } from '../../../src/desktop/protocol.ts';
import { locatePaths } from './files-api.ts';

/** 攒批的等待时间：一条回复里的路径几乎同时渲染出来，一次问完。 */
const BATCH_DELAY_MS = 40;
/** 和 Host 的 LOCATE_LIMIT 一致。 */
const BATCH_SIZE = 100;
/** 没找到的结果多久以后可以重新问。 */
const MISS_TTL_MS = 10_000;

type Entry = { value: LocatedPathView | null; at: number };
type Pending = { workspaceId: string | null; path: string };

const entries = new Map<string, Entry>();
const queued = new Map<string, Pending>();
const inflight = new Set<string>();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;

const keyOf = (workspaceId: string | null, path: string) => `${workspaceId ?? ''}\0${path}`;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 这个路径在本机上对应的文件或目录。还没问到时是 undefined，不存在是 null。
 * workspaceId 是会话所在的仓库，相对路径按它算；自由对话为 null。path 为 null 时什么都不问。
 */
export function useLocatedPath(workspaceId: string | null, path: string | null): LocatedPathView | null | undefined {
  const key = path === null ? null : keyOf(workspaceId, path);
  const value = useSyncExternalStore(subscribe, () => (key === null ? null : entries.get(key)?.value));
  useEffect(() => {
    if (key === null || path === null) return;
    const entry = entries.get(key);
    if (entry && (entry.value || Date.now() - entry.at < MISS_TTL_MS)) return;
    if (queued.has(key) || inflight.has(key)) return;
    queued.set(key, { workspaceId, path });
    timer ??= setTimeout(flush, BATCH_DELAY_MS);
  }, [key]);
  return value;
}

function flush(): void {
  timer = undefined;
  const groups = new Map<string, { workspaceId: string | null; keys: string[]; paths: string[] }>();
  for (const [key, item] of queued) {
    const groupKey = item.workspaceId ?? '';
    const group = groups.get(groupKey) ?? { workspaceId: item.workspaceId, keys: [], paths: [] };
    group.keys.push(key);
    group.paths.push(item.path);
    groups.set(groupKey, group);
    inflight.add(key);
  }
  queued.clear();
  for (const group of groups.values()) {
    for (let start = 0; start < group.paths.length; start += BATCH_SIZE) {
      const keys = group.keys.slice(start, start + BATCH_SIZE);
      // 请求失败时这一批都当没找到：只是不画成链接，过一会儿还会再问。
      locatePaths(group.workspaceId, group.paths.slice(start, start + BATCH_SIZE)).then(
        (results) => settle(keys, results),
        () => settle(keys, []),
      );
    }
  }
}

function settle(keys: string[], results: (LocatedPathView | null)[]): void {
  const at = Date.now();
  keys.forEach((key, index) => {
    entries.set(key, { value: results[index] ?? null, at });
    inflight.delete(key);
  });
  for (const listener of listeners) listener();
}
