// 侧栏搜索：除了会话标题，也能在会话里的提问记录中找。
// 会话记录在 pi-sessions/<id>.jsonl，这里现读，按文件的修改时间和大小缓存解析出来的提问：
// 没变过的会话不用再读一遍，刚问过的那句下一搜又能看到。
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import { withoutSkillBody } from '../skill-command.ts';
import { piSessionsDir } from './chat-sessions.ts';
import type { SessionSearchHit } from './protocol.ts';
import { userText } from './views.ts';

/** 一条提问留这么多字就够搜了：整篇粘进来的长文留一部分，别让缓存占太多内存。 */
const QUESTION_LIMIT = 4_000;
/** 侧栏第二行显示的命中片段多长。 */
const SNIPPET_LENGTH = 80;
/** 片段里命中的词前后各留多少字，让人看得出上下文。 */
const SNIPPET_CONTEXT = 24;

type CachedQuestions = {
  /** 修改时间 + 文件大小：变一个就重读。正在跑的会话一直在追加，下一搜就能搜到新的提问。 */
  key: string;
  questions: string[];
};

export class SessionQuestionIndex {
  readonly #cache = new Map<string, CachedQuestions>();

  constructor(private readonly dataDir: string) {}

  /**
   * 在会话记录的用户提问里找 query（不区分大小写）。
   * 每个命中的会话给最后一条命中的片段和命中条数：想找的多半是最近聊到的那次。
   * 归档的会话也照搜，列不列出来由侧栏决定。
   */
  async search(query: string): Promise<SessionSearchHit[]> {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return [];
    const dir = piSessionsDir(this.dataDir);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      // 还没建过会话（或者一个都没存过）：没有可搜的，不是错。
      if (isMissing(error)) return [];
      throw error;
    }
    // 会话删掉之后文件也没了，缓存跟着清掉；不然一直开着应用，缓存会只增不减。
    const present = new Set(names.map((name) => path.join(dir, name)));
    for (const file of this.#cache.keys()) {
      if (!present.has(file)) this.#cache.delete(file);
    }
    const hits: SessionSearchHit[] = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const id = name.slice(0, -'.jsonl'.length);
      const questions = await this.#questions(path.join(dir, name));
      /** 命中了几次。片段只给最后一次：想找的多半是最近聊到的那次。 */
      let count = 0;
      let snippet: string | undefined;
      for (const question of questions) {
        const at = question.toLocaleLowerCase().indexOf(needle);
        if (at < 0) continue;
        count += 1;
        snippet = snippetFor(question, at, needle.length);
      }
      if (snippet !== undefined) hits.push({ sessionId: id, snippet, count });
    }
    return hits;
  }

  /** 这个会话文件里的提问，按出现的顺序。读失败时返回上次缓存的那份，让搜索不至于整个报错。 */
  async #questions(file: string): Promise<string[]> {
    const cached = this.#cache.get(file);
    let key: string;
    try {
      const info = await stat(file);
      key = `${info.mtimeMs}:${info.size}`;
    } catch (error) {
      if (!isMissing(error)) throw error;
      this.#cache.delete(file);
      return [];
    }
    if (cached?.key === key) return cached.questions;
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (!isMissing(error)) throw error;
      this.#cache.delete(file);
      return [];
    }
    const questions: string[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry: { type?: unknown; message?: Message };
      try {
        entry = JSON.parse(line) as { type?: unknown; message?: Message };
      } catch {
        // 正在追加的半行、坏掉的老记录：跳过，下一次搜索再读。
        continue;
      }
      const message = entry.message;
      if (entry.type !== 'message' || !message || message.role !== 'user') continue;
      // skill 展开的 SKILL.md 正文不是用户说的话，搜「/名字 参数」就够。
      const question = withoutSkillBody(userText(message)).replace(/\s+/g, ' ').trim();
      if (question) questions.push(question.slice(0, QUESTION_LIMIT));
    }
    this.#cache.set(file, { key, questions });
    return questions;
  }
}

/** 命中处前后各截一点，带上省略号；命中的词很长时保证整段都在里面。 */
function snippetFor(text: string, at: number, length: number): string {
  const start = Math.max(0, at - SNIPPET_CONTEXT);
  const end = Math.min(text.length, Math.max(at + length + SNIPPET_CONTEXT, start + SNIPPET_LENGTH));
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
