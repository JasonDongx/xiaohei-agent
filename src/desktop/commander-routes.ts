// 指挥官的接口：任务列表和派单、停止、回答确认，以及一条任务变化的 SSE 流。
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError, openEventStream, readJson, sendJson, writeEvent } from './http-utils.ts';
import type { Commander } from './commander.ts';
import type { ApprovalDecision, CommanderAgentId, CommanderPermission, CommanderView } from './protocol.ts';

const DECISIONS: ApprovalDecision[] = ['allow', 'allow-session', 'allow-always', 'deny'];
const AGENTS = ['xiaohei', 'claude', 'codex'];
const PERMISSIONS: CommanderPermission[] = ['readonly', 'auto', 'full'];
/** 任务事件流的心跳：长时间没任务变化时也别让连接被中间层掐掉。 */
const HEARTBEAT_MS = 15_000;
/** 今日用量的刷新间隔：指挥官对话在跑时不产生任务事件，靠它把用量变化推给右栏。 */
const USAGE_REFRESH_MS = 4_000;

export async function routeCommander(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  commander: Commander,
): Promise<void> {
  if (req.method === 'GET' && url.pathname === '/api/commander') {
    // 读之前把增量扫一遍：会话里刚产生的用量也能算进今日统计。
    await commander.refreshUsage();
    sendJson(res, 200, commander.view());
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/commander/events') {
    openEventStream(res);
    res.flushHeaders();
    const push = (view: CommanderView) => {
      if (!res.writableEnded) writeEvent(res, view);
    };
    const unsubscribe = commander.subscribe(push);
    push(commander.view());
    // 订阅时算一次昨日/今日的用量，之后定时刷新：指挥官自己在对话里花的 token 也实时涨。
    void commander.refreshUsage();
    const beat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, HEARTBEAT_MS);
    beat.unref();
    const usageTick = setInterval(() => {
      void commander.refreshUsage();
    }, USAGE_REFRESH_MS);
    usageTick.unref();
    res.on('close', () => {
      clearInterval(beat);
      clearInterval(usageTick);
      unsubscribe();
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/commander/tasks') {
    const body = await readJson(req);
    const goal = typeof body.goal === 'string' ? body.goal : '';
    const agent = typeof body.agent === 'string' && AGENTS.includes(body.agent) ? (body.agent as CommanderAgentId) : undefined;
    if (!agent) throw new HttpError(400, 'agent 必须是 xiaohei、claude 或 codex');
    const permission = body.permission === undefined
      ? undefined
      : typeof body.permission === 'string' && PERMISSIONS.includes(body.permission as CommanderPermission)
        ? (body.permission as CommanderPermission)
        : (() => { throw new HttpError(400, 'permission 必须是 readonly、auto 或 full'); })();
    const workspaceId = body.workspaceId === undefined || body.workspaceId === null
      ? null
      : typeof body.workspaceId === 'string' ? body.workspaceId : (() => { throw new HttpError(400, 'workspaceId 必须是字符串或 null'); })();
    const task = await commander.create({
      goal,
      agent,
      workspaceId,
      ...(typeof body.title === 'string' ? { title: body.title } : {}),
      ...(permission ? { permission } : {}),
      ...(body.worktree === true ? { worktree: true } : {}),
    });
    sendJson(res, 201, { task });
    return;
  }
  const taskMatch = url.pathname.match(/^\/api\/commander\/tasks\/([A-Za-z0-9_-]+)$/);
  if (taskMatch && req.method === 'DELETE') {
    await commander.remove(taskMatch[1]);
    sendJson(res, 200, { ok: true });
    return;
  }
  const mergeMatch = url.pathname.match(/^\/api\/commander\/tasks\/([A-Za-z0-9_-]+)\/merge$/);
  if (mergeMatch && req.method === 'POST') {
    sendJson(res, 200, { task: await commander.merge(mergeMatch[1]!) });
    return;
  }
  const followupMatch = url.pathname.match(/^\/api\/commander\/tasks\/([A-Za-z0-9_-]+)\/followup$/);
  if (followupMatch && req.method === 'POST') {
    const body = await readJson(req);
    const message = typeof body.message === 'string' ? body.message : '';
    const title = typeof body.title === 'string' ? body.title : undefined;
    const task = await commander.followup({
      taskId: followupMatch[1]!,
      message,
      ...(title ? { title } : {}),
    });
    sendJson(res, 201, { task });
    return;
  }
  const stopMatch = url.pathname.match(/^\/api\/commander\/tasks\/([A-Za-z0-9_-]+)\/stop$/);
  if (stopMatch && req.method === 'POST') {
    sendJson(res, 200, { task: await commander.stop(stopMatch[1]) });
    return;
  }
  const approvalMatch = url.pathname.match(/^\/api\/commander\/tasks\/([A-Za-z0-9_-]+)\/approvals\/([A-Za-z0-9_-]+)$/);
  if (approvalMatch && req.method === 'POST') {
    const body = await readJson(req);
    const value = body.decision;
    if (typeof value !== 'string' || !DECISIONS.includes(value as ApprovalDecision)) {
      throw new HttpError(400, 'decision 必须是 allow、allow-session、allow-always 或 deny');
    }
    const rule = typeof body.rule === 'string' ? body.rule : undefined;
    const task = await commander.answerApproval(approvalMatch[1], approvalMatch[2], value as ApprovalDecision, rule);
    sendJson(res, 200, { task });
    return;
  }
  throw new HttpError(404, '找不到这个地址');
}
