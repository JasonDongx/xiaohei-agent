import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizeModelRef } from '../model-config.ts';
import { DEFAULT_COMMANDER_SQUAD, type CommanderDispatchModels } from './commander-squad.ts';
import type { ForkedFromView, ScheduledRunMeta, SessionView, WorkspaceView } from './protocol.ts';

const execFileAsync = promisify(execFile);

/** 指挥官对话的老会话 id：第一版唯一的指挥官会话。新会话用普通 session id，它作为老的子对话保留。 */
export const COMMANDER_SESSION_ID = 'commander';

type CatalogData = {
  version: 1;
  workspaces: WorkspaceView[];
  sessions: SessionView[];
  /**
   * 正在跑的会话：会话 id → 那一轮开始的时刻。运行开始时写、收尾时删，所以里面还有残留就说明
   * 上次 Host 没跑完就没了（关应用、崩溃），启动时转成会话上的 interruptedAt。
   */
  running?: Record<string, string>;
};

export class CatalogStore {
  readonly #file: string;
  #chain: Promise<void> = Promise.resolve();

  constructor(private readonly dataDir: string) {
    this.#file = path.join(dataDir, 'catalog.json');
  }

  async listWorkspaces(): Promise<WorkspaceView[]> {
    const data = await this.#readAfterWrites();
    // 指挥官任务的独立 worktree 只是会话的工作目录，不在侧栏的仓库列表里露面。
    return data.workspaces.filter((item) => !item.worktree).slice().sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));
  }

  /**
   * 指挥官任务在独立 worktree 里跑小黑会话时，给那个 worktree 登记一个不列进侧栏的仓库。
   * 同一个目录已经登记过就复用。
   */
  async addWorktreeWorkspace(dir: string, name: string): Promise<WorkspaceView> {
    const root = await workspaceRoot(dir);
    return this.#update((data) => {
      const now = new Date().toISOString();
      const existing = data.workspaces.find((item) => item.path === root);
      if (existing) return existing;
      const workspace: WorkspaceView = {
        id: makeId('ws'),
        name,
        path: root,
        createdAt: now,
        lastOpenedAt: now,
        worktree: true,
      };
      data.workspaces.push(workspace);
      return workspace;
    });
  }

  /**
   * 老的指挥官会话（固定 id `commander`）：Host 启动时没有就建一个，作为「指挥官」组里的第一条子对话。
   * 后面新建的指挥官会话都走 createCommanderSession（普通随机 id，带 commander 标记）。
   */
  async ensureCommanderSession(): Promise<SessionView> {
    return this.#update((data) => {
      const existing = data.sessions.find((item) => item.id === COMMANDER_SESSION_ID) ?? data.sessions.find((item) => item.commander);
      if (existing) {
        existing.commander = true;
        // 老会话没有队伍配置：补上默认四人（四类各 1 人，和引入队伍编排之前一致）。
        if (!Array.isArray(existing.commanderSquad)) existing.commanderSquad = [...DEFAULT_COMMANDER_SQUAD];
        return existing;
      }
      const now = new Date().toISOString();
      const session: SessionView = {
        id: COMMANDER_SESSION_ID,
        workspaceId: null,
        title: '指挥官',
        titleSource: 'manual',
        createdAt: now,
        updatedAt: now,
        commander: true,
        commanderSquad: [...DEFAULT_COMMANDER_SQUAD],
      };
      data.sessions.push(session);
      return session;
    });
  }

  /**
   * 新建一个指挥官会话（对应草稿发出的第一条消息）：普通随机 id，带 commander 标记和这支队伍。
   * 标题从「新会话」开始，发完第一句后和普通会话一样自动起名。
   */
  async createCommanderSession(squad: readonly string[], models: CommanderDispatchModels = {}): Promise<SessionView> {
    const normalized = squad.slice();
    const dispatchModels = { ...models };
    return this.#update((data) => {
      const now = new Date().toISOString();
      const session: SessionView = {
        id: makeId('session'),
        workspaceId: null,
        title: '新会话',
        titleSource: 'auto',
        createdAt: now,
        updatedAt: now,
        commander: true,
        commanderSquad: normalized,
        ...(Object.keys(dispatchModels).length > 0 ? { commanderModels: dispatchModels } : {}),
      };
      data.sessions.push(session);
      return session;
    });
  }

  /** 改指挥官会话的队伍（调用方已经校验过 squad 合法）。不动 updatedAt：改队伍不算会话里有了新动静。 */
  async setCommanderSquad(id: string, squad: readonly string[]): Promise<SessionView | undefined> {
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session || !session.commander) return undefined;
      session.commanderSquad = squad.slice();
      return session;
    });
  }

  /**
   * 改指挥官会话的派单模型（调用方已经校验并规范化过）。空对象就是把自定义全清掉，全走默认 auto。
   * 不动 updatedAt：改模型不算会话里有了新动静。
   */
  async setCommanderModels(id: string, models: CommanderDispatchModels): Promise<SessionView | undefined> {
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session || !session.commander) return undefined;
      const next = { ...models };
      if (Object.keys(next).length > 0) session.commanderModels = next;
      else delete session.commanderModels;
      return session;
    });
  }

  async addWorkspace(selectedPath: string): Promise<WorkspaceView> {
    const root = await workspaceRoot(selectedPath);
    return this.#update((data) => {
      const now = new Date().toISOString();
      const existing = data.workspaces.find((item) => item.path === root);
      if (existing) {
        existing.lastOpenedAt = now;
        return existing;
      }
      const workspace: WorkspaceView = {
        id: makeId('ws'),
        name: path.basename(root),
        path: root,
        createdAt: now,
        lastOpenedAt: now,
      };
      data.workspaces.push(workspace);
      return workspace;
    });
  }

  async getWorkspace(id: string): Promise<WorkspaceView | undefined> {
    const data = await this.#readAfterWrites();
    return data.workspaces.find((item) => item.id === id);
  }

  async listSessions(workspaceId?: string | null): Promise<SessionView[]> {
    const data = await this.#readAfterWrites();
    return data.sessions
      .filter((item) => workspaceId === undefined || item.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async createSession(workspaceId: string | null, modelId?: string): Promise<SessionView> {
    return this.#update((data) => {
      if (workspaceId && !data.workspaces.some((item) => item.id === workspaceId)) {
        throw new Error('仓库不存在，请重新选择');
      }
      const now = new Date().toISOString();
      const session: SessionView = {
        id: makeId('session'),
        workspaceId,
        title: '新会话',
        titleSource: 'auto',
        createdAt: now,
        updatedAt: now,
        ...(modelId ? { modelId } : {}),
      };
      data.sessions.push(session);
      return session;
    });
  }

  /** 改会话的模型。不动 updatedAt：换模型不算会话里有了新动静，侧栏排序不变。 */
  async setSessionModel(id: string, modelId: string): Promise<SessionView | undefined> {
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session) return undefined;
      session.modelId = modelId;
      return session;
    });
  }

  async getSession(id: string): Promise<SessionView | undefined> {
    const data = await this.#readAfterWrites();
    return data.sessions.find((item) => item.id === id);
  }

  /**
   * 分叉出来的会话：标题按 (1) (2) (3) 往前编号，模型和绑的仓库沿用源会话，
   * 其他状态（归档、置顶、运行、中断、定时身份）都不带。
   * 源会话绑的仓库已经被删了就当自由对话，不然点开会报「仓库不存在」。
   */
  async forkSession(id: string, source: SessionView, forkedFrom: ForkedFromView): Promise<SessionView> {
    return this.#update((data) => {
      const now = new Date().toISOString();
      const workspaceId =
        source.workspaceId && data.workspaces.some((item) => item.id === source.workspaceId)
          ? source.workspaceId
          : null;
      // 源会话还没起名（还是默认的「新会话」）就原样留着，让模型照常给它起名；
      // 起过名的才编号，并且钉成手动标题，别让后面自动起的名字把编号盖掉。
      const unnamed = source.title.trim() === '新会话' && (source.titleSource ?? 'auto') === 'auto';
      const session: SessionView = {
        id,
        workspaceId,
        title: unnamed ? source.title : forkTitle(source.title, data.sessions),
        titleSource: unnamed ? 'auto' : 'manual',
        createdAt: now,
        updatedAt: now,
        forkedFrom,
        ...(source.modelId ? { modelId: source.modelId } : {}),
      };
      data.sessions.push(session);
      return session;
    });
  }

  /**
   * 这一轮开始跑了。落盘是为了下次启动认得出「上次没跑完就退出了」；顺带清掉上一轮的中断提示，
   * 和「做完没看」的标识——又开了新的一轮，上一轮看没看过都不再重要。
   */
  async markSessionRunning(id: string): Promise<void> {
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session) return;
      data.running = { ...data.running, [id]: new Date().toISOString() };
      delete session.interruptedAt;
      delete session.interruptedReason;
      delete session.finishedAt;
      delete session.finishedKind;
    });
  }

  /**
   * 这一轮跑完了（正常答完或报错），先记在会话上，等用户点开看过再清。
   * 落盘是为了应用被意外关掉后，重新打开还知道哪些会话「做完没看」——这个标识原来只在界面内存里，一关就没了。
   */
  async markSessionFinished(id: string, kind: 'done' | 'failed'): Promise<void> {
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session) return;
      session.finishedAt = new Date().toISOString();
      session.finishedKind = kind;
    });
  }

  /** 用户点开会话看过了，完成提示没用了。 */
  async clearSessionFinished(id: string): Promise<SessionView | undefined> {
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session) return undefined;
      delete session.finishedAt;
      delete session.finishedKind;
      return session;
    });
  }

  /** 这一轮收尾了：正常做完、失败、被停都一样，运行标记没用了。 */
  async clearSessionRunning(id: string): Promise<void> {
    return this.#update((data) => {
      if (data.running?.[id]) delete data.running[id];
    });
  }

  /**
   * 启动时清点：残留的运行标记说明那一轮没跑完 Host 就没了，转成会话上的中断提示，侧栏据此提醒用户。
   * 用户点「停止」的那一轮会在收尾时把标记删掉；关应用时特意留着（见 server.ts 的 close），才会落到这里。
   */
  async settleInterrupted(): Promise<SessionView[]> {
    // 大多数启动都没啥要清的，看一眼就走，不白白重写一遍 catalog.json。
    if (Object.keys((await this.#readAfterWrites()).running ?? {}).length === 0) return [];
    const settled: SessionView[] = [];
    await this.#update((data) => {
      for (const [id, startedAt] of Object.entries(data.running ?? {})) {
        const session = data.sessions.find((item) => item.id === id);
        if (!session) continue;
        session.interruptedAt = startedAt;
        // 上一轮的「做完没看」被这一轮盖过去了：先让用户知道这一轮没跑完。
        delete session.finishedAt;
        delete session.finishedKind;
        settled.push(session);
      }
      data.running = {};
    });
    return settled;
  }

  /**
   * 界面那头先没了（关窗口、刷新、渲染进程崩了），这一轮当场被打断。和启动时 settleInterrupted 的效果一样，
   * 只是 Host 没退出，等不到下次启动结算：直接写进会话，重开窗口就能看到「继续」。
   * at 用那一轮开始的时刻，提示里的时间才对得上。
   * 被自动停下（防打转、轮数上限）也走这里：reason 是给用户看的那句说明，提示条拿它当正文；没有 reason 就是应用退出造成的。
   */
  async markSessionInterrupted(id: string, at?: string, reason?: string): Promise<SessionView | undefined> {
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session) return undefined;
      session.interruptedAt = at ?? new Date().toISOString();
      if (reason) session.interruptedReason = reason;
      else delete session.interruptedReason;
      // 上一轮的「做完没看」被这一轮盖过去了：先让用户知道这一轮没跑完。
      delete session.finishedAt;
      delete session.finishedKind;
      return session;
    });
  }

  /** 用户点了提示上的「忽略」，中断提示没用了。会话里接着发问也会清（见 markSessionRunning）。 */
  async clearSessionInterrupted(id: string): Promise<SessionView | undefined> {
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session) return undefined;
      delete session.interruptedAt;
      delete session.interruptedReason;
      return session;
    });
  }

  async touchSession(id: string, title?: string): Promise<SessionView> {
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session) throw new Error('会话不存在');
      session.updatedAt = new Date().toISOString();
      // 只把默认标题换成首句截断；模型起的或用户改过的不动。
      if (title && session.title === '新会话' && (session.titleSource ?? 'auto') === 'auto') {
        session.title = compactTitle(title);
      }
      return session;
    });
  }

  /**
   * 模型根据第一句提问起的标题。只在还没起过名（标记为 auto）时写，用户改过的名字不动。
   * 返回 undefined 表示没写（会话不存在，或者已经有名字了）。
   */
  async setGeneratedTitle(id: string, title: string): Promise<SessionView | undefined> {
    const clean = title.replace(/\s+/g, ' ').trim();
    if (!clean) return undefined;
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session) return undefined;
      if ((session.titleSource ?? 'auto') !== 'auto') return undefined;
      session.title = compactTitle(clean);
      session.titleSource = 'generated';
      return session;
    });
  }

  /** 用户手动改的标题。不动 updatedAt：改名不算会话里有了新动静，排序不变。 */
  async renameSession(id: string, title: string): Promise<SessionView | undefined> {
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session) return undefined;
      session.title = title;
      session.titleSource = 'manual';
      return session;
    });
  }

  /**
   * 定时任务到点要开一个会话：直接带上标题（手动起的，不让自动起名覆盖）、模型和定时元数据。
   * 标题和模型都是调用方定好的，所以不走 createSession 再改一遍，免得中间被别的读取看到「新会话」。
   */
  async createScheduledSession(
    workspaceId: string | null,
    title: string,
    schedule: ScheduledRunMeta,
    modelId?: string,
  ): Promise<SessionView> {
    return this.#update((data) => {
      if (workspaceId && !data.workspaces.some((item) => item.id === workspaceId)) {
        throw new Error('仓库不存在，请重新选择');
      }
      const now = new Date().toISOString();
      const session: SessionView = {
        id: makeId('session'),
        workspaceId,
        title,
        titleSource: 'manual',
        createdAt: now,
        updatedAt: now,
        schedule,
        ...(modelId ? { modelId } : {}),
      };
      data.sessions.push(session);
      return session;
    });
  }

  /** 把一次定时运行的结果写在会话上，不动 updatedAt。会话已经被删了返回 undefined。 */
  async recordScheduledResult(
    id: string,
    patch: Pick<ScheduledRunMeta, 'result' | 'summary' | 'deniedCount' | 'deniedSamples' | 'durationMs'>,
  ): Promise<SessionView | undefined> {
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session?.schedule) return undefined;
      session.schedule = { ...session.schedule, ...patch };
      return session;
    });
  }

  /**
   * 用户在定时会话里发了话：接管。会话留在「定时任务」组里，只是不再进收件箱；之前自动归档的（无发现）也恢复，
   * 不然用户在里面说话、会话却还收在归档里。已经是普通会话或已接管的什么也不做。
   */
  async takeOverScheduledSession(id: string): Promise<SessionView | undefined> {
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session?.schedule || session.schedule.takenOver) return session;
      session.schedule = { ...session.schedule, takenOver: true };
      delete session.archivedAt;
      return session;
    });
  }

  /**
   * 归档 / 恢复会话。归档只是从侧栏默认列表里收起来，对话文件和用量计数都不动。
   * 不动 updatedAt：归档不是会话里有了新动静，排序不变。
   */
  async setSessionArchived(id: string, archived: boolean): Promise<SessionView | undefined> {
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session) return undefined;
      if (archived) session.archivedAt = new Date().toISOString();
      else delete session.archivedAt;
      return session;
    });
  }

  /**
   * 置顶 / 取消置顶。只是摆位置：不动 updatedAt，会话里的对话和用量都不动。
   * 置顶的会话在侧栏最上面的「置顶」区，不归哪个仓库；归档的会话不在侧栏，设置页里才能看到。
   */
  async setSessionPinned(id: string, pinned: boolean): Promise<SessionView | undefined> {
    return this.#update((data) => {
      const session = data.sessions.find((item) => item.id === id);
      if (!session) return undefined;
      if (pinned) session.pinnedAt = new Date().toISOString();
      else delete session.pinnedAt;
      return session;
    });
  }

  async removeSession(id: string): Promise<SessionView | undefined> {
    return this.#update((data) => {
      const index = data.sessions.findIndex((item) => item.id === id);
      if (index < 0) return undefined;
      const [removed] = data.sessions.splice(index, 1);
      return removed;
    });
  }

  async #readAfterWrites(): Promise<CatalogData> {
    await this.#chain;
    return this.#read();
  }

  #update<T>(change: (data: CatalogData) => T): Promise<T> {
    let result: T;
    const run = this.#chain.then(async () => {
      const data = await this.#read();
      result = change(data);
      await this.#write(data);
    });
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run.then(() => result!);
  }

  async #read(): Promise<CatalogData> {
    try {
      return parseCatalog(await readFile(this.#file, 'utf8'));
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return { version: 1, workspaces: [], sessions: [] };
      }
      throw error;
    }
  }

  async #write(data: CatalogData): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    const temporary = `${this.#file}.${process.pid}.tmp`;
    // 没有正在跑的会话时不留空字段，catalog.json 里干净些。
    const snapshot = Object.keys(data.running ?? {}).length === 0 ? { ...data, running: undefined } : data;
    await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    await rename(temporary, this.#file);
  }
}

/**
 * 工作区的根目录。在 Git 仓库里就归到仓库根，选子目录也不会重复绑定；
 * 不是仓库、没装 git、git 超时或报错，都当普通目录，直接用所选目录。
 */
async function workspaceRoot(selectedPath: string): Promise<string> {
  if (!selectedPath.trim()) throw new Error('请选择仓库目录');
  let selected: string;
  try {
    selected = await realpath(path.resolve(selectedPath));
    if (!(await stat(selected)).isDirectory()) throw new Error('选择的路径不是目录');
  } catch (error) {
    if (error instanceof Error && error.message === '选择的路径不是目录') throw error;
    throw new Error(`无法读取目录：${selectedPath}`);
  }

  try {
    const { stdout } = await execFileAsync('git', ['-C', selected, 'rev-parse', '--show-toplevel'], {
      timeout: 3000,
      encoding: 'utf8',
    });
    return await realpath(stdout.trim());
  } catch {
    return selected;
  }
}

function parseCatalog(text: string): CatalogData {
  const value = JSON.parse(text) as Partial<CatalogData>;
  if (value.version !== 1 || !Array.isArray(value.workspaces) || !Array.isArray(value.sessions)) {
    throw new Error('catalog.json 格式不受支持');
  }
  // 运行标记是后加的字段：写坏了就当没有，不影响列表读出来。
  const running: Record<string, string> = {};
  if (value.running && typeof value.running === 'object') {
    for (const [id, startedAt] of Object.entries(value.running)) {
      if (typeof startedAt === 'string') running[id] = startedAt;
    }
  }
  // 会话的模型是后加的字段：没有或写坏了就当作「用默认模型」，不让整个列表读不出来。
  const sessions = value.sessions.map((session) => {
    const modelId = typeof session.modelId === 'string' ? normalizeModelRef(session.modelId) : '';
    return modelId ? { ...session, modelId } : { ...session, modelId: undefined };
  });
  return { version: 1, workspaces: value.workspaces, sessions, running };
}

/** 标题开头的分叉编号：`(1) x`。 */
const FORK_PREFIX = /^\((\d+)\)\s*/;
/** 老数据留在标题结尾的分叉编号：`x (1)`，反复分叉叠成 `x (1) (2)` 的也一起剥掉。 */
const FORK_SUFFIX = /( \(\d+\))+$/;

/** 拆出标题的正文和分叉编号：前缀优先，没有前缀再看结尾的老格式。 */
function splitForkTitle(title: string): { base: string; index: number } {
  const trimmed = title.trim();
  const prefix = trimmed.match(FORK_PREFIX);
  const rest = prefix ? trimmed.slice(prefix[0].length) : trimmed;
  const suffix = rest.match(FORK_SUFFIX);
  const base = rest.slice(0, rest.length - (suffix?.[0].length ?? 0)).trim() || rest.trim() || trimmed;
  const suffixLast = suffix?.[0].match(/\((\d+)\)$/);
  const index = prefix ? Number(prefix[1]) : suffixLast ? Number(suffixLast[1]) : 0;
  return { base, index };
}

/**
 * 分叉出来的标题：编号放最前面挂 (1) (2) (3)，侧栏截断时也看得见是第几个分叉，同一份对话反复分叉也排得下去。
 * 编号从现有标题里最大的往后接（老数据的 `x (1)` 结尾格式也认），顺带避开用户自己起的同名标题；
 * 源标题自己带编号时先剥掉再算，不会叠成「(1) x (2)」。默认的「新会话」不编号，交给 forkSession 那边决定。
 */
function forkTitle(sourceTitle: string, sessions: readonly SessionView[]): string {
  const own = splitForkTitle(sourceTitle);
  const base = own.base || sourceTitle.trim();
  if (!base) return '新会话';
  let next = Math.max(1, own.index + 1);
  for (const session of sessions) {
    const info = splitForkTitle(session.title);
    if (info.base !== base) continue;
    next = Math.max(next, info.index + 1);
  }
  return `(${next}) ${base}`;
}

function compactTitle(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return '新会话';
  return compact.length > 42 ? `${compact.slice(0, 42)}…` : compact;
}

function makeId(prefix: string): string {
  return `${prefix}-${randomUUID().replaceAll('-', '')}`;
}
