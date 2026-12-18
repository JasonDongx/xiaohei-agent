// 后台整理记忆后，时间线上那一行的文字。桌面和手机两个界面共用，纯函数。
import type { MemoryBlockedView, MemoryChangeView } from './protocol.ts';

const VERBS: Record<MemoryChangeView['op'], string> = {
  create: '记住了',
  update: '更新了记忆',
  delete: '忘掉了',
};

export type MemoryScope = 'global' | 'project';

/** 这次改动记到哪：global 跟人走、每个仓库都带上，project 只管当前仓库。只按改动算，被拦下的不算。 */
export function memoryScopes(changes: readonly MemoryChangeView[]): MemoryScope[] {
  const scopes = new Set<MemoryScope>();
  for (const change of changes) scopes.add(change.path.startsWith('/memories/global/') ? 'global' : 'project');
  return [...scopes];
}

/** 小标记的文字：短短两个字塞进胶囊里，含义靠悬停说明。 */
export const MEMORY_SCOPE_LABELS: Record<MemoryScope, { text: string; title: string }> = {
  global: { text: '全局', title: '全局记忆：所有仓库的会话都带上' },
  project: { text: '仓库', title: '仓库记忆：只在这个仓库的会话里带上' },
};

/** 同一类改动只写一次动词：几处记忆一起改时不会「记住了…；记住了…」地重复。 */
export function memoryChangesText(changes: readonly MemoryChangeView[]): string {
  const groups = new Map<string, string[]>();
  for (const change of changes) {
    const verb = VERBS[change.op];
    const list = groups.get(verb);
    if (list) list.push(change.description);
    else groups.set(verb, [change.description]);
  }
  return [...groups].map(([verb, list]) => `${verb}：${list.join('；')}`).join('；');
}

/** 想记却因为目录装不下没记上的：写明是哪个目录、摘要用了多少，以及怎么腾位置。 */
export function memoryBlockedText(blocked: readonly MemoryBlockedView[]): string {
  if (blocked.length === 0) return '';
  const parts = blocked.map((item) => {
    const scope = item.path.startsWith('/memories/global/') ? '全局记忆' : '仓库记忆';
    return `「${item.description}」（${scope}的摘要已到 ${item.used}/${item.limit} 字）`;
  });
  return `没记上：${parts.join('；')}。对小黑说「合并一下相近的记忆」，腾出位置才记得进去`;
}

/** 一行的全文：改动在前，没记上的在后。 */
export function memoryNoticeText(item: { changes: readonly MemoryChangeView[]; blocked?: readonly MemoryBlockedView[] }): string {
  return [memoryChangesText(item.changes), memoryBlockedText(item.blocked ?? [])].filter(Boolean).join('；');
}
