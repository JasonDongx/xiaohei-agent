// /api/memory/*：记忆页用。看更新记录、处理自动没写成的提议、改性格、清心情、看长期记忆和日记、手动整理。
// 只在电脑上用：手机令牌万一落到别人手里，也不能凭它改小黑的记忆和性格。
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { DreamDecisionError, decideDreamItem, mergePersonaItem, undoDreamItem, type DreamStore } from '../memory-dream.ts';
import { MEMORY_LIMITS, activeMemoryRule, alwaysCharsOf, memoryMode, memoryPath, type MemoryEntry, type MemoryStore } from '../memory.ts';
import { SELF_LIMITS, SelfConflictError, isMoodFresh, type SelfStore } from '../memory-self.ts';
import type { Dreamer } from './dreamer.ts';
import { HttpError, readJson, sendJson } from './http-utils.ts';
import type { DreamReportView, MemoryEntryView, MemoryOverviewView, MemoryUsageView } from './protocol.ts';
import type { Access } from './remote-gate.ts';

export type MemoryRouteDeps = {
  memory: MemoryStore;
  self: SelfStore;
  dreams: DreamStore;
  dreamer: Dreamer;
  now?: () => Date;
};

const ITEM_PATH = /^\/api\/memory\/reports\/([A-Za-z0-9_-]{1,64})\/items\/([A-Za-z0-9_-]{1,16})(\/undo|\/merge)?$/;
const PERSONA_UNDO_PATH = /^\/api\/memory\/persona\/history\/([A-Za-z0-9_-]{1,64})\/undo$/;
const PROJECT_KEY = /^[A-Za-z0-9_-]{1,80}$/;

export async function routeMemory(req: IncomingMessage, res: ServerResponse, url: URL, deps: MemoryRouteDeps, access: Access): Promise<void> {
  if (access.kind !== 'local') throw new HttpError(403, '记忆只能在电脑上看和改');
  const { pathname } = url;
  const method = req.method ?? 'GET';
  const now = () => deps.now?.() ?? new Date();

  if (pathname === '/api/memory' && method === 'GET') {
    sendJson(res, 200, await memoryOverview(deps, now()));
    return;
  }
  if (pathname === '/api/memory/pending' && method === 'GET') {
    // 侧栏的小红点：只要一个数。
    sendJson(res, 200, { count: pendingCount(await deps.dreams.reports(now()), now()) });
    return;
  }
  if (pathname === '/api/memory/dream' && method === 'POST') {
    const started = deps.dreamer.runNow();
    sendJson(res, started ? 202 : 409, { started, status: await deps.dreamer.status() });
    return;
  }
  if (pathname === '/api/memory/diary' && method === 'GET') {
    const place = url.searchParams.get('project') ?? 'free';
    if (place !== 'free' && !PROJECT_KEY.test(place)) throw new HttpError(400, '仓库不对');
    sendJson(res, 200, { days: await deps.memory.diaryAt(place === 'free' ? null : place, now()) });
    return;
  }
  if (pathname === '/api/memory/persona' && method === 'PUT') {
    const body = await readJson(req, 32_000);
    if (typeof body.text !== 'string') throw new HttpError(400, '缺少性格的内容');
    const basis = typeof body.basis === 'string' ? body.basis : null;
    try {
      await deps.self.setPersona(body.text, 'user', { basis, now: now() });
    } catch (error) {
      if (error instanceof SelfConflictError) throw new HttpError(409, '性格在你打开之后又变过了，刷新看一眼最新的再改');
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    sendJson(res, 200, await memoryOverview(deps, now()));
    return;
  }
  const personaUndo = PERSONA_UNDO_PATH.exec(pathname);
  if (personaUndo && method === 'POST') {
    const result = await deps.self.undoPersona(personaUndo[1], now());
    if (result === 'missing') throw new HttpError(404, '找不到这次改动');
    if (result === 'conflict') throw new HttpError(409, '性格之后又改过，撤回会盖掉新内容，没有撤');
    sendJson(res, 200, await memoryOverview(deps, now()));
    return;
  }
  if (pathname === '/api/memory/mood' && method === 'DELETE') {
    await deps.self.clearMood();
    sendJson(res, 200, await memoryOverview(deps, now()));
    return;
  }
  const item = ITEM_PATH.exec(pathname);
  if (item && method === 'POST') {
    const [, reportId, itemId, action] = item;
    try {
      if (action === '/undo') {
        await undoDreamItem(deps, reportId, itemId, now());
      } else if (action === '/merge') {
        // AI 合并：把现在的性格和这条提议合成一版。要调模型，慢一点。
        await mergePersonaItem(deps, reportId, itemId, now());
      } else {
        const body = await readJson(req);
        if (body.decision !== 'accept' && body.decision !== 'reject') throw new HttpError(400, 'decision 只能是 accept 或 reject');
        await decideDreamItem(deps, reportId, itemId, body.decision, now(), { overwrite: body.overwrite === true });
      }
    } catch (error) {
      if (error instanceof DreamDecisionError) throw new HttpError(error.status, error.message);
      throw error;
    }
    sendJson(res, 200, await memoryOverview(deps, now()));
    return;
  }
  throw new HttpError(404, '没有这个接口');
}

/** 还没写进去、等着主人看的条数（自动更新没写成的、或者被撤回的）。写给已经过去的日子的心情不算：写不进去了。 */
export function pendingCount(reports: readonly DreamReportView[], now: Date): number {
  return reports.reduce(
    (sum, report) => sum + report.items.filter((item) => item.state === 'pending' && (item.kind !== 'mood' || isMoodFresh(item.day, now))).length,
    0,
  );
}

export async function memoryOverview(deps: MemoryRouteDeps, now: Date): Promise<MemoryOverviewView> {
  const [status, reports, persona, history, mood, global, projects, freeDiary] = await Promise.all([
    deps.dreamer.status(),
    deps.dreams.reports(now),
    deps.self.effectivePersona(),
    deps.self.personaHistory(20),
    deps.self.mood(),
    deps.memory.listAt('global', null),
    deps.memory.projects(),
    deps.memory.diaryAt(null, now),
  ]);
  return {
    status,
    reports,
    pendingCount: pendingCount(reports, now),
    persona,
    personaLimit: SELF_LIMITS.personaChars,
    personaHistory: history.map(({ id, at, source, before, after }) => ({ id, at, source, before, after })),
    mood: mood ? { ...mood, fresh: isMoodFresh(mood.day, now) } : null,
    global: {
      entries: global.map((entry) => entryView(entry, memoryPath('global', entry.name), path.join(deps.memory.root, 'global', `${entry.name}.md`))),
      usage: usageOf(global),
    },
    projects: projects.map((project) => ({
      key: project.key,
      name: project.name,
      entries: project.entries.map((entry) =>
        entryView(entry, `/memories/projects/${project.name}/${entry.name}.md`, path.join(deps.memory.root, 'projects', project.key, `${entry.name}.md`)),
      ),
      usage: usageOf(project.entries),
      latestDiary: project.latestDiary,
    })),
    freeLatestDiary: freeDiary[0]?.day ?? '',
  };
}

function entryView(entry: MemoryEntry, virtualPath: string, file: string): MemoryEntryView {
  const rule = activeMemoryRule(entry);
  return {
    name: entry.name, path: virtualPath, file, type: entry.type, description: entry.description, content: entry.content, updated: entry.updated,
    mode: memoryMode(entry), ...(rule ? { rule } : {}), ...(entry.aliases ? { aliases: entry.aliases } : {}),
  };
}

function usageOf(entries: readonly MemoryEntry[]): MemoryUsageView {
  return {
    entries: entries.length, alwaysEntries: entries.filter((entry) => memoryMode(entry) === 'always').length,
    alwaysChars: alwaysCharsOf(entries), alwaysLimit: MEMORY_LIMITS.alwaysChars,
  };
}
