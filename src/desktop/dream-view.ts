// 记忆页的展示逻辑：更新记录和提议的标题、标签、时间文字，性格改动的逐句对比。不依赖 React，能单测。
import type { DreamItemView, DreamReportView, PersonaChangeView } from './protocol.ts';

export type Tone = 'new' | 'edit' | 'merge' | 'delete' | 'self';

/** 一条提议的标签和颜色。 */
export function itemTag(item: DreamItemView): { label: string; tone: Tone } {
  if (item.kind === 'persona') return { label: item.before === null ? '性格初稿' : '性格', tone: 'self' };
  if (item.kind === 'mood') return { label: '心情', tone: 'self' };
  if (item.op === 'delete') return { label: '删除', tone: 'delete' };
  if (item.op === 'merge') return { label: '合并', tone: 'merge' };
  return item.before === null ? { label: '新记', tone: 'new' } : { label: '改写', tone: 'edit' };
}

/** 一条提议的标题：记忆用摘要，性格和心情用一句说明。 */
export function itemTitle(item: DreamItemView): string {
  if (item.kind === 'persona') return item.before === null ? '按回答风格写的第一版性格' : '性格长了一点';
  if (item.kind === 'mood') return `写给 ${shortDay(item.day)} 的心情`;
  if (item.op === 'delete') return item.before?.description ?? item.name;
  return item.description ?? item.name;
}

/**
 * 一条记忆提议改的是哪个目录里的哪一条。范围单独拿出来做标签（全局记忆 / 仓库记忆），
 * 仓库的再带上仓库名，最后才是条目的名字——不然「全局 · xxx」和「my-agent · xxx」混在一行，看不出哪个是范围。
 */
export type ItemPlace = { scope: '全局记忆' | '仓库记忆'; project?: string; name: string };

export function itemPlace(item: DreamItemView): ItemPlace | undefined {
  if (item.kind !== 'memory') return undefined;
  if (item.bucket === 'global') return { scope: '全局记忆', name: item.name };
  const project = item.projectName ?? item.projectKey;
  return { scope: '仓库记忆', ...(project ? { project } : {}), name: item.name };
}

/** 更新记录的标题：夜里的按日期，手动的带上时刻。 */
export function reportTitle(report: DreamReportView): string {
  const created = new Date(report.createdAt);
  return report.trigger === 'night' ? `${dayLabel(created)}的整理` : `手动整理 · ${clock(created)}`;
}

/** 这一期看了什么：时间范围、几个会话几问、几问没记上笔记。 */
export function reportScope(report: DreamReportView): string {
  const { sessions, turns, unnoted } = report.stats;
  const range = `${stamp(new Date(report.from))} – ${stamp(new Date(report.to))}`;
  if (turns === 0) return `${range} · 没有对话`;
  return [range, `${sessions} 个会话 ${turns} 问`, ...(unnoted > 0 ? [`其中 ${unnoted} 问没记上笔记，夜里重读了原话`] : [])].join(' · ');
}

export function memoryRecheckReason(item: DreamItemView): string | undefined {
  if (item.kind !== 'memory' || item.state !== 'pending') return undefined;
  if (item.autoError?.includes('摘要已经到上限')) return '旧容量规则拦下的提议';
  if ((item.op !== 'save' && !item.before?.revision) ||
    (item.op === 'merge' && (!item.remove?.length || item.remove.some((entry) => !entry.revision)))) return '旧提议缺少原条目的版本记录';
  return undefined;
}

export function pendingOf(report: DreamReportView): DreamItemView[] {
  return report.items.filter((item) => item.state === 'pending');
}

/** 性格的一次改动是谁改的。 */
export function changeSource(change: PersonaChangeView): string {
  return change.source === 'user' ? '主人改的' : change.source === 'dream' ? '采用了夜里的提议' : '撤回';
}

export type DiffPart = { kind: 'same' | 'add' | 'del'; text: string };

/**
 * 逐句对比两段文字（性格、记忆正文）。中文常常一整段不换行，按句号、问号、叹号、换行切开比按行更看得出改了什么。
 * 句子少（性格 1500 字以内），直接用 LCS。
 */
export function sentenceDiff(before: string, after: string): DiffPart[] {
  const a = sentences(before);
  const b = sentences(after);
  const table: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const parts: DiffPart[] = [];
  const push = (kind: DiffPart['kind'], text: string) => {
    const last = parts.at(-1);
    if (last?.kind === kind) last.text += text;
    else parts.push({ kind, text });
  };
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push('same', a[i]);
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      push('del', a[i++]);
    } else {
      push('add', b[j++]);
    }
  }
  while (i < a.length) push('del', a[i++]);
  while (j < b.length) push('add', b[j++]);
  return parts;
}

function sentences(text: string): string[] {
  // 在句末标点和换行后面切：标点跟着前一句，一个字都不丢。
  return text.split(/(?<=[。！？!?\n])/).filter(Boolean);
}

// ---- 时间 ----

const pad = (value: number) => String(value).padStart(2, '0');

/** 12-15 04:00 */
export function stamp(date: Date): string {
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock(date)}`;
}

function clock(date: Date): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function dayLabel(date: Date): string {
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

/** 2026-12-15 → 12-15 */
export function shortDay(day: string): string {
  return day.slice(5);
}
