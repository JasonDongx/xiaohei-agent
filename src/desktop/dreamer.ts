// 夜里的整理什么时候跑、看哪些材料。提示词、解析和更新记录的存储在 ../memory-dream.ts。
// 整理完直接采用所有提议（autoAcceptReport），主人早上不用再逐条确认；没写成的留待定。
//
// 什么时候跑：一天从凌晨 4 点开始（和日记同一个口径）。过了 4 点、前一天的还没整理，就在下一次检查时跑；
// 每 5 分钟看一次，Host 启动一分钟后也看一次。电脑夜里睡着了，就在早上醒来、或者打开小黑后补上。
// 失败了半小时后再试，记忆页也能手动点「现在整理」。
// 看哪些材料：上次整理到的时刻（processedUntil）到这次的 4 点。往回最多 7 天。
// 不读工具输出和网页：每个会话只取用户的原话和小黑的回复正文，再配上每问的笔记。
import { readFile } from 'node:fs/promises';
import type { Message } from '@earendil-works/pi-ai';
import { askMemoryModel, currentMemoryModelId } from '../memory-extract.ts';
import { DREAM_LIMITS, autoAcceptReport, dreamInput, dreamPrompt, isLegacyMemoryRetry, parseDream, statusView, type DreamContext, type DreamProject, type DreamSession, type DreamStore, type DreamTurn } from '../memory-dream.ts';
import { selectMemoryReferences } from '../memory-search.ts';
import { DIARY_LIMITS, diaryDay, projectKey, projectNames, type MemoryStore } from '../memory.ts';
import type { NoteStore, TurnNote } from '../memory-notes.ts';
import type { SelfStore } from '../memory-self.ts';
import { normalizeModelRef } from '../model-config.ts';
import { withoutSkillBody } from '../skill-command.ts';
import type { CatalogStore } from './catalog.ts';
import { memoryRecheckReason } from './dream-view.ts';
import { chatSessionFile } from './chat-sessions.ts';
import type { DreamReportView, DreamStatusView } from './protocol.ts';
import { assistantText, userText } from './views.ts';

export const DREAM_CHECK_MS = 5 * 60_000;
/** 开机后多久看第一次：别跟启动抢资源。 */
export const DREAM_FIRST_CHECK_MS = 60_000;
/** 失败之后多久再自动试。 */
export const DREAM_RETRY_MS = 30 * 60_000;
export const DREAM_TIMEOUT_MS = 4 * 60_000;
const DREAM_MAX_TOKENS = 12_000;

/** 夜里整理用的模型：默认和每问笔记同一个，XIAOHEI_DREAM_MODEL 可以单独换成更强的。 */
export function currentDreamModelId(): string {
  const raw = process.env.XIAOHEI_DREAM_MODEL?.trim();
  return raw ? normalizeModelRef(raw) || raw : currentMemoryModelId();
}

/** now 所在的那一天从什么时候开始：当天凌晨 4 点，还没到 4 点就是前一天的 4 点。 */
export function dayStart(now: Date): Date {
  const start = new Date(now);
  start.setHours(DIARY_LIMITS.dayStartHour, 0, 0, 0);
  if (start.getTime() > now.getTime()) start.setDate(start.getDate() - 1);
  return start;
}

// ---- 材料 ----

type RawEntry = { type?: unknown; timestamp?: unknown; message?: Message };

/**
 * 一个会话文件里的一问一问。新的一问从「上一条回复已经答完」之后的那句话开始；
 * 跑到一半插进来的话（插话）算在同一问里。skipFirst 是定时会话：第一句是任务的提示词，不是用户当时说的。
 */
export function turnsOf(text: string, options: { skipFirst?: boolean } = {}): DreamTurn[] {
  const turns: DreamTurn[] = [];
  let current: DreamTurn | undefined;
  let lastReply = '';
  /** 上一条消息是不是一轮已经答完的回复。没有消息时也算答完，第一句话开新的一问。 */
  let answered = true;
  let lastStop: string | undefined;
  let skipped = !options.skipFirst;
  const finish = () => {
    if (!current) return;
    current.stop = lastStop === 'stop' ? 'stop' : lastStop === 'error' || lastStop === 'length' ? lastStop : 'aborted';
    turns.push(current);
    current = undefined;
  };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry: RawEntry;
    try {
      entry = JSON.parse(line) as RawEntry;
    } catch {
      continue;
    }
    const message = entry.message;
    if (entry.type !== 'message' || !message || typeof entry.timestamp !== 'string') continue;
    if (message.role === 'user') {
      const said = withoutSkillBody(userText(message)).trim();
      if (!skipped) {
        skipped = true;
        answered = false;
        continue;
      }
      if (!said) continue;
      if (answered || !current) {
        finish();
        current = { at: entry.timestamp, user: [said], reply: '', previousReply: lastReply, stop: 'stop' };
        lastStop = undefined;
      } else {
        current.user.push(said);
      }
      answered = false;
    } else if (message.role === 'assistant') {
      const reply = assistantText(message).trim();
      if (reply) {
        lastReply = reply;
        if (current) current.reply = reply;
      }
      lastStop = message.stopReason;
      answered = message.stopReason !== 'toolUse';
    }
  }
  finish();
  return turns;
}

export type GatherOptions = {
  dataDir: string;
  catalog: CatalogStore;
  notes: NoteStore;
  from: Date;
  to: Date;
};

/** 这段时间里每个会话说过的话，配上每问的笔记。分叉出来的会话里抄过去的那几问只算一次。 */
export async function gatherDreamMaterial(options: GatherOptions): Promise<DreamSession[]> {
  const { from, to } = options;
  const [sessions, workspaces] = await Promise.all([options.catalog.listSessions(), options.catalog.listWorkspaces()]);
  const roots = new Map(workspaces.map((workspace) => [workspace.id, workspace.path]));
  const keysOf = (workspaceId: string | null) => {
    const root = workspaceId ? roots.get(workspaceId) : undefined;
    return root ? projectKey(root) : null;
  };
  const touched = sessions.filter((session) => session.updatedAt >= from.toISOString() && session.createdAt < to.toISOString());
  const names = projectNames(touched.flatMap((session) => keysOf(session.workspaceId) ?? []));
  // 笔记的开始时刻在提问之前一点，往前多取一点。
  const notes = await options.notes.between(new Date(from.getTime() - 6 * 3_600_000), new Date(to.getTime() + 3_600_000));
  const notesBySession = new Map<string, TurnNote[]>();
  for (const note of notes) notesBySession.set(note.sessionId, [...(notesBySession.get(note.sessionId) ?? []), note]);

  const seen = new Set<string>();
  const result: DreamSession[] = [];
  // 先建的在前：分叉出来的会话排在源会话后面，抄过去的那几问认作源会话的。
  for (const session of [...touched].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    let text: string;
    try {
      text = await readFile(chatSessionFile(options.dataDir, session.id), 'utf8');
    } catch {
      continue;
    }
    const sessionNotes = [...(notesBySession.get(session.id) ?? [])];
    const turns = turnsOf(text, { skipFirst: Boolean(session.schedule) }).filter((turn) => {
      const at = Date.parse(turn.at);
      if (!(at >= from.getTime() && at < to.getTime())) return false;
      const key = `${turn.at}|${turn.user[0]}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    for (const turn of turns) {
      const at = Date.parse(turn.at);
      const index = sessionNotes.findIndex((note) => Date.parse(note.at) <= at + 5_000 && at <= Date.parse(note.end));
      if (index >= 0) turn.note = sessionNotes.splice(index, 1)[0];
    }
    if (turns.length === 0) continue;
    const key = keysOf(session.workspaceId);
    result.push({ id: session.id, title: session.title, project: key ? { key, name: names.get(key)! } : null, turns });
  }
  return result;
}

// ---- 调度 ----

export type DreamerDeps = {
  dataDir: string;
  catalog: CatalogStore;
  memory: MemoryStore;
  notes: NoteStore;
  self: SelfStore;
  dreams: DreamStore;
  /** 正在跑的提问各自开始的时刻：手动整理只看到最早那一问之前，没跑完的那一问留到下次。 */
  activeRunStarts: () => readonly string[];
  now?: () => Date;
  /** 问整理模型。测试里换成假的。 */
  ask?: (input: string, signal: AbortSignal) => Promise<string | undefined>;
};

export type DreamOutcome =
  | { kind: 'report'; report: DreamReportView }
  | { kind: 'nothing'; reason: string }
  | { kind: 'failed'; error: string };

export class Dreamer {
  readonly #deps: DreamerDeps;
  #timer: NodeJS.Timeout | undefined;
  #first: NodeJS.Timeout | undefined;
  #running: Promise<DreamOutcome> | undefined;
  #abort: AbortController | undefined;

  constructor(deps: DreamerDeps) {
    this.#deps = deps;
  }

  start(): void {
    this.#first = setTimeout(() => void this.check(), DREAM_FIRST_CHECK_MS);
    this.#first.unref();
    this.#timer = setInterval(() => void this.check(), DREAM_CHECK_MS);
    this.#timer.unref();
  }

  stop(): void {
    clearTimeout(this.#first);
    clearInterval(this.#timer);
    this.#abort?.abort();
  }

  get running(): boolean {
    return this.#running !== undefined;
  }

  async status(): Promise<DreamStatusView> {
    return statusView(await this.#deps.dreams.state(), this.running);
  }

  /** 正在跑的那一次（测试里等它跑完）。 */
  settled(): Promise<DreamOutcome | undefined> {
    return this.#running ?? Promise.resolve(undefined);
  }

  /** 到点了就跑：前一天的还没整理，上次失败也已经过了半小时。 */
  async check(): Promise<DreamOutcome | undefined> {
    if (this.#running) return undefined;
    const now = this.#now();
    const to = dayStart(now);
    const state = await this.#deps.dreams.state();
    if (state.processedUntil && Date.parse(state.processedUntil) >= to.getTime()) return undefined;
    if (state.lastErrorAt && now.getTime() - Date.parse(state.lastErrorAt) < DREAM_RETRY_MS) return undefined;
    return this.#start('night', to);
  }

  /** 记忆页的「现在整理」：整理到此刻（还在跑的那几问除外）。已经在跑就返回 false。 */
  runNow(): boolean {
    if (this.#running) return false;
    const now = this.#now();
    const active = this.#deps.activeRunStarts().map((at) => Date.parse(at)).filter((at) => !Number.isNaN(at));
    const to = new Date(Math.min(now.getTime(), ...active));
    void this.#start('manual', to);
    return true;
  }

  #start(trigger: 'night' | 'manual', to: Date): Promise<DreamOutcome> {
    const run = this.#run(trigger, to).finally(() => {
      if (this.#running === run) this.#running = undefined;
    });
    this.#running = run;
    return run;
  }

  async #run(trigger: 'night' | 'manual', to: Date): Promise<DreamOutcome> {
    const deps = this.#deps;
    const now = this.#now();
    const state = await deps.dreams.state();
    const floor = dayStart(now).getTime() - DREAM_LIMITS.backlogDays * 86_400_000;
    const from = new Date(Math.max(state.processedUntil ? Date.parse(state.processedUntil) : dayStart(now).getTime() - 86_400_000, floor));
    try {
      if (to.getTime() < from.getTime()) return { kind: 'nothing', reason: '上次整理之后还没有新的对话' };
      const [sessions, persona, mood, allGlobal, reports] = await Promise.all([
        to.getTime() === from.getTime() ? Promise.resolve([]) : gatherDreamMaterial({ dataDir: deps.dataDir, catalog: deps.catalog, notes: deps.notes, from, to }),
        // 没写过性格时拿到的是内置的默认那一版：整理在它上面小改，界面照常对比。
        deps.self.effectivePersona(),
        deps.self.mood(),
        deps.memory.listAt('global', null),
        deps.dreams.reports(now),
      ]);
      const pending = reports.flatMap((report) => report.items.filter((item) => item.state === 'pending' && !memoryRecheckReason(item)));
      const linked = new Set(pending.flatMap((item) => item.kind === 'memory' && item.retryRef ? [item.retryRef] : []));
      const retries = reports.flatMap((report) => report.items.filter(isLegacyMemoryRetry).map((item) => ({ ref: `${report.id}/${item.id}`, item })))
        .filter(({ ref }) => !linked.has(ref)).slice(0, 6);
      const turns = sessions.reduce((sum, session) => sum + session.turns.length, 0);
      // 没有对话也可以重新比对旧容量拦截的待定条目。
      if (turns === 0 && !retries.length) {
        await deps.dreams.setState({ processedUntil: to.toISOString(), lastRunAt: now.toISOString() });
        return { kind: 'nothing', reason: '这段时间没有对话' };
      }
      // 只为实际有候选的作用域选有限旧文，不把整个记忆库交给模型。
      const keys = new Set([...sessions.flatMap((session) => session.project ? [session.project.key] : []), ...retries.flatMap(({ item }) => item.projectKey ? [item.projectKey] : [])]);
      const names = projectNames(keys);
      const queries = (key?: string) => {
        const active = sessions.filter((session) => key === undefined || session.project?.key === key).flatMap((session) => session.turns);
        const recent = active.sort((a, b) => b.at.localeCompare(a.at));
        return [
          ...retries.filter(({ item }) => key === undefined ? item.bucket === 'global' : item.projectKey === key).flatMap(({ item }) => [item.name, ...(item.remove ?? []).map(({ name }) => name), item.description ?? item.before?.description ?? '', item.content ?? item.before?.content ?? '', ...item.evidence]),
          ...recent.flatMap((turn) => (turn.note?.candidates ?? []).map((item) => `${item.note} ${item.quote}`)),
          ...recent.flatMap((turn) => turn.user),
        ];
      };
      const global = selectMemoryReferences(allGlobal, queries(), 10_000);
      const perProject = Math.min(12_000, Math.floor(22_000 / Math.max(1, keys.size)));
      const projects: DreamProject[] = [];
      for (const key of keys) {
        const entries = await deps.memory.listAt('project', key);
        projects.push({ key, name: names.get(key)!, entries: selectMemoryReferences(entries, queries(key), perProject) });
      }
      for (const session of sessions) if (session.project) session.project.name = names.get(session.project.key)!;
      // 迁移的原项目名也按本批的重名规则输出。
      for (const { item } of retries) if (item.projectKey) item.projectName = names.get(item.projectKey) ?? item.projectName;
      const moodDay = diaryDay(now);
      const wantMood = turns > 0;
      const context: DreamContext = { global, projects, persona: persona.text, personaBasis: persona.builtin ? null : persona.text, wantMood, moodDay, retries };
      const { text, notes } = dreamInput({ from, to, sessions, ...context, mood, pending });

      this.#abort = new AbortController();
      const ask = deps.ask ?? ((input: string, signal: AbortSignal) =>
        askMemoryModel('dream', dreamPrompt, input, { signal, timeoutMs: DREAM_TIMEOUT_MS, maxTokens: DREAM_MAX_TOKENS, modelId: currentDreamModelId() }));
      const raw = await ask(text, this.#abort.signal);
      if (raw === undefined) throw new Error('整理模型没有回来');
      const parsed = parseDream(raw, context);
      if (!parsed) throw new Error('整理结果的格式不对');
      if (parsed.dropped.length > 0) console.warn(`[dream] 丢掉的提议：${parsed.dropped.join('；')}`);
      const report = await deps.dreams.create(
        {
          createdAt: now.toISOString(),
          from: from.toISOString(),
          to: to.toISOString(),
          trigger,
          summary: parsed.summary,
          stats: { sessions: sessions.length, turns, unnoted: sessions.reduce((sum, session) => sum + session.turns.filter((turn) => !turn.note).length, 0) },
          ...(notes.length ? { notes } : {}),
          items: parsed.items,
        },
        now,
      );
      // 整理完直接生效，不用主人早上再确认；没写成的留在待定里等主人看。
      let decided = await autoAcceptReport(deps, report.id, now);
      for (const item of decided.items) {
        if (item.kind === 'memory' && item.retryRef && (item.state === 'accepted' || item.state === 'covered')) {
          await deps.dreams.finishRetry(item.retryRef, item.state === 'covered' ? 'covered' : 'superseded', now);
        }
      }
      const coverageNotes: string[] = [];
      for (const coverage of parsed.covered) {
        const verify = (commit?: () => Promise<void>) => deps.memory.withCurrentRevision(coverage.entry.bucket, coverage.projectKey, coverage.entry.name, coverage.revision, commit);
        const verified = coverage.retryRef ? await deps.dreams.finishRetry(coverage.retryRef, 'covered', now, verify) : await verify();
        if (verified) coverageNotes.push(`已有记忆覆盖：${coverage.label}`);
        else if (coverage.retryRef) coverageNotes.push(`「${coverage.label}」未能确认覆盖；未关闭原提议`);
      }
      if (coverageNotes.length) {
        await deps.dreams.update(report.id, async (stored) => { stored.notes = [...(stored.notes ?? []), ...new Set(coverageNotes)]; });
        decided = { ...decided, notes: [...(decided.notes ?? []), ...new Set(coverageNotes)] };
      }
      await deps.dreams.setState({ processedUntil: to.toISOString(), lastRunAt: now.toISOString() });
      const kept = decided.items.filter((item) => item.state === 'pending').length;
      console.log(`[dream] ${trigger} ${sessions.length} 个会话 ${turns} 问 → ${report.items.length} 条更新${kept > 0 ? `，${kept} 条没自动写成` : ''}`);
      return { kind: 'report', report: decided };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[dream] 整理失败：${message}`);
      await deps.dreams
        .setState({ ...state, lastError: message, lastErrorAt: now.toISOString() })
        .catch(() => undefined);
      return { kind: 'failed', error: message };
    } finally {
      this.#abort = undefined;
    }
  }

  #now(): Date {
    return this.#deps.now?.() ?? new Date();
  }
}
