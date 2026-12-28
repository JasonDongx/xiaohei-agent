import type { MemoryEntry } from './memory.ts';

// 本地索引只存在内存，随 Markdown 条目刷新，不需要安装数据库或发送内容给 embedding 服务。
const genericWords = new Set(['what', 'how', 'this', 'that', 'with', 'the', 'can', 'about', 'and', 'use', 'fix']);
const genericPairs = new Set(['怎么', '如何', '什么', '这个', '那个', '一下', '看看', '能不', '不能', '是否', '应该', '可以', '需要', '之前', '以后', '记忆', '小黑', '现在', '处理', '时候', '是什', '么做', '帮我']);

// 少量通用任务词，不绑定仓库或具体条目。新笔记另有自己的 aliases。
const related: readonly (readonly [RegExp, string])[] = [
  [/窗口.{0,12}(?:重开|再打开|关了)|(?:重新|再)打开.{0,5}窗口|重开窗口|(?:应用|小黑|app).{0,8}重启|重启.{0,8}(?:应用|小黑|app)|重新打包|打包更新|替换\s*app/i, '重启 重新打包 应用更新 重新构建并安装'],
  [/刚改.{0,8}(?:ui|界面|样式)|改.{0,4}渲染层/i, '渲染层 生效 应用更新'],
  [/\b(?:commit|push)\b|提交代码|推送代码/i, '提交 commit push'],
  [/\b(?:ci|pipeline)\b|流水线/i, '流水线 ci pipeline'],
];

function normalized(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

function terms(text: string): Set<string> {
  const result = new Set<string>();
  for (const [part] of normalized(text).matchAll(/[a-z0-9]+(?:[-_./][a-z0-9]+)*|\p{Script=Han}+/gu)) {
    if (/^[a-z0-9]/.test(part)) {
      for (const word of [part, ...part.split(/[-_./]+/)]) if (word.length >= 2 && !genericWords.has(word)) result.add(word);
    } else {
      for (let index = 0; index < part.length - 1; index++) {
        const pair = part.slice(index, index + 2);
        if (!genericPairs.has(pair)) result.add(pair);
      }
    }
  }
  return result;
}

const compiled = new WeakMap<MemoryEntry, { title: Set<string>; body: Set<string>; aliases: string[] }>();
function compile(entry: MemoryEntry) {
  const cached = compiled.get(entry);
  if (cached) return cached;
  const value = {
    title: terms(`${entry.name} ${entry.description} ${(entry.aliases ?? []).join(' ')}`),
    body: terms(`${entry.rule ?? ''} ${entry.content.slice(0, 6000)}`),
    aliases: (entry.aliases ?? []).map(normalized),
  };
  compiled.set(entry, value);
  return value;
}

export type MemoryHit = { entry: MemoryEntry; score: number };

/** 中文二元词片段 + 英文/路径标识符；名称、摘要和别名比正文权重大。无明确命中就返回空。 */
export function searchMemoryEntries(entries: readonly MemoryEntry[], query: string, limit = 5): MemoryHit[] {
  const text = normalized(query.slice(0, 1600)).trim();
  if (!text) return [];
  const direct = terms(text);
  const expansions = terms(related.filter(([pattern]) => pattern.test(text)).map(([, expansion]) => expansion).join(' '));
  const wanted = [...new Set([...direct, ...expansions])];
  const frequency = new Map<string, number>();
  const corpus = entries.map((entry) => ({ entry, ...compile(entry) }));
  for (const doc of corpus) {
    for (const word of wanted) if (doc.title.has(word) || doc.body.has(word)) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  }
  const hits: MemoryHit[] = [];
  for (const doc of corpus) {
    const exact = text === normalized(doc.entry.name) || doc.aliases.some((alias) => alias.length >= 2 && text.includes(alias));
    let score = exact ? 10 : 0;
    let matches = 0;
    let titleMatch = false;
    let identifier = false;
    for (const word of wanted) {
      const inTitle = doc.title.has(word);
      if (!inTitle && !doc.body.has(word)) continue;
      matches++;
      titleMatch ||= inTitle;
      identifier ||= direct.has(word) && /^[a-z0-9]/.test(word) && word.length >= 3;
      const rarity = 1 + Math.min(1.5, Math.log((entries.length + 1) / ((frequency.get(word) ?? 0) + 1)));
      score += (inTitle ? 2 : 0.7) * (direct.has(word) ? 1 : 0.55) * rarity;
    }
    if (exact || identifier || (matches >= 2 && score >= 2.8) || (matches === 1 && direct.size === 1 && titleMatch)) hits.push({ entry: doc.entry, score });
  }
  return hits.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name)).slice(0, limit);
}

/** 给写入模型看少量相关旧条目。每个候选轮着挑，避免第一个话题独占预算。 */
export function selectMemoryReferences(entries: readonly MemoryEntry[], queries: readonly string[], chars: number): MemoryEntry[] {
  const ranked = [...new Set(queries.filter((query) => query.trim()))].slice(0, 100).map((query) => searchMemoryEntries(entries, query, 5));
  const used = new Set<string>();
  const result: MemoryEntry[] = [];
  for (let depth = 0; depth < 5; depth++) {
    for (const hits of ranked) {
      const entry = hits[depth]?.entry;
      if (!entry || used.has(entry.name)) continue;
      const cost = JSON.stringify(entry).length + 4;
      if (cost > chars) continue;
      used.add(entry.name);
      chars -= cost;
      result.push(entry);
    }
  }
  return result;
}
