// 每问笔记：每问跑完后记下的日记、心情信号和「可能值得长期记住」的候选，给夜里的整理当材料。
// 笔记只是材料，不改长期记忆；长期记忆的增删由夜里整理出提议、主人早上确认（明说「记住」的除外，当场写）。
// 按日记日分文件放在 notes/<日期>.jsonl，和日记一样只留 14 天。
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { diaryCutoff, diaryDay, looksLikeSecret } from './memory.ts';

export const MOOD_TONES = ['praise', 'correction', 'impatient', 'casual', 'neutral'] as const;
export type MoodTone = (typeof MOOD_TONES)[number];

export const CANDIDATE_KINDS = ['explicit', 'preference', 'correction', 'choice', 'lesson', 'reference'] as const;
export type CandidateKind = (typeof CANDIDATE_KINDS)[number];

export const NOTE_LIMITS = {
  candidatesPerTurn: 3,
  quoteChars: 150,
  noteChars: 100,
  whyChars: 40,
} as const;

/** 一条候选：用户原话 + 记笔记的模型理解的长期规则。晚上的整理靠它找回这一问。 */
export type Candidate = {
  kind: CandidateKind;
  scope: 'global' | 'project' | 'unsure';
  quote: string;
  note: string;
};

export type TurnNote = {
  /** 这一轮开始的时刻（ISO）。晚上按它和会话记录里的提问对上。 */
  at: string;
  /** 记笔记的时刻（ISO），也就是这一轮收尾之后。 */
  end: string;
  sessionId: string;
  /** 仓库目录名（projectKey）；自由对话是 null。 */
  project: string | null;
  diary: string;
  mood: { tone: MoodTone; why: string };
  candidates: Candidate[];
  /** 有 explicit 候选时，当场写长期记忆的结果。 */
  explicit?: 'saved' | 'blocked' | 'unchanged' | 'failed';
};

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export class NoteStore {
  constructor(readonly root: string) {}

  get #dir(): string {
    return path.join(this.root, 'notes');
  }

  /** 记一条。像密钥的候选丢掉；顺手清掉过期的笔记。 */
  async append(note: TurnNote, now = new Date()): Promise<void> {
    const clean: TurnNote = {
      ...note,
      candidates: note.candidates.filter((item) => !looksLikeSecret(`${item.quote}\n${item.note}`)).slice(0, NOTE_LIMITS.candidatesPerTurn),
      diary: looksLikeSecret(note.diary) ? '' : note.diary,
    };
    await mkdir(this.#dir, { recursive: true });
    await writeFile(path.join(this.#dir, `${diaryDay(new Date(note.at))}.jsonl`), `${JSON.stringify(clean)}\n`, { encoding: 'utf8', flag: 'a' });
    await this.prune(now);
  }

  /** 这一轮开始时刻落在 [from, to) 里的笔记，按时间先后。 */
  async between(from: Date, to: Date): Promise<TurnNote[]> {
    const first = diaryDay(new Date(from.getTime() - 86_400_000));
    const last = diaryDay(to);
    const notes: TurnNote[] = [];
    for (const day of await this.#days()) {
      if (day < first || day > last) continue;
      const text = await readFile(path.join(this.#dir, `${day}.jsonl`), 'utf8').catch(() => '');
      for (const line of text.split('\n')) {
        const note = parseNote(line);
        if (!note) continue;
        const at = Date.parse(note.at);
        if (at >= from.getTime() && at < to.getTime()) notes.push(note);
      }
    }
    return notes.sort((a, b) => a.at.localeCompare(b.at));
  }

  async prune(now = new Date()): Promise<void> {
    const cutoff = diaryCutoff(now);
    for (const day of await this.#days()) {
      if (day < cutoff) await unlink(path.join(this.#dir, `${day}.jsonl`)).catch(() => undefined);
    }
  }

  async #days(): Promise<string[]> {
    try {
      return (await readdir(this.#dir)).flatMap((file) => DAY_FILE.exec(file)?.[1] ?? []).sort();
    } catch {
      return [];
    }
  }
}

/** 笔记文件里的一行。形状不对的跳过：文件是给人看的，也可能被手改坏。 */
export function parseNote(line: string): TurnNote | undefined {
  if (!line.trim()) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.at !== 'string' || typeof item.end !== 'string' || typeof item.sessionId !== 'string') return undefined;
  if (Number.isNaN(Date.parse(item.at)) || Number.isNaN(Date.parse(item.end))) return undefined;
  const mood = parseMood(item.mood);
  return {
    at: item.at,
    end: item.end,
    sessionId: item.sessionId,
    project: typeof item.project === 'string' ? item.project : null,
    diary: typeof item.diary === 'string' ? item.diary : '',
    mood,
    candidates: Array.isArray(item.candidates) ? item.candidates.flatMap(parseCandidate) : [],
    ...(item.explicit === 'saved' || item.explicit === 'blocked' || item.explicit === 'unchanged' || item.explicit === 'failed'
      ? { explicit: item.explicit }
      : {}),
  };
}

export function parseMood(value: unknown): TurnNote['mood'] {
  if (!value || typeof value !== 'object') return { tone: 'neutral', why: '' };
  const { tone, why } = value as Record<string, unknown>;
  const known = (MOOD_TONES as readonly string[]).includes(tone as string) ? (tone as MoodTone) : 'neutral';
  return { tone: known, why: known === 'neutral' || typeof why !== 'string' ? '' : clip(oneLine(why), NOTE_LIMITS.whyChars) };
}

export function parseCandidate(value: unknown): Candidate[] {
  if (!value || typeof value !== 'object') return [];
  const { kind, scope, quote, note } = value as Record<string, unknown>;
  if (!(CANDIDATE_KINDS as readonly string[]).includes(kind as string)) return [];
  if (typeof quote !== 'string' || typeof note !== 'string') return [];
  const cleanQuote = clip(quote.trim(), NOTE_LIMITS.quoteChars);
  const cleanNote = clip(oneLine(note), NOTE_LIMITS.noteChars);
  if (!cleanQuote && !cleanNote) return [];
  return [
    {
      kind: kind as CandidateKind,
      scope: scope === 'global' || scope === 'project' ? scope : 'unsure',
      quote: cleanQuote,
      note: cleanNote,
    },
  ];
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
