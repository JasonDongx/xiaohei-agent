// /api/schedules/*：「定时」页用。存储规则在 ScheduleStore，这里只管解析请求、把错误翻成 HTTP。
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseSchedule } from '../schedule-parse.ts';
import { readDraft, type ScheduledTask, type ScheduledTaskView } from '../schedule.ts';
import type { CatalogStore } from './catalog.ts';
import { HttpError, readJson, sendJson } from './http-utils.ts';
import type { SessionView } from './protocol.ts';
import { ScheduleError, type ScheduleStore } from './schedule-store.ts';
import type { Scheduler } from './scheduler.ts';

const TASK_PATH = /^\/api\/schedules\/([A-Za-z0-9_-]{1,64})(?:\/(trial))?$/;

export type ScheduleRouteDeps = {
  store: ScheduleStore;
  catalog: CatalogStore;
  scheduler: Scheduler;
  /** 和调度器用同一个时钟：算「下次什么时候跑」、判断一次性任务的时间过没过，都要和它对得上。 */
  now: () => Date;
};

function toView(task: ScheduledTask, scheduler: Scheduler): ScheduledTaskView {
  return { ...task, running: scheduler.isRunning(task.id) };
}

function wrap<T>(promise: Promise<T>): Promise<T> {
  return promise.catch((error: unknown) => {
    if (error instanceof ScheduleError) throw new HttpError(400, error.message);
    throw error;
  });
}

/** 处理 /api/schedules 开头的请求。路径和方法对不上时抛 404。 */
export async function routeSchedules(req: IncomingMessage, res: ServerResponse, url: URL, deps: ScheduleRouteDeps): Promise<void> {
  const { store, catalog, scheduler, now } = deps;
  const { pathname } = url;
  const method = req.method ?? 'GET';

  if (pathname === '/api/schedules' && method === 'GET') {
    // 文件是给人改的：读列表前先看一眼有没有外部改动，改过就同步进来（没改只花一个 stat）。
    // 定时页打开时、每 15 秒轮询一次，都走这里，所以外部弄完任务，打开页面就能看到。
    await store.reloadExternal(now());
    sendJson(res, 200, { tasks: store.list().map((task) => toView(task, scheduler)) });
    return;
  }

  if (pathname === '/api/schedules' && method === 'POST') {
    const draft = readDraft(await readJson(req, 32_000));
    if (!draft) throw new HttpError(400, '任务内容格式不对');
    await checkWorkspace(catalog, draft.workspaceId);
    const task = await wrap(store.create(draft, now()));
    sendJson(res, 201, { task: toView(task, scheduler) });
    return;
  }

  // 「用一句话描述」：只给表单建议，不建任务。
  if (pathname === '/api/schedules/parse' && method === 'POST') {
    const body = await readJson(req, 4_000);
    if (typeof body.text !== 'string') throw new HttpError(400, 'text 必须是字符串');
    try {
      const parsed = await parseSchedule(body.text);
      // 点名的仓库按目录名匹配已绑定的；匹配不上就不填，让用户自己选。
      const hint = parsed.workspaceHint?.toLowerCase();
      const workspaces = hint ? await catalog.listWorkspaces() : [];
      const matched = hint ? workspaces.find((item) => item.name.toLowerCase() === hint) : undefined;
      const { workspaceHint: _hint, ...fields } = parsed;
      sendJson(res, 200, { fields: { ...fields, ...(matched ? { workspaceId: matched.id } : {}) } });
    } catch (error) {
      throw new HttpError(422, error instanceof Error ? error.message : String(error));
    }
    return;
  }

  const match = TASK_PATH.exec(pathname);
  if (!match) throw new HttpError(404, '没有这个接口');
  const id = match[1]!;
  const action = match[2];

  if (action === 'trial' && method === 'POST') {
    // 立即运行：用户在场，所以只建一个普通会话（带任务的仓库和模型），提示词由界面像用户自己发问一样发出去，
    // 确认卡、「以后都允许」、停止都走现成的流程。它不进收件箱，也不动任务的计划。
    const task = store.get(id);
    if (!task) throw new HttpError(404, '这个任务已经不在了');
    await checkWorkspace(catalog, task.workspaceId);
    const created = await catalog.createSession(task.workspaceId, task.modelId);
    const session = (await catalog.renameSession(created.id, `试跑：${task.name}`)) ?? created;
    sendJson(res, 201, { session: session satisfies SessionView, prompt: task.prompt });
    return;
  }

  if (!action && method === 'PATCH') {
    const body = await readJson(req, 32_000);
    // 只传 enabled：启用 / 停用；否则是改内容。
    if (Object.keys(body).length === 1 && typeof body.enabled === 'boolean') {
      const task = await wrap(store.setEnabled(id, body.enabled, now()));
      if (!task) throw new HttpError(404, '这个任务已经不在了');
      sendJson(res, 200, { task: toView(task, scheduler) });
      return;
    }
    const draft = readDraft(body);
    if (!draft) throw new HttpError(400, '任务内容格式不对');
    await checkWorkspace(catalog, draft.workspaceId);
    const task = await wrap(store.update(id, draft, now()));
    if (!task) throw new HttpError(404, '这个任务已经不在了');
    sendJson(res, 200, { task: toView(task, scheduler) });
    return;
  }

  if (!action && method === 'DELETE') {
    // 正在跑的不让删：它的会话和记账还在进行。运行记录（会话）本身删任务后仍留着。
    if (scheduler.isRunning(id)) throw new HttpError(409, '这个任务正在运行，等它跑完再删');
    if (!(await store.remove(id))) throw new HttpError(404, '这个任务已经不在了');
    sendJson(res, 200, { ok: true });
    return;
  }

  throw new HttpError(405, '不支持这个请求方法');
}

async function checkWorkspace(catalog: CatalogStore, workspaceId: string | null): Promise<void> {
  if (workspaceId !== null && !(await catalog.getWorkspace(workspaceId))) {
    throw new HttpError(400, '仓库不存在，请重新选择');
  }
}
