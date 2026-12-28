// 跨会话记忆：Markdown 文件，分两个目录。global/ 放跟人走的偏好，projects/<仓库>/ 放某个仓库的约定。
//
// Markdown 是长期记忆的原始记录。全局/仓库决定作用域，常驻/按需独立决定加载方式。
// 按需条目不受目录摘要总量限制；常驻只传完整规则，按需在每一问搜索最新版本。
// 日记、近况和性格心情仍按会话冻结，不把实时记忆塞入固定的 system prompt。
// 撤销：每次写入按会话记进 history/<会话 id>.jsonl，带改动前后的全文。文件后来又被改过就不撤，免得把新内容覆盖掉。
//
// 日记（短期记忆）：每问后同一次抽取顺手记一行「做了什么、结果、还剩什么」，门槛比长期记忆低。
// 仓库会话记进 projects/<仓库>/diary/<日期>.md，自由对话记进 free/diary/<日期>.md；凌晨 4 点前算前一天，14 天后删。
// 仓库会话加载本仓库的日记，自由对话加载自己的日记和各仓库的「近况」（会话标题 + 最新几行日记）。都按字数预算放，不按天数。
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { MemoryChangeView, TimelineItem } from './desktop/protocol.ts';
import { searchMemoryEntries } from './memory-search.ts';

export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];
export type MemoryBucket = 'global' | 'project';
export type MemoryMode = 'always' | 'on-demand';
export type MemoryLoading = { mode?: MemoryMode; rule?: string; aliases?: readonly string[] };

export type MemoryEntry = MemoryLoading & {
  bucket: MemoryBucket;
  name: string;
  type: MemoryType;
  description: string;
  content: string;
  /** frontmatter 里的 updated，YYYY-MM-DD；手写的文件可能没有。 */
  updated: string;
};

/** 抽取模型提议的改动。save 是新建或整条覆盖。 */
export type MemoryAction =
  | (MemoryLoading & { op: 'save'; bucket: MemoryBucket; name: string; type: MemoryType; description: string; content: string })
  | { op: 'delete'; bucket: MemoryBucket; name: string };

type StoredChange = {
  op: MemoryChangeView['op'];
  bucket: MemoryBucket;
  /** 项目目录的键；global 时为 null。 */
  projectKey: string | null;
  name: string;
  description: string;
  /** 改动前后的文件全文；不存在为 null。 */
  before: string | null;
  after: string | null;
};

/**
 * 常驻规则超过上下文预算而未写入；按需条目没有目录总量上限。
 * 也用来读取旧版本的摘要超限记录。
 */
export type MemoryBlocked = {
  bucket: MemoryBucket;
  name: string;
  description: string;
  used: number;
  limit: number;
  budget?: 'always';
};

type HistoryRecord =
  | ({ kind: 'write' } & MemoryWrite)
  | { kind: 'undo'; id: string; timestamp: number };

/** 一次整理的结果。changes 为空、只有 blocked，说明这一问想记的都被拦下了。 */
export type MemoryWrite = { id: string; timestamp: number; changes: StoredChange[]; blocked?: MemoryBlocked[]; failure?: string };
export type ApplyResult = { write?: MemoryWrite; rejected: string[]; covered?: string[] };
export type MemoryExpectation = string | { revision: string } | null;
export type UndoResult = 'undone' | 'missing' | 'conflict';

/** 确认一条提议时，它要改的记忆已经被别的写入改过：照着旧内容写的提议不能再盖上去。 */
export class MemoryConflictError extends Error {}

/** 确认一条提议时，写进去会超过目录上限。 */
export class MemoryFullError extends Error {}

export const MEMORY_LIMITS = {
  /** 一问最多改几条，多出来的丢掉。 */
  actionsPerTurn: 2,
  /**
   * 摘要那一行里描述的字数上限。一行摘要约 40 字固定开销（名字、类型、标点）加描述，写满时一行约 120 字。
   * 英文字段名按字母计字（select_page 算 11 字），带路径/字段名的规则 60 字容易超，2026-12-16 从 60 放到 80。
   */
  descriptionChars: 80,
  /** 单条正文上限。正文不进提示词，只防一条吃掉整次 memory_view。 */
  contentChars: 1500,
  /** 两个作用域各有常驻预算，不能静默截断或降级仍有效的规则。 */
  alwaysChars: 1500,
  ruleChars: 320,
  aliases: 6,
  aliasChars: 48,
  /** 自动召回的正文在两种作用域之间共享预算。 */
  recallChars: 3500,
  recallEntries: 5,
} as const;

export const DIARY_LIMITS = {
  /** 一行日记最多几个字，超出截断。 */
  lineChars: 200,
  /** 磁盘上留几天（按日记日算，含今天）。加载自己的日记、拼近况也只看这个范围。 */
  keepDays: 14,
  /** 凌晨几点之前算前一天：熬夜干的活记在前一天。 */
  dayStartHour: 4,
  /** 自己这一份日记（仓库会话是本仓库，自由对话是自由对话）进上下文的字数预算。 */
  contextChars: 2000,
  /** 最新那天最多占预算的多少，给上一个活跃日留位置。只有一天时不用留。 */
  newestDayShare: 0.6,
  /** 自由对话里各仓库近况的字数预算，以及每个仓库最多放几个会话标题、几行日记。 */
  recentChars: 2000,
  recentTitles: 6,
  recentLines: 3,
  /** 抽取时给模型看今天已经记过的几行，免得重复。 */
  todayChars: 1500,
} as const;

/** 文件名（不含 .md）。手写的条目允许大写；不允许点和斜杠，路径出不了目录。 */
export const MEMORY_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PROJECT_KEY = /^[A-Za-z0-9_-]{1,80}$/;
const DIARY_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** 某一天的日记。lines 是去掉「- 」的每一行，按时间先后。 */
export type DiaryDay = { day: string; lines: string[] };

/** 拼近况用的会话：来自会话列表，只要绑了仓库的。 */
export type RecentSession = { projectRoot: string; title: string; updatedAt: string };
const SESSION_ID = /^[A-Za-z0-9_-]+$/;

// 像密钥的字符串。宁可错拒一条记忆，也不把 key 写进每个会话的 system prompt。
// sk_ / sk- 后面要求带数字：sk_review_model 这类配置名不算。
const SECRET_PATTERNS: RegExp[] = [
  /\b(sk|sk-ant|ghp|gho|github_pat|xox[abp])[_-](?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,}/i,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /(password|passwd|密码|口令)\s*[:：=]\s*\S{6,}/i,
];

export function looksLikeSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

// ---- 文件格式 ----

export function parseMemoryFile(text: string): Omit<MemoryEntry, 'bucket' | 'name'> {
  const normalized = text.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(normalized);
  const fields: Record<string, string> = {};
  if (match) {
    for (const line of match[1].split('\n')) {
      const colon = line.indexOf(':');
      if (colon > 0) fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
    }
  }
  const content = (match ? normalized.slice(match[0].length) : normalized).trim();
  const type = (MEMORY_TYPES as readonly string[]).includes(fields.type ?? '') ? (fields.type as MemoryType) : 'user';
  const description = oneLine(fields.description ?? '') || oneLine(content).slice(0, MEMORY_LIMITS.descriptionChars);
  let aliases: string[] | undefined;
  try { aliases = cleanAliases(JSON.parse(fields.aliases ?? 'null')); } catch { /* 旧文件没有别名也能读。 */ }
  const mode = fields.mode === 'always' || fields.mode === 'on-demand' ? fields.mode : undefined;
  return {
    type, description, content, updated: fields.updated ?? '',
    ...(mode ? { mode } : {}),
    ...(mode === 'always' && fields.rule ? { rule: oneLine(fields.rule) } : {}),
    ...(aliases?.length ? { aliases } : {}),
  };
}

export function cleanAliases(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries = value.filter((item): item is string => typeof item === 'string').map(oneLine)
    .filter((item) => item && item.length <= MEMORY_LIMITS.aliasChars && !looksLikeSecret(item));
  const aliases = [...new Set(entries)].slice(0, MEMORY_LIMITS.aliases);
  return aliases.length > 0 ? aliases : undefined;
}

export function parseMemoryLoading(value: Record<string, unknown>): MemoryLoading {
  const mode = value.mode === 'always' || value.mode === 'on-demand' ? value.mode : undefined;
  const aliases = cleanAliases(value.aliases);
  return {
    ...(mode ? { mode } : {}),
    ...(mode === 'always' && typeof value.rule === 'string' ? { rule: oneLine(value.rule) } : {}),
    ...(aliases ? { aliases } : {}),
  };
}

export function formatMemoryFile(entry: Omit<MemoryEntry, 'bucket' | 'name'>): string {
  const aliases = cleanAliases(entry.aliases);
  const fields = [
    `description: ${oneLine(entry.description)}`, `type: ${entry.type}`, `updated: ${entry.updated}`,
    ...(entry.mode ? [`mode: ${entry.mode}`] : []),
    ...(entry.mode === 'always' && entry.rule ? [`rule: ${oneLine(entry.rule)}`] : []),
    ...(aliases ? [`aliases: ${JSON.stringify(aliases)}`] : []),
  ];
  return `---\n${fields.join('\n')}\n---\n\n${entry.content.trim()}\n`;
}

/**
 * 仓库的目录名：可读的仓库名 + 路径哈希。同一个仓库换过路径会算成新目录，
 * 所以每个目录里还写一份 identity.json（原路径、git remote），启动时按它把分开的合并回一个，见 mergeProjects。
 */
export function projectKey(projectRoot: string): string {
  const hash = createHash('sha256').update(projectRoot).digest('hex').slice(0, 8);
  return `${repoName(projectRoot)}-${hash}`;
}

/** 目录名里可读的那部分：仓库目录名去掉不能进文件名的字符。 */
function repoName(projectRoot: string): string {
  return path.basename(projectRoot).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'repo';
}

/** 一个仓库目录的身份：原路径、git remote、名字。remote 相同就是同一个仓库，哪怕 clone 在不同的地方。 */
export type ProjectIdentity = { root: string; remote: string | null; name: string };

/**
 * 把 git remote 的几种写法统一成 host/组织/仓库：git@host:o/r.git、https://user@host/o/r.git、
 * ssh://git@host:2222/o/r 都变成 host/o/r。认不出就原样返回（小写、去尾部斜杠）。
 */
export function normalizeRemote(url: string): string {
  let text = url.trim();
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  text = text.replace(/^[^@/]+@/, '');
  text = text.replace(/^([^/:]+):\d+\//, '$1/');
  text = text.replace(/^([^/:]+):(?!\/)/, '$1/');
  text = text.replace(/\/+$/, '').replace(/\.git$/i, '');
  return text.toLowerCase();
}

/** 读仓库的 origin remote。只读 .git/config，不跑 git；worktree 的 .git 文件也认。读不到就是 null。 */
export async function gitRemote(projectRoot: string): Promise<string | null> {
  try {
    const dotGit = path.join(projectRoot, '.git');
    const info = await stat(dotGit);
    let configFile = path.join(dotGit, 'config');
    if (!info.isDirectory()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, 'utf8'));
      if (!pointer) return null;
      configFile = path.join(path.resolve(projectRoot, pointer[1].trim()), 'config');
    }
    const config = await readFile(configFile, 'utf8');
    const section = /\[remote "origin"\]([\s\S]*?)(?=\n\[|$)/.exec(config);
    const url = section ? /^\s*url\s*=\s*(.+)$/m.exec(section[1])?.[1]?.trim() : undefined;
    return url ? normalizeRemote(url) : null;
  } catch {
    return null;
  }
}

/** 目录名去掉末尾哈希。identity 里的名字优先。 */
export function projectNameOf(key: string, identity?: ProjectIdentity | null): string {
  return identity?.name ?? key.replace(/-[0-9a-f]{8}$/, '');
}

/**
 * 给模型和界面看的路径。/memories/project 指当前仓库；别的仓库在 /memories/projects/<仓库名> 下，
 * 名字是目录名去掉哈希（重名时才带哈希），见 projectNames。
 */
export function memoryPath(bucket: MemoryBucket, name?: string): string {
  const dir = `/memories/${bucket}`;
  return name ? `${dir}/${name}.md` : dir;
}

/**
 * 旧版目录摘要行格式，用于兼容和回归测试。
 */
export function summaryLine(entry: Pick<MemoryEntry, 'name' | 'type' | 'description'>): string {
  return `- ${entry.name} [${entry.type}] ${entry.description}`;
}

/**
 * 未标注的旧条目用兼容策略读取；新条目按独立的加载标签处理。
 */
export function memoryMode(entry: Pick<MemoryEntry, 'bucket' | 'name' | 'type' | 'mode'>): MemoryMode {
  // 兼容旧 Markdown，不批量改写；保留已有常驻身份，以及明确涉及行使权限的既有约定。
  return entry.mode ?? (entry.bucket === 'global' && (entry.type === 'user' || entry.name === 'no-commit-without-review') ? 'always' : 'on-demand');
}

export function activeMemoryRule(entry: MemoryEntry): string {
  return memoryMode(entry) === 'always' ? entry.rule || entry.content : '';
}

/** 合并提炼可以换说明，但不能悄悄丢掉或改写任一来源的常驻规则。 */
export function preserveMergeRules(entries: readonly MemoryEntry[], loading: MemoryLoading): MemoryLoading {
  const rules = [...new Set(entries.map(activeMemoryRule).map(oneLine).filter(Boolean))];
  if (!rules.length) return loading;
  const proposed = loading.rule;
  const rule = proposed && rules.every((original) => proposed.includes(original)) ? proposed : rules.join('；');
  if (rule.length > MEMORY_LIMITS.ruleChars) throw new MemoryConflictError('合并无法完整保留常驻规则，原条目均未改动');
  return { ...loading, mode: 'always', rule };
}

export function alwaysCharsOf(entries: readonly MemoryEntry[]): number {
  return entries.reduce((sum, entry) => {
    const rule = activeMemoryRule(entry);
    return sum + (rule ? activeRuleLine(entry, rule).length + 1 : 0);
  }, 0);
}

function activeRuleLine(entry: MemoryEntry, rule: string): string {
  return `- ${memoryPath(entry.bucket, entry.name)}：${rule}`;
}

export function formatMemoryContext(global: readonly MemoryEntry[], project: readonly MemoryEntry[] | null): string {
  return [...global, ...(project ?? [])].flatMap((entry) => {
    const rule = activeMemoryRule(entry);
    return rule && !looksLikeSecret(rule) ? [activeRuleLine(entry, rule)] : [];
  }).join('\n');
}

/** 只比较可编辑内容；旧提议只有正文，新提议还核对标签、规则、摘要和别名。 */
export function memoryRevision(entry: Omit<MemoryEntry, 'bucket' | 'name'>): string {
  return createHash('sha256').update(formatMemoryFile(entry)).digest('hex');
}

// ---- 日记 ----

/** 这一刻属于哪一天的日记：凌晨 dayStartHour 点前算前一天。 */
export function diaryDay(date: Date): string {
  return localDate(new Date(date.getTime() - DIARY_LIMITS.dayStartHour * 3_600_000));
}

/** 留得住的最早一天，含当天。日期字符串能直接比大小。 */
export function diaryCutoff(now: Date): string {
  return diaryDay(new Date(now.getTime() - (DIARY_LIMITS.keepDays - 1) * 86_400_000));
}

/** 日记文件里「- 」开头的行。标题和手写的其他内容不算。 */
export function parseDiary(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .flatMap((line) => (line.startsWith('- ') && line.slice(2).trim() ? [line.slice(2).trim()] : []));
}

/**
 * 按字数预算挑进上下文的日记。days 从新到旧；每天从最后一行往前取，取满为止。
 * 最新那天最多占 newestDayShare，上一个活跃日总能分到位置。返回从旧到新，omitted 是那天没放下的行数。
 */
export function pickDiary(days: readonly DiaryDay[], budget: number = DIARY_LIMITS.contextChars): (DiaryDay & { omitted: number })[] {
  const picked: (DiaryDay & { omitted: number })[] = [];
  let remaining = budget;
  for (const [index, day] of days.entries()) {
    let allowance = index === 0 && days.length > 1 ? Math.min(remaining, Math.floor(budget * DIARY_LIMITS.newestDayShare)) : remaining;
    const lines: string[] = [];
    for (let line = day.lines.length - 1; line >= 0; line--) {
      const cost = day.lines[line].length + 3;
      if (cost > allowance) break;
      lines.unshift(day.lines[line]);
      allowance -= cost;
      remaining -= cost;
    }
    if (lines.length > 0) picked.unshift({ day: day.day, lines, omitted: day.lines.length - lines.length });
    if (lines.length < day.lines.length && index > 0) break;
  }
  return picked;
}

export function formatDiarySection(virtualDir: string, days: readonly DiaryDay[]): string | undefined {
  const picked = pickDiary(days);
  if (picked.length === 0) return undefined;
  return [
    `最近的日记（${virtualDir}，每问后自动记的短期记录，${DIARY_LIMITS.keepDays} 天后删，可能已经过时）：`,
    ...picked.map((day) => [`${day.day}${day.omitted > 0 ? `（更早的 ${day.omitted} 行没放进来）` : ''}`, ...day.lines.map((line) => `- ${line}`)].join('\n')),
  ].join('\n');
}

/** 仓库目录名 → 给模型看的仓库名：去掉末尾哈希；两个目录去掉哈希后重名就都用完整目录名。 */
export function projectNames(keys: Iterable<string>): Map<string, string> {
  const unique = [...new Set(keys)];
  const base = (key: string) => key.replace(/-[0-9a-f]{8}$/, '');
  const counts = new Map<string, number>();
  for (const key of unique) counts.set(base(key), (counts.get(base(key)) ?? 0) + 1);
  return new Map(unique.map((key) => [key, counts.get(base(key)) === 1 ? base(key) : key]));
}

/** 一个仓库在近况里的素材。titles 和 lines 都从新到旧。 */
export type RecentProject = { name: string; latest: string; titles: { day: string; title: string }[]; lines: { day: string; line: string }[] };

/** 自由对话里的「近况」：最近活跃的仓库在前，放到 recentChars 为止，放不下的只列名字。 */
export function formatRecent(projects: readonly RecentProject[]): string | undefined {
  if (projects.length === 0) return undefined;
  const short = (day: string) => day.slice(5);
  const header = `近况（最近 ${DIARY_LIMITS.keepDays} 天在各仓库做的事，最近活跃的在前。会话标题来自会话列表，日记是每问后自动记的，都可能已经过时；要细节用 memory_view 看 /memories/projects/<仓库>）：`;
  const blocks: string[] = [];
  const skipped: string[] = [];
  let used = header.length;
  for (const project of [...projects].sort((a, b) => b.latest.localeCompare(a.latest) || a.name.localeCompare(b.name))) {
    const block = [
      `${project.name}（最近 ${short(project.latest)}）`,
      ...(project.titles.length > 0 ? [`会话：${project.titles.map((item) => `${short(item.day)} ${item.title}`).join('；')}`] : []),
      ...[...project.lines].reverse().map((item) => `- ${short(item.day)} ${item.line}`),
    ].join('\n');
    if (skipped.length === 0 && used + block.length + 2 <= DIARY_LIMITS.recentChars) {
      blocks.push(block);
      used += block.length + 2;
    } else {
      skipped.push(project.name);
    }
  }
  return [header, ...blocks, ...(skipped.length > 0 ? [`放不下的仓库：${skipped.join('、')}`] : [])].join('\n\n');
}

// ---- 存储 ----

export class MemoryStore {
  #chain: Promise<void> = Promise.resolve();
  #entryCache = new Map<string, Map<string, { stamp: string; entry: MemoryEntry }>>();

  constructor(readonly root: string) {}

  /** 这个仓库的身份文件；没有就是 null。 */
  async identity(key: string): Promise<ProjectIdentity | null> {
    const text = await readIfPresent(path.join(this.root, 'projects', key, 'identity.json'));
    if (!text) return null;
    try {
      const value = JSON.parse(text) as Partial<ProjectIdentity>;
      if (typeof value.root !== 'string' || typeof value.name !== 'string') return null;
      return { root: value.root, name: value.name, remote: typeof value.remote === 'string' ? value.remote : null };
    } catch {
      return null;
    }
  }

  /**
   * 记一次这个仓库的身份：原路径、git remote、名字。在写记忆、写日记时顺手写，
   * 换过路径的仓库靠它在启动时合并回同一个目录（见 mergeProjects）。写不上不影响记忆本身。
   */
  async touchIdentity(projectRoot: string): Promise<void> {
    const key = projectKey(projectRoot);
    const file = path.join(this.root, 'projects', key, 'identity.json');
    const next: ProjectIdentity = { root: projectRoot, remote: await gitRemote(projectRoot), name: repoName(projectRoot) };
    try {
      const existing = await readIfPresent(file);
      if (existing) {
        const old = JSON.parse(existing) as Partial<ProjectIdentity>;
        if (old.root === next.root && (old.remote ?? null) === next.remote && old.name === next.name) return;
      }
      await mkdir(path.dirname(file), { recursive: true });
      await writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
    } catch {
      // 身份文件只是辅助信息，写不上不该挡住记忆。
    }
  }

  /**
   * 把同一个仓库被拆开的目录合并回一个。仓库换过路径就会多出一个目录，这里按名字分组：
   * - 同名、且知道的两个 remote 相同（或者都没记录 remote）→ 合成一个，日记按日期并起来；
   * - 同名但 remote 不同 → 是另一个仓库，保持分开；
   * - 条目重名时 updated 新的留下，旧的进备份。
   * 合并前整个旧目录挪进 backups/<时间戳>/，能手工找回。保留的那个是最近还在用的目录。
   */
  async mergeProjects(now = new Date()): Promise<{ name: string; kept: string; removed: string[]; entries: number; diaryDays: number }[]> {
    return this.#locked(async () => {
      const keys = await this.#projectKeys();
      const byName = new Map<string, { key: string; identity: ProjectIdentity | null; latest: string }[]>();
      for (const key of keys) {
        const identity = await this.identity(key);
        const name = projectNameOf(key, identity);
        // 最近还在用：最新那天的日记，或者最近更新过的一条记忆。
        const [days, entries] = await Promise.all([
          this.#diaryFiles(path.join(this.root, 'projects', key, 'diary')),
          this.#listDir(path.join(this.root, 'projects', key), 'project'),
        ]);
        const latest = [days[0] ?? '', ...entries.map((entry) => entry.updated)].sort().at(-1) ?? '';
        byName.set(name, [...(byName.get(name) ?? []), { key, identity, latest }]);
      }
      const stamp = `${localDate(now)}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
      const report: { name: string; kept: string; removed: string[]; entries: number; diaryDays: number }[] = [];
      for (const [name, group] of byName) {
        if (group.length < 2) continue;
        // 知道的两个 remote 不一样：不是同一个仓库，别合并。
        const remotes = new Set(group.flatMap((item) => (item.identity?.remote ? [item.identity.remote] : [])));
        if (remotes.size > 1) continue;
        // 老路径优先判断「最近在用」：日记最新 > 目录名里的哈希顺序，稳定且可预测。
        const kept = [...group].sort((a, b) => b.latest.localeCompare(a.latest) || a.key.localeCompare(b.key))[0];
        const target = path.join(this.root, 'projects', kept.key);
        let entries = 0;
        let diaryDays = 0;
        const removed: string[] = [];
        for (const item of group) {
          if (item.key === kept.key) continue;
          const from = path.join(this.root, 'projects', item.key);
          entries += await this.#mergeProjectEntries(from, target);
          diaryDays += await this.#mergeDiaryDir(path.join(from, 'diary'), path.join(target, 'diary'));
          const parked = path.join(this.root, 'backups', `merge-${stamp}`, item.key);
          await mkdir(path.dirname(parked), { recursive: true });
          await rename(from, parked);
          removed.push(item.key);
        }
        // 留着的那份如果没身份文件，用合并进来的补上（取第一个有 root 的）。
        if (!(await this.identity(kept.key))) {
          const source = group.map((item) => item.identity).find((identity): identity is ProjectIdentity => Boolean(identity));
          if (source) {
            await mkdir(target, { recursive: true });
            await writeAtomic(path.join(target, 'identity.json'), `${JSON.stringify({ ...source, name }, null, 2)}\n`);
          }
        }
        report.push({ name, kept: kept.key, removed, entries, diaryDays });
      }
      return report;
    });
  }

  /** 把一个项目目录里的条目并进另一个：重名时 updated 新的留下。返回并了几条。 */
  async #mergeProjectEntries(from: string, to: string): Promise<number> {
    const entries = await this.#listDir(from, 'project');
    let merged = 0;
    for (const entry of entries) {
      const target = path.join(to, `${entry.name}.md`);
      const existing = await readIfPresent(target);
      if (existing !== null) {
        const old = parseMemoryFile(existing);
        if (old.updated >= entry.updated) continue;
      }
      await mkdir(to, { recursive: true });
      await writeAtomic(target, formatMemoryFile(entry));
      merged += 1;
    }
    return merged;
  }

  /** 把两边的日记按日期并起来：同一行只留一次，按时刻排。返回并了几天。 */
  async #mergeDiaryDir(from: string, to: string): Promise<number> {
    const days = await this.#diaryFiles(from);
    for (const day of days) {
      const incoming = (await readIfPresent(path.join(from, `${day}.md`)) ?? '')
        .split('\n')
        .filter((line) => line.startsWith('- '));
      if (incoming.length === 0) continue;
      const target = path.join(to, `${day}.md`);
      const existing = (await readIfPresent(target)) ?? '';
      const lines = new Set([...existing.split('\n').filter((line) => line.startsWith('- ')), ...incoming]);
      const sorted = [...lines].sort((a, b) => a.localeCompare(b));
      await mkdir(to, { recursive: true });
      await writeAtomic(target, `# ${day}\n\n${sorted.join('\n')}\n`);
    }
    return days.length;
  }

  async list(bucket: MemoryBucket, projectRoot: string | null): Promise<MemoryEntry[]> {
    const dir = this.#bucketDir(bucket, projectRoot);
    return dir ? this.#listDir(dir, bucket) : [];
  }

  /** 按仓库目录名列。夜里整理和记忆页手上只有目录名，没有仓库路径。 */
  async listAt(bucket: MemoryBucket, key: string | null): Promise<MemoryEntry[]> {
    const dir = this.#bucketDirAt(bucket, key);
    return dir ? this.#listDir(dir, bucket) : [];
  }

  /** 有长期记忆或日记的仓库：目录名、给人看的名字、长期记忆。最近有日记的在前。 */
  async projects(): Promise<{ key: string; name: string; entries: MemoryEntry[]; latestDiary: string }[]> {
    const keys = await this.#projectKeys();
    const names = projectNames(keys);
    const rows: { key: string; name: string; entries: MemoryEntry[]; latestDiary: string }[] = [];
    for (const key of keys) {
      const dir = path.join(this.root, 'projects', key);
      const [entries, days, identity] = await Promise.all([
        this.#listDir(dir, 'project'),
        this.#diaryFiles(path.join(dir, 'diary')),
        this.identity(key),
      ]);
      if (entries.length === 0 && days.length === 0) continue;
      rows.push({ key, name: identity?.name ?? names.get(key)!, entries, latestDiary: days[0] ?? '' });
    }
    return rows.sort((a, b) => b.latestDiary.localeCompare(a.latestDiary) || a.name.localeCompare(b.name));
  }

  /** 某个仓库（key 为 null 是自由对话）留着的日记，从新到旧。 */
  async diaryAt(key: string | null, now = new Date()): Promise<DiaryDay[]> {
    if (key !== null && !PROJECT_KEY.test(key)) return [];
    return this.#readDiary(key === null ? this.#diaryDir(null) : path.join(this.root, 'projects', key, 'diary'), now);
  }

  async #listDir(dir: string, bucket: MemoryBucket): Promise<MemoryEntry[]> {
    const files = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    const names = files.filter((file) => file.isFile() && file.name.endsWith('.md')).map((file) => file.name.slice(0, -3)).filter((name) => MEMORY_NAME.test(name)).sort();
    const previous = this.#entryCache.get(dir);
    const current = new Map<string, { stamp: string; entry: MemoryEntry }>();
    const entries: MemoryEntry[] = [];
    // 分小批并发检查文件指纹：规模增长时不串行等上千次 stat，也不一下开上千个文件。
    for (let start = 0; start < names.length; start += 32) {
      const batch = await Promise.all(names.slice(start, start + 32).map(async (name) => {
        const file = path.join(dir, `${name}.md`);
        try {
          const info = await stat(file, { bigint: true });
          const stamp = `${info.ino}/${info.size}/${info.mtimeNs}/${info.ctimeNs}`;
          const cached = previous?.get(name);
          if (cached?.stamp === stamp) return cached;
          const entry: MemoryEntry = { bucket, name, ...parseMemoryFile(await readFile(file, 'utf8')) };
          return looksLikeSecret(`${entry.description}\n${entry.rule ?? ''}\n${entry.content}`) ? undefined : { stamp, entry };
        } catch {
          return undefined; // 个别文件读不了，不挡其他记忆。
        }
      }));
      for (const item of batch) if (item) {
        current.set(item.entry.name, item);
        entries.push(item.entry);
      }
    }
    if (current.size) this.#entryCache.set(dir, current);
    else this.#entryCache.delete(dir);
    return entries;
  }

  /** 会话固定部分只保留日记和近况，长期记忆按轮实时读取。 */
  async context(projectRoot: string | null, options: { sessions?: readonly RecentSession[]; now?: Date } = {}): Promise<string> {
    const now = options.now ?? new Date();
    const [diary, recent] = await Promise.all([
      this.#readDiary(this.#diaryDir(projectRoot), now),
      projectRoot ? Promise.resolve(undefined) : this.#recent(options.sessions ?? [], now),
    ]);
    return [recent, formatDiarySection(projectRoot ? '/memories/project/diary' : '/memories/free/diary', diary)].filter(Boolean).join('\n\n');
  }

  async turnContext(projectRoot: string | null, query: string): Promise<string> {
    const [global, project] = await Promise.all([this.list('global', null), this.list('project', projectRoot)]);
    const rules = formatMemoryContext(global, project);
    const hits = searchMemoryEntries([...global, ...project].filter((entry) => memoryMode(entry) === 'on-demand'), query, MEMORY_LIMITS.recallEntries);
    let budget: number = MEMORY_LIMITS.recallChars;
    const recalled: string[] = [];
    for (const { entry } of hits) {
      const text = `${memoryPath(entry.bucket, entry.name)} · ${entry.description}\n${entry.content}`;
      if (text.length + 2 > budget) continue;
      budget -= text.length + 2;
      recalled.push(text);
    }
    return [rules && `常驻约定（完整规则）：\n${rules}`, recalled.length > 0 && `本轮按需找到的资料：\n${recalled.join('\n\n')}`].filter(Boolean).join('\n\n');
  }

  async search(query: string, projectRoot: string | null, scope?: string): Promise<string> {
    let entries: MemoryEntry[];
    if (!scope) entries = [...await this.list('global', null), ...await this.list('project', projectRoot)];
    else if (scope === '/memories/global') entries = await this.list('global', null);
    else if (scope === '/memories/project' && projectRoot) entries = await this.list('project', projectRoot);
    else if (scope.startsWith('/memories/projects/')) entries = await this.listAt('project', await this.#resolveProject(scope.slice('/memories/projects/'.length)));
    else throw new Error('请选择 /memories/global、/memories/project 或 /memories/projects/<仓库>');
    const hits = searchMemoryEntries(entries, query, MEMORY_LIMITS.recallEntries);
    return hits.map(({ entry }) => {
      const base = scope?.startsWith('/memories/projects/') ? scope : memoryPath(entry.bucket);
      return `${base}/${entry.name}.md · ${memoryMode(entry) === 'always' ? '常驻' : '按需'} · ${entry.description}`;
    }).join('\n') || '没有找到相关长期记忆。可换任务词、文件名或别名再查。';
  }

  /** 旧版本只在明确查询时读取，不进当前检索。删条目后不再取回它的旧正文。 */
  async #revisions(bucket: MemoryBucket, dir: string, name: string): Promise<string> {
    const current = (await this.#listDir(dir, bucket)).find((entry) => entry.name === name);
    if (!current) return '这条记忆当前不存在。';
    const files = await readdir(path.join(this.root, 'history'), { withFileTypes: true }).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    const file = path.join(dir, `${name}.md`);
    const revisions: { at: number; text: string }[] = [];
    let createdAt = -Infinity;
    for (const item of files) {
      if (!item.isFile() || !item.name.endsWith('.jsonl')) continue;
      const id = item.name.slice(0, -6);
      if (!SESSION_ID.test(id)) continue;
      for (const record of await this.#readHistory(id)) {
        if (record.kind !== 'write' || !Number.isFinite(record.timestamp) || Math.abs(record.timestamp) > 8.64e15) continue;
        for (const change of record.changes) {
          if (!change || this.#changeFile(change) !== file) continue;
          if (change.op === 'delete') createdAt = Math.max(createdAt, record.timestamp);
          if (change.op === 'update' && typeof change.before === 'string') revisions.push({ at: record.timestamp, text: change.before });
        }
      }
    }
    const used = new Set([memoryRevision(current)]);
    const blocks: string[] = [];
    for (const { at, text } of revisions.sort((a, b) => b.at - a.at)) {
      if (at < createdAt) continue;
      const entry = parseMemoryFile(text);
      const revision = memoryRevision(entry);
      if (used.has(revision) || looksLikeSecret(text)) continue;
      used.add(revision);
      blocks.push(`${new Date(at).toISOString()} 被替换的版本 · ${entry.description}\n${[entry.rule, entry.content].filter(Boolean).join('\n')}`);
      if (blocks.length === 5) break;
    }
    return blocks.length ? `以下只是旧版本，不代表现行约定。\n\n${blocks.join('\n\n')}` : '没有保留的旧版本。';
  }

  /**
   * memory_view 的虚拟路径：
   * /memories/global[/<名字>.md]、/memories/project[/<名字>.md | /diary[/<日期>.md]]（当前仓库）、
   * /memories/projects[/<仓库>[/<名字>.md | /diary[/<日期>.md]]]（所有仓库）、/memories/free[/diary[/<日期>.md]]（自由对话的日记）。
   */
  async view(virtualPath: string, projectRoot: string | null): Promise<string> {
    const target = virtualPath.trim().replace(/\/+$/, '') || '/memories';
    if (target === '/memories') {
      return [
        '/memories/global：跟人走的长期记忆，所有会话都能看到',
        projectRoot ? '/memories/project：这个仓库的长期记忆，日记在 /memories/project/diary' : '（这个会话没有绑定仓库，没有 /memories/project）',
        '/memories/projects：所有仓库的长期记忆和日记，按仓库分',
        '/memories/free/diary：自由对话（没绑仓库）的日记',
        '/memories/self：小黑自己的性格（persona.md）和心情（mood.md）',
      ].join('\n');
    }
    const pathError = () =>
      new Error(`路径不对：${virtualPath}。用 /memories、/memories/global/<名字>.md、/memories/projects/<仓库>/diary/<日期>.md 这类路径`);
    const selfMatch = /^\/memories\/self(?:\/(persona|mood)\.md)?$/.exec(target);
    if (selfMatch) {
      const read = async (name: string) => {
        const text = await readIfPresent(path.join(this.root, 'self', `${name}.md`));
        return text === null ? null : text.replace(/^---\n[\s\S]*?\n---\n?/, '').trim() || null;
      };
      if (!selfMatch[1]) {
        const [persona, mood] = await Promise.all([read('persona'), read('mood')]);
        return [
          `/memories/self/persona.md：${persona ? `性格，${persona.length} 字` : '还没有自己写过，现在用的是内置的默认性格'}`,
          `/memories/self/mood.md：${mood ? '最近一次确认的心情' : '还没有'}`,
        ].join('\n');
      }
      const text = await read(selfMatch[1]);
      if (text === null) {
        throw new Error(selfMatch[1] === 'persona' ? `${target} 还没有自己写过，现在用的是内置的默认性格（每次会话都带着）` : `${target} 还没有`);
      }
      return `${target}\n\n${text}`;
    }
    const match = /^\/memories\/(global|project|projects|free)(?:\/(.+))?$/.exec(target);
    if (!match) throw pathError();
    let rest = match[2] ?? '';
    let base = `/memories/${match[1]}`;
    const bucket: MemoryBucket = match[1] === 'global' ? 'global' : 'project';
    let dir: string | undefined;
    let diaryDir: string | undefined;
    if (match[1] === 'global') {
      dir = path.join(this.root, 'global');
    } else if (match[1] === 'free') {
      diaryDir = this.#diaryDir(null);
    } else {
      let key: string;
      if (match[1] === 'project') {
        if (!projectRoot) throw new Error('这个会话没有绑定仓库，没有 /memories/project；别的仓库用 /memories/projects 看');
        key = projectKey(projectRoot);
      } else {
        if (!rest) return this.#viewProjects();
        const [name, ...remainder] = rest.split('/');
        key = await this.#resolveProject(name);
        base = `${base}/${name}`;
        rest = remainder.join('/');
      }
      dir = path.join(this.root, 'projects', key);
      diaryDir = path.join(dir, 'diary');
    }

    const entryMatch = /^([^/]+)\.md$/.exec(rest);
    const historyMatch = /^history\/([^/]+)\.md$/.exec(rest);
    if (historyMatch && dir && MEMORY_NAME.test(historyMatch[1])) return this.#revisions(bucket, dir, historyMatch[1]);
    const diaryMatch = /^diary(?:\/([^/]+)\.md)?$/.exec(rest);
    if (!rest) {
      const entries = dir ? await this.#listDir(dir, bucket) : [];
      const days = diaryDir ? await this.#diaryFiles(diaryDir) : [];
      if (entries.length === 0 && days.length === 0) return `${base} 里还没有记忆`;
      return [
        ...entries.map((entry) => `${base}/${entry.name}.md [${entry.type}] ${entry.description}`),
        ...(days.length > 0 ? [`${base}/diary：日记 ${days.length} 天，最近 ${days[0]}`] : []),
      ].join('\n');
    }
    if (diaryMatch && diaryDir) {
      const days = await this.#diaryFiles(diaryDir);
      if (!diaryMatch[1]) return days.length === 0 ? `${base}/diary 里还没有日记` : days.map((day) => `${base}/diary/${day}.md`).join('\n');
      if (!DIARY_DAY.test(diaryMatch[1])) throw pathError();
      const text = await readIfPresent(path.join(diaryDir, `${diaryMatch[1]}.md`));
      if (text === null) throw new Error(`没有这一天的日记：${target}。日记只留 ${DIARY_LIMITS.keepDays} 天，用 memory_view 看 ${base}/diary 的列表`);
      return `${target}\n\n${text.trim()}`;
    }
    if (entryMatch && dir) {
      const entry = (await this.#listDir(dir, bucket)).find((item) => item.name === entryMatch[1]);
      if (!entry) throw new Error(`没有这条记忆：${target}。可能已经被删掉，用 memory_view 看 ${base} 的列表`);
      return `${target}\n类型：${entry.type}　加载：${memoryMode(entry) === 'always' ? '常驻' : '按需'}　更新：${entry.updated || '未知'}\n摘要：${entry.description}${entry.rule ? `\n常驻规则：${entry.rule}` : ''}\n\n${entry.content}`;
    }
    throw pathError();
  }

  /** 记一行日记。空的、像密钥的不记，返回 undefined。顺手清掉这个目录里过期的日记。 */
  async appendDiary(projectRoot: string | null, text: string, now = new Date()): Promise<string | undefined> {
    const clean = oneLine(text);
    const line = clean.length > DIARY_LIMITS.lineChars ? `${clean.slice(0, DIARY_LIMITS.lineChars - 1)}…` : clean;
    if (!line || looksLikeSecret(line)) return undefined;
    if (projectRoot) await this.touchIdentity(projectRoot);
    return this.#locked(async () => {
      const dir = this.#diaryDir(projectRoot);
      const day = diaryDay(now);
      const file = path.join(dir, `${day}.md`);
      const entry = `- ${clockTime(now)} ${line}`;
      await mkdir(dir, { recursive: true });
      const existing = await readIfPresent(file);
      const prefix = existing === null ? `# ${day}\n\n` : existing.endsWith('\n') || existing === '' ? '' : '\n';
      await writeFile(file, `${prefix}${entry}\n`, { encoding: 'utf8', flag: 'a' });
      await this.#pruneDiaryDir(dir, now);
      return entry.slice(2);
    });
  }

  /** 今天已经记过的日记（最新的几行），给抽取模型对照，免得重复记。 */
  async diaryToday(projectRoot: string | null, now = new Date()): Promise<string[]> {
    const text = await readIfPresent(path.join(this.#diaryDir(projectRoot), `${diaryDay(now)}.md`));
    const lines = text === null ? [] : parseDiary(text);
    const kept: string[] = [];
    let used = 0;
    for (let index = lines.length - 1; index >= 0 && used + lines[index].length <= DIARY_LIMITS.todayChars; index--) {
      kept.unshift(lines[index]);
      used += lines[index].length;
    }
    return kept;
  }

  /** 清掉所有目录里过期的日记。Host 启动时跑一次：很久没碰的仓库不会再触发写入时的清理。 */
  async pruneDiaries(now = new Date()): Promise<void> {
    await this.#locked(async () => {
      const dirs = [this.#diaryDir(null), ...(await this.#projectKeys()).map((key) => path.join(this.root, 'projects', key, 'diary'))];
      for (const dir of dirs) await this.#pruneDiaryDir(dir, now);
    });
  }

  /** 整理模型判定覆盖后，复核它实际看过的版本；应用内的改写和状态提交不能交错。 */
  async withCurrentRevision(bucket: MemoryBucket, key: string | null, name: string, revision: string, commit?: () => Promise<void>): Promise<boolean> {
    return this.#locked(async () => {
      const dir = this.#bucketDirAt(bucket, key);
      if (!dir || !MEMORY_NAME.test(name)) return false;
      const text = await readIfPresent(path.join(dir, `${name}.md`));
      if (text === null || memoryRevision(parseMemoryFile(text)) !== revision) return false;
      await commit?.();
      return true;
    });
  }

  /** 当场写入发生冲突之类的可重试失败，回到时间线也能看见。 */
  async recordFailure(sessionId: string, failure: string, now: Date): Promise<MemoryWrite> {
    const write = { id: `mem-${randomUUID().replaceAll('-', '')}`, timestamp: now.getTime(), changes: [], failure };
    await this.#locked(() => this.#appendHistory(sessionId, { kind: 'write', ...write }));
    return write;
  }

  /** 校验并写入一问的改动。不合规的跳过，理由放进 rejected。全都没写时 write 为空。 */
  async apply(sessionId: string, projectRoot: string | null, actions: readonly MemoryAction[], now = new Date()): Promise<ApplyResult> {
    if (projectRoot) await this.touchIdentity(projectRoot);
    return this.#locked(() => this.#apply(sessionId, projectRoot ? projectKey(projectRoot) : null, actions, now, MEMORY_LIMITS.actionsPerTurn));
  }

  /**
   * 主人确认了夜里整理的一条提议：按仓库目录名写，写入历史记在 historyId 下（撤销靠它）。
   * expected 是提议时看到的正文（键是「bucket/name」，没有这条记忆是 null）：
   * 任何一条和磁盘上的对不上，整条提议都不写，抛 MemoryConflictError。合并是「覆盖一条 + 删掉另一条」，要么都写要么都不写。
   */
  async applyReviewed(
    historyId: string,
    key: string | null,
    actions: readonly MemoryAction[],
    expected: ReadonlyMap<string, MemoryExpectation>,
    now = new Date(),
    options: { reportBlocked?: boolean; merge?: boolean } = {},
  ): Promise<ApplyResult> {
    return this.#locked(async () => {
      const basis = new Map<string, MemoryEntry>();
      const keyOf = ({ bucket, name }: MemoryAction) => `${bucket}/${name}`;
      for (const action of actions) {
        const want = expected.get(keyOf(action));
        if (want === undefined) continue;
        const dir = this.#bucketDirAt(action.bucket, key);
        const before = dir && MEMORY_NAME.test(action.name) ? await readIfPresent(path.join(dir, `${action.name}.md`)) : null;
        const current = before === null ? null : parseMemoryFile(before);
        const matches = want === null ? current === null : current !== null &&
          (typeof want === 'string' ? current.content === want.trim() : memoryRevision(current) === want.revision);
        if (!matches) {
          throw new MemoryConflictError(`${memoryPath(action.bucket, action.name)} 在提议之后又改过了`);
        }
        if (current) basis.set(keyOf(action), { ...current, bucket: action.bucket, name: action.name });
      }
      const merged = options.merge ? actions.map((action) => {
        if (action.op !== 'save') return action;
        const sources = actions.filter((source) => source.bucket === action.bucket && (source.op === 'delete' || source.name === action.name))
          .flatMap((source) => basis.get(keyOf(source)) ?? []);
        return { ...action, ...preserveMergeRules(sources, action) };
      }) : actions;
      return this.#apply(historyId, key, merged, now, actions.length, { reviewed: true, reportBlocked: options.reportBlocked });
    });
  }

  async #apply(sessionId: string, projectKeyValue: string | null, actions: readonly MemoryAction[], now: Date, maxActions: number, options: { reviewed?: boolean; reportBlocked?: boolean } = {}): Promise<ApplyResult> {
    const rejected: string[] = [];
    const blocked: MemoryBlocked[] = [];
    const covered: string[] = [];
    const changes: StoredChange[] = [];
    const staged: { file: string; change: StoredChange }[] = [];
    const directories = new Map<MemoryBucket, Map<string, MemoryEntry>>();
    const id = `mem-${randomUUID().replaceAll('-', '')}`;
    const timestamp = now.getTime();
    const updated = localDate(now);
    try {
      for (const [index, action] of actions.entries()) {
        const label = memoryPath(action.bucket, action.name);
        if (index >= maxActions) {
          rejected.push(`${label}：一问最多改 ${maxActions} 条`);
          continue;
        }
        const problem = validateAction(action, projectKeyValue !== null);
        if (problem) {
          rejected.push(`${label}：${problem}`);
          continue;
        }
        const dir = this.#bucketDirAt(action.bucket, projectKeyValue)!;
        const file = path.join(dir, `${action.name}.md`);
        const earlier = staged.findLast((entry) => entry.file === file);
        const before = earlier ? earlier.change.after : await readIfPresent(file);
        const previous = before === null ? undefined : { bucket: action.bucket, name: action.name, ...parseMemoryFile(before) };
        const key = action.bucket === 'project' ? projectKeyValue : null;
        let entries = directories.get(action.bucket);
        if (!entries) {
          entries = new Map((await this.listAt(action.bucket, projectKeyValue)).map((entry) => [entry.name, entry]));
          directories.set(action.bucket, entries);
        }

        if (action.op === 'delete') {
          if (before === null) {
            rejected.push(`${label}：没有这条记忆`);
            continue;
          }
          entries.delete(action.name);
          staged.push({ file, change: { op: 'delete', bucket: action.bucket, projectKey: key, name: action.name, description: previous!.description, before, after: null } });
          continue;
        }

        const mode = action.mode ?? (previous ? memoryMode(previous) : 'on-demand');
        const unchangedRule = !action.mode && previous && (!previous.rule || previous.content === action.content.trim())
          ? previous.rule || action.content.trim() : undefined;
        const rule = mode === 'always' ? action.rule || unchangedRule : undefined;
        const entry: MemoryEntry = {
          bucket: action.bucket, name: action.name, type: action.type, description: oneLine(action.description), content: action.content.trim(), updated,
          mode, ...(rule ? { rule } : {}), aliases: cleanAliases(action.aliases) ?? previous?.aliases,
        };
        if (mode === 'always' && (!rule || (rule.length > MEMORY_LIMITS.ruleChars && rule !== previous?.content))) {
          rejected.push(`${label}：常驻需要一条不超过 ${MEMORY_LIMITS.ruleChars} 字的完整规则`);
          continue;
        }
        if (previous && sameMemory(previous, entry)) {
          if (actions.length === 1) covered.push(label);
          continue;
        }
        const others = [...entries.values()].filter((item) => item.name !== action.name);
        const duplicate = !previous && others.find((item) => item.content === entry.content && memoryMode(item) === mode &&
          activeMemoryRule(item) === activeMemoryRule(entry) && (item.description === entry.description || entry.content.length >= 32));
        if (duplicate) {
          covered.push(memoryPath(action.bucket, duplicate.name));
          continue;
        }
        const used = alwaysCharsOf(others);
        const line = alwaysCharsOf([entry]);
        const limit = MEMORY_LIMITS.alwaysChars;
        if (line > 0 && used + line > limit && line > alwaysCharsOf(previous ? [previous] : [])) {
          const reason = `${label}：常驻规则将超过上下文预算（${used + line}/${limit} 字），按需记忆不受限制`;
          if (options.reviewed && !options.reportBlocked) throw new MemoryFullError(reason);
          rejected.push(reason);
          blocked.push({ bucket: action.bucket, name: action.name, description: entry.description, used, limit, budget: 'always' });
          continue;
        }
        const after = formatMemoryFile(entry);
        entries.set(action.name, entry);
        staged.push({ file, change: { op: before === null ? 'create' : 'update', bucket: action.bucket, projectKey: key, name: action.name, description: entry.description, before, after } });
      }
      // 含删除的合并只要有一步未通过就不动；彼此独立的显式新增不因另一条超常驻预算而搁置。
      const safeToCommit = !options.reviewed || !(rejected.length || covered.length) ||
        (options.reportBlocked && rejected.length === blocked.length && actions.every((action) => action.op === 'save'));
      for (const { file, change } of safeToCommit ? staged : []) {
        if (change.after === null) await unlink(file);
        else {
          await mkdir(path.dirname(file), { recursive: true });
          await writeAtomic(file, change.after);
        }
        changes.push(change);
      }
    } finally {
      // 写到一半出错也要把已经落盘的那几条记下来，撤销才找得到。被拦下的也记一笔：重开会话后提示还在。
      if (changes.length > 0 || blocked.length > 0) {
        await this.#appendHistory(sessionId, { kind: 'write', id, timestamp, changes, ...(blocked.length > 0 ? { blocked } : {}) });
      }
    }
    const result: ApplyResult = { rejected, ...(covered.length ? { covered } : {}) };
    if (changes.length || blocked.length) result.write = { id, timestamp, changes, ...(blocked.length ? { blocked } : {}) };
    return result;
  }

  /** 撤销一次写入。任何一个文件在那之后又被改过，就整条不撤，返回 conflict。 */
  async undo(sessionId: string, writeId: string): Promise<UndoResult> {
    return this.#locked(async () => {
      const records = await this.#readHistory(sessionId);
      const write = records.find((record): record is Extract<HistoryRecord, { kind: 'write' }> => record.kind === 'write' && record.id === writeId);
      if (!write || records.some((record) => record.kind === 'undo' && record.id === writeId)) return 'missing';

      // 同一个文件一次写了两遍时，撤回到第一遍之前，检查最后一遍之后。
      const files = new Map<string, { before: string | null; after: string | null }>();
      for (const change of write.changes) {
        const file = this.#changeFile(change);
        if (!file) return 'missing';
        const known = files.get(file);
        files.set(file, { before: known ? known.before : change.before, after: change.after });
      }
      for (const [file, { after }] of files) {
        if ((await readIfPresent(file)) !== after) return 'conflict';
      }
      for (const [file, { before }] of files) {
        if (before === null) await unlinkIfPresent(file);
        else {
          await mkdir(path.dirname(file), { recursive: true });
          await writeAtomic(file, before);
        }
      }
      await this.#appendHistory(sessionId, { kind: 'undo', id: writeId, timestamp: Date.now() });
      return 'undone';
    });
  }

  /** 这个会话里的记忆改动，按时间线条目给界面。 */
  async timeline(sessionId: string): Promise<Extract<TimelineItem, { kind: 'memory' }>[]> {
    const records = await this.#readHistory(sessionId);
    const undone = new Set(records.filter((record) => record.kind === 'undo').map((record) => record.id));
    return records
      .filter((record): record is Extract<HistoryRecord, { kind: 'write' }> => record.kind === 'write')
      .map((record) => memoryItem(record, undone.has(record.id) ? 'undone' : 'saved'));
  }

  /** 删会话时清掉它的写入历史。记忆本身不动：它们跟人或仓库走，不跟会话走。 */
  async forgetSession(sessionId: string): Promise<void> {
    await unlinkIfPresent(this.#historyFile(sessionId));
  }

  #bucketDir(bucket: MemoryBucket, projectRoot: string | null): string | undefined {
    return this.#bucketDirAt(bucket, projectRoot ? projectKey(projectRoot) : null);
  }

  #bucketDirAt(bucket: MemoryBucket, key: string | null): string | undefined {
    if (bucket === 'global') return path.join(this.root, 'global');
    return key && PROJECT_KEY.test(key) ? path.join(this.root, 'projects', key) : undefined;
  }

  /** 仓库会话的日记跟这个仓库的长期记忆放在一起；自由对话的单独一本。 */
  #diaryDir(projectRoot: string | null): string {
    return projectRoot ? path.join(this.root, 'projects', projectKey(projectRoot), 'diary') : path.join(this.root, 'free', 'diary');
  }

  /** 日记文件对应的日期，从新到旧。 */
  async #diaryFiles(dir: string): Promise<string[]> {
    return (await readdirIfPresent(dir))
      .flatMap((file) => (file.endsWith('.md') && DIARY_DAY.test(file.slice(0, -3)) ? [file.slice(0, -3)] : []))
      .sort()
      .reverse();
  }

  /** 留得住的那几天的日记，从新到旧；没有内容的天跳过。 */
  async #readDiary(dir: string, now: Date): Promise<DiaryDay[]> {
    const cutoff = diaryCutoff(now);
    const days: DiaryDay[] = [];
    for (const day of await this.#diaryFiles(dir)) {
      if (day < cutoff) break;
      const text = await readIfPresent(path.join(dir, `${day}.md`)).catch(() => null);
      const lines = text === null ? [] : parseDiary(text);
      if (lines.length > 0) days.push({ day, lines });
    }
    return days;
  }

  async #pruneDiaryDir(dir: string, now: Date): Promise<void> {
    const cutoff = diaryCutoff(now);
    for (const day of await this.#diaryFiles(dir)) {
      if (day < cutoff) await unlinkIfPresent(path.join(dir, `${day}.md`));
    }
  }

  /** projects/ 下的仓库目录名。 */
  async #projectKeys(): Promise<string[]> {
    return (await readdirIfPresent(path.join(this.root, 'projects'), true)).filter((key) => PROJECT_KEY.test(key)).sort();
  }

  /** /memories/projects/<仓库> 里的名字 → 目录名。完整目录名也认，重名时只能用它。 */
  async #resolveProject(name: string): Promise<string> {
    const keys = await this.#projectKeys();
    if (!PROJECT_KEY.test(name)) throw new Error(`仓库名不对：${name}。用 memory_view 看 /memories/projects 的列表`);
    if (keys.includes(name)) return name;
    const names = projectNames(keys);
    const found = keys.filter((key) => names.get(key) === name);
    if (found.length === 1) return found[0];
    throw new Error(`没有这个仓库的记忆：${name}。用 memory_view 看 /memories/projects 的列表`);
  }

  async #viewProjects(): Promise<string> {
    const keys = await this.#projectKeys();
    const names = projectNames(keys);
    const rows: { name: string; latest: string; text: string }[] = [];
    for (const key of keys) {
      const dir = path.join(this.root, 'projects', key);
      const [entries, days] = await Promise.all([this.#listDir(dir, 'project'), this.#diaryFiles(path.join(dir, 'diary'))]);
      if (entries.length === 0 && days.length === 0) continue;
      const name = names.get(key)!;
      const diary = days.length > 0 ? `日记最近 ${days[0]}` : '没有日记';
      rows.push({ name, latest: days[0] ?? '', text: `/memories/projects/${name}：长期记忆 ${entries.length} 条，${diary}` });
    }
    if (rows.length === 0) return '还没有哪个仓库有记忆';
    return rows
      .sort((a, b) => b.latest.localeCompare(a.latest) || a.name.localeCompare(b.name))
      .map((row) => row.text)
      .join('\n');
  }

  /** 自由对话的近况：会话列表里最近的标题 + 各仓库日记最新的几行。两边缺一边也拼得出来。 */
  async #recent(sessions: readonly RecentSession[], now: Date): Promise<string | undefined> {
    const cutoff = diaryCutoff(now);
    const projects = new Map<string, Omit<RecentProject, 'name'>>();
    const projectOf = (key: string) => {
      const known = projects.get(key) ?? { latest: '', titles: [], lines: [] };
      projects.set(key, known);
      return known;
    };
    for (const session of [...sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
      const updated = new Date(session.updatedAt);
      const title = oneLine(session.title);
      if (Number.isNaN(updated.getTime()) || !title || title === '新会话') continue;
      const day = diaryDay(updated);
      if (day < cutoff) continue;
      const project = projectOf(projectKey(session.projectRoot));
      if (day > project.latest) project.latest = day;
      if (project.titles.length < DIARY_LIMITS.recentTitles) project.titles.push({ day, title });
    }
    for (const key of await this.#projectKeys()) {
      const days = await this.#readDiary(path.join(this.root, 'projects', key, 'diary'), now);
      if (days.length === 0) continue;
      const project = projectOf(key);
      if (days[0].day > project.latest) project.latest = days[0].day;
      for (const day of days) {
        for (let index = day.lines.length - 1; index >= 0 && project.lines.length < DIARY_LIMITS.recentLines; index--) {
          project.lines.push({ day: day.day, line: day.lines[index] });
        }
      }
    }
    const names = projectNames(projects.keys());
    return formatRecent([...projects].map(([key, project]) => ({ name: names.get(key)!, ...project })));
  }

  /** 历史里的路径要再校验一遍：history 文件被改过也写不出目录。 */
  #changeFile(change: StoredChange): string | undefined {
    if (!MEMORY_NAME.test(change.name)) return undefined;
    if (change.bucket === 'global') return path.join(this.root, 'global', `${change.name}.md`);
    if (!change.projectKey || !PROJECT_KEY.test(change.projectKey)) return undefined;
    return path.join(this.root, 'projects', change.projectKey, `${change.name}.md`);
  }

  #historyFile(sessionId: string): string {
    if (!SESSION_ID.test(sessionId)) throw new Error(`会话 id 不合法：${sessionId}`);
    return path.join(this.root, 'history', `${sessionId}.jsonl`);
  }

  async #readHistory(sessionId: string): Promise<HistoryRecord[]> {
    const text = await readIfPresent(this.#historyFile(sessionId));
    if (!text) return [];
    const records: HistoryRecord[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const value = JSON.parse(line) as HistoryRecord;
        if ((value.kind === 'write' && Array.isArray(value.changes)) || value.kind === 'undo') records.push(value);
      } catch {
        // 坏行跳过。
      }
    }
    return records;
  }

  async #appendHistory(sessionId: string, record: HistoryRecord): Promise<void> {
    const file = this.#historyFile(sessionId);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', flag: 'a' });
  }

  /** 最多 4 个会话同时跑完、同时写记忆：串起来，免得两次写入互相覆盖。 */
  #locked<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(task);
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export function memoryItem(write: MemoryWrite, state: 'saved' | 'undone' = 'saved'): Extract<TimelineItem, { kind: 'memory' }> {
  return {
    id: write.id,
    kind: 'memory',
    timestamp: write.timestamp,
    changes: write.changes.map((change) => ({ op: change.op, path: memoryPath(change.bucket, change.name), description: change.description })),
    ...(write.failure ? { failure: write.failure } : {}),
    ...(write.blocked?.length
      ? {
          blocked: write.blocked.map((item) => ({
            path: memoryPath(item.bucket, item.name),
            description: item.description,
            used: item.used,
            limit: item.limit,
            ...(item.budget ? { budget: item.budget } : {}),
          })),
        }
      : {}),
    state,
  };
}

/** 把记忆改动按时间插进时间线：排在同一时刻或更早的最后一条后面，也就是那一问的回复之后。 */
export function mergeMemoryItems(items: readonly TimelineItem[], memories: readonly TimelineItem[]): TimelineItem[] {
  const merged = [...items];
  for (const memory of [...memories].sort((a, b) => a.timestamp - b.timestamp)) {
    let index = merged.length;
    while (index > 0 && merged[index - 1].timestamp > memory.timestamp) index -= 1;
    merged.splice(index, 0, memory);
  }
  return merged;
}

function validateAction(action: MemoryAction, hasProject: boolean): string | undefined {
  if (action.bucket !== 'global' && action.bucket !== 'project') return '目录只能是 global 或 project';
  if (action.bucket === 'project' && !hasProject) return '这个会话没有绑定仓库，不能写 project';
  if (!MEMORY_NAME.test(action.name)) return '名字只能用英文、数字、- 和 _，不超过 64 个字符';
  if (action.op === 'delete') return undefined;
  if (!(MEMORY_TYPES as readonly string[]).includes(action.type)) return `type 只能是 ${MEMORY_TYPES.join(' / ')}`;
  const description = oneLine(action.description);
  if (!description) return '缺少一句话摘要';
  if (description.length > MEMORY_LIMITS.descriptionChars) return `摘要超过 ${MEMORY_LIMITS.descriptionChars} 字`;
  if (!action.content.trim()) return '内容是空的';
  if (action.content.length > MEMORY_LIMITS.contentChars) return `内容超过 ${MEMORY_LIMITS.contentChars} 字`;
  if (looksLikeSecret(`${action.name}\n${description}\n${action.content}\n${action.rule ?? ''}`)) return '内容像是密钥或密码，不记';
  return undefined;
}

/** 只是换了一天重写一遍同样的内容，不算改动。 */
function sameMemory(existing: MemoryEntry, next: MemoryEntry): boolean {
  return existing.type === next.type && existing.description === next.description && existing.content === next.content &&
    memoryMode(existing) === memoryMode(next) && activeMemoryRule(existing) === activeMemoryRule(next) &&
    JSON.stringify(existing.aliases ?? []) === JSON.stringify(next.aliases ?? []);
}

// ---- 冻结进会话 ----

/** pi 会话条目，只用到这几个字段。customType 条目不进模型上下文。 */
type ContextEntryLike = { type: string; customType?: string; data?: unknown };
type ContextSession = { getBranch(): readonly ContextEntryLike[]; appendCustomEntry(customType: string, data?: unknown): string };

export const MEMORY_CONTEXT_ENTRY = 'xiaohei.memory-context';

/**
 * 冻结进会话的记忆。text 是记忆和日记；self 是「小黑自己」（性格 + 心情，见 memory-self.ts），两样都没有或者老会话时没有。
 */
export type FrozenMemory = { text: string; self?: string; version?: 2 };

/**
 * 冻结的是日记、近况、性格心情，不是长期记忆。老会话第一次打开时替换旧摘要快照，保留原来的性格心情。
 */
export async function frozenMemoryContext(
  session: ContextSession,
  store: MemoryStore,
  projectRoot: string | null,
  sessions?: () => Promise<readonly RecentSession[]>,
  self?: () => Promise<string | undefined>,
): Promise<FrozenMemory> {
  const frozen = readFrozenMemoryContext(session.getBranch());
  if (frozen?.version === 2) return frozen;
  const [text, selfText] = await Promise.all([
    frozen ? Promise.resolve(legacyDiaryContext(frozen.text)) : store.context(projectRoot, { sessions: sessions ? await sessions() : [] }),
    frozen ? Promise.resolve(frozen.self) : self ? self().catch(() => undefined) : Promise.resolve(undefined),
  ]);
  const memory: FrozenMemory = { text, version: 2, ...(selfText ? { self: selfText } : {}) };
  session.appendCustomEntry(MEMORY_CONTEXT_ENTRY, memory);
  return memory;
}

/** 会话里已经冻结的记忆，没有就是 undefined。只读，不像 frozenMemoryContext 那样补写。 */
export function readFrozenMemoryContext(branch: readonly ContextEntryLike[]): FrozenMemory | undefined {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry.type !== 'custom' || entry.customType !== MEMORY_CONTEXT_ENTRY) continue;
    const data = entry.data as { text?: unknown; self?: unknown; version?: unknown } | undefined;
    if (typeof data?.text !== 'string') continue;
    return { text: data.text, ...(typeof data.self === 'string' && data.self ? { self: data.self } : {}), ...(data.version === 2 ? { version: 2 } : {}) };
  }
  return undefined;
}

function legacyDiaryContext(text: string): string {
  const start = text.search(/^(?:近况（最近 \d+ 天在各仓库做的事|最近的日记（\/memories\/)/m);
  return start < 0 ? '' : text.slice(start);
}

// ---- 只读记忆工具 ----

export function createMemorySearchTool(store: MemoryStore, projectRoot: string | null): ToolDefinition {
  return defineTool({
    name: 'memory_search',
    label: '搜索记忆',
    description: '按主题、文件名、别名搜索最新长期记忆；默认只查全局和当前仓库。命中后用 memory_view 读正文，不能写入。',
    parameters: Type.Object({
      query: Type.String({ maxLength: 1000 }),
      scope: Type.Optional(Type.String({ description: '/memories/global、/memories/project 或明确指定 /memories/projects/<仓库>' })),
    }),
    executionMode: 'parallel',
    execute: async (_id, { query, scope }) => {
      try { return toolResult(await store.search(query, projectRoot, scope), false); }
      catch (error) { return toolResult(error instanceof Error ? error.message : String(error), true); }
    },
  });
}

export function createMemoryViewTool(store: MemoryStore, projectRoot: string | null): ToolDefinition {
  return defineTool({
    name: 'memory_view',
    label: '查看记忆',
    description:
      '只读查看跨会话记忆。path 给 /memories 列出目录；/memories/global、/memories/project 列出长期记忆，加 /<名字>.md 读全文；/memories/project/diary/<日期>.md 读本仓库某天的日记；/memories/projects 列出所有仓库，/memories/projects/<仓库> 看那个仓库的长期记忆和日记；/memories/free/diary 是自由对话的日记；/memories/self/persona.md、/memories/self/mood.md 是小黑自己的性格和心情。明确询问旧版本时，用 /memories/global/history/<名字>.md 或仓库目录下相同的 history/<名字>.md。不能写入。',
    parameters: Type.Object({
      path: Type.String({ description: '例如 /memories/global/prefer-pnpm.md、/memories/projects/my-agent/diary/2026-12-07.md' }),
    }),
    executionMode: 'parallel',
    execute: async (_toolCallId, params) => {
      try {
        return toolResult(await store.view(typeof params.path === 'string' ? params.path : '', projectRoot), false);
      } catch (error) {
        return toolResult(error instanceof Error ? error.message : String(error), true);
      }
    },
  });
}

function toolResult(text: string, isError: boolean): AgentToolResult {
  return { content: [{ type: 'text', text }], details: {}, isError };
}

// ---- 小工具 ----

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function localDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function clockTime(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 目录里的名字；目录不存在就是空的。onlyDirs 时只要子目录。 */
async function readdirIfPresent(dir: string, onlyDirs = false): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => (onlyDirs ? entry.isDirectory() : entry.isFile())).map((entry) => entry.name);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

async function readIfPresent(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function unlinkIfPresent(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

async function writeAtomic(file: string, text: string): Promise<void> {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, text, 'utf8');
  await rename(temporary, file);
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
