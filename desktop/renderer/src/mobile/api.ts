import type { ApprovalDecision, SessionView } from '../../../../src/desktop/protocol.ts';
import { TURNS_PER_PAGE, type TimelinePage } from './logic.ts';

// 会话、消息、提问、事件流、停止、插话这些和桌面界面是同一套接口，直接复用。
export {
  attachRun,
  cancelRun,
  clearSessionFinished,
  clearSessionInterrupted,
  createSession,
  getApprovalMode,
  getApprovalRules,
  listWorkspaces,
  removeApprovalRule,
  setSessionModel,
  steerRun,
  streamChat,
} from '../api.ts';

/**
 * 手机首页要的会话列表：电脑只发手机会显示的那部分，不发归档的、空的、定时任务的记录。
 * include 是手机此刻打开着的会话，它可能排在最近那些之外，页面要读它的标题和运行状态，所以一定带上。
 */
export async function listPhoneSessions(include?: string): Promise<SessionView[]> {
  const query = new URLSearchParams({ view: 'phone', ...(include ? { include } : {}) });
  const response = await fetch(`/api/sessions?${query}`);
  if (!response.ok) throw new Error(await errorMessage(response));
  return ((await response.json()) as { sessions: SessionView[] }).sessions;
}

/**
 * 读一段对话：最近几轮；给了 before 就读这条之前的几轮。图片只给引用（imageRefs），内容另取（imageUrl）。
 * 老版本的电脑端不认这些参数，会返回整段对话和完整图片，这里照样接得住：hasMore 当作 false。
 */
export async function loadPhoneTimeline(sessionId: string, before?: string): Promise<TimelinePage> {
  const query = new URLSearchParams({ turns: String(TURNS_PER_PAGE), images: 'ref', ...(before ? { before } : {}) });
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/messages?${query}`);
  if (!response.ok) throw new Error(await errorMessage(response));
  const body = (await response.json()) as { items: TimelinePage['items']; hasMore?: boolean; olderTurns?: number };
  return { items: body.items, hasMore: body.hasMore === true, olderTurns: body.olderTurns ?? 0 };
}

/** 对话里一张图的地址。thumb 是缩略图，full 是原图。同一张图永远不变，浏览器会长期缓存。 */
export function imageUrl(sessionId: string, itemId: string, index: number, size: 'thumb' | 'full'): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(itemId)}/${index}?size=${size}`;
}

export type MeView = {
  device: { id: string; name: string };
  /** 电脑上设了确认码没有。没设时，带风险提示的确认手机上放行不了。 */
  confirmCodeSet: boolean;
  /** 确认码输错太多次被锁定了，要回电脑解锁。 */
  locked: boolean;
};

async function errorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === 'string') return body.error;
  } catch {
    // 不是 JSON：用状态文字。
  }
  return response.statusText || `请求失败（${response.status}）`;
}

export type ModelsView = {
  /** 电脑上的默认模型：没单独选过模型的会话用它。 */
  defaultModel: string;
  /** 电脑上「设置」里勾选的模型。 */
  enabled: string[];
};

/** 模型选择器要的数据。旧版电脑端的 /api/meta 没有 enabledModels，就只有默认模型一个可选。 */
export async function getModels(): Promise<ModelsView> {
  const response = await fetch('/api/meta');
  if (!response.ok) throw new Error(await errorMessage(response));
  const meta = (await response.json()) as { modelId?: unknown; enabledModels?: unknown };
  const defaultModel = typeof meta.modelId === 'string' ? meta.modelId : '';
  const enabled = Array.isArray(meta.enabledModels) ? meta.enabledModels.filter((item): item is string => typeof item === 'string') : [];
  return { defaultModel, enabled: enabled.length > 0 ? enabled : defaultModel ? [defaultModel] : [] };
}

/** 这台设备配对过吗。没配对（401）返回 null；连不上电脑会抛网络错误。 */
export async function getMe(): Promise<MeView | null> {
  const response = await fetch('/remote/me');
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(await errorMessage(response));
  return (await response.json()) as MeView;
}

export async function pairDevice(code: string, name: string): Promise<void> {
  const response = await fetch('/remote/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name }),
  });
  if (!response.ok) throw new Error(await errorMessage(response));
}

/** 退出这台设备：令牌在电脑上作废。 */
export async function logout(): Promise<void> {
  const response = await fetch('/remote/logout', { method: 'POST' });
  if (!response.ok && response.status !== 401) throw new Error(await errorMessage(response));
}

/**
 * 批一条确认。服务端不认的话（确认码不对、已锁定、没设确认码）抛带原因的错，确认仍然挂着，用户可以改了再试。
 * 「以后都允许」（allow-always）会长期放宽权限，服务端要求带确认码，不管这条命令本身算不算高风险。
 */
export async function decideApproval(
  runId: string,
  approvalId: string,
  decision: ApprovalDecision,
  confirmCode?: string,
  /** decision 是 allow-always 时要带：存进白名单的那条规则。 */
  rule?: string,
): Promise<void> {
  const response = await fetch(`/api/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision, ...(confirmCode === undefined ? {} : { confirmCode }), ...(rule === undefined ? {} : { rule }) }),
  });
  if (!response.ok) throw new Error(await errorMessage(response));
}
