// 「记忆」页用的接口。每个改动都回一份最新的全貌，页面直接换上，不用再拉一次。
import type { DiaryDayView, MemoryOverviewView } from '../../../src/desktop/protocol.ts';

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { ...init, headers: { 'content-type': 'application/json', ...init.headers } });
  if (!response.ok) {
    let message = response.statusText || `请求失败（${response.status}）`;
    try {
      const value = (await response.json()) as { error?: unknown };
      if (typeof value.error === 'string') message = value.error;
    } catch {
      // 不是 JSON：用状态文本。
    }
    throw new Error(message);
  }
  return response.json() as Promise<T>;
}

export function fetchMemoryOverview(): Promise<MemoryOverviewView> {
  return request('/api/memory');
}

/** 侧栏按钮上的小红点：还有几条提议等着决定。 */
export async function fetchPendingCount(): Promise<number> {
  return (await request<{ count: number }>('/api/memory/pending')).count;
}

/** overwrite：性格提议和现在的性格对不上时，明确用现在的版本当基准写进去（能撤回）。 */
export function decideItem(reportId: string, itemId: string, decision: 'accept' | 'reject', options: { overwrite?: boolean } = {}): Promise<MemoryOverviewView> {
  return request(`/api/memory/reports/${encodeURIComponent(reportId)}/items/${encodeURIComponent(itemId)}`, {
    method: 'POST',
    body: JSON.stringify({ decision, ...(options.overwrite ? { overwrite: true } : {}) }),
  });
}

/** 性格提议的「AI 合并」：把现在的性格和提议合成一版（要调模型，慢一点）。 */
export function mergePersonaItem(reportId: string, itemId: string): Promise<MemoryOverviewView> {
  return request(`/api/memory/reports/${encodeURIComponent(reportId)}/items/${encodeURIComponent(itemId)}/merge`, { method: 'POST' });
}

export function undoItem(reportId: string, itemId: string): Promise<MemoryOverviewView> {
  return request(`/api/memory/reports/${encodeURIComponent(reportId)}/items/${encodeURIComponent(itemId)}/undo`, { method: 'POST' });
}

/** 开始一次手动整理。已经在整理时 Host 回 409，这里当作「已经在跑」，不算错。 */
export async function startDream(): Promise<void> {
  const response = await fetch('/api/memory/dream', { method: 'POST', headers: { 'content-type': 'application/json' } });
  if (response.ok || response.status === 409) return;
  let message = `请求失败（${response.status}）`;
  try {
    const value = (await response.json()) as { error?: unknown };
    if (typeof value.error === 'string') message = value.error;
  } catch {
    // 用状态码。
  }
  throw new Error(message);
}

export function savePersona(text: string, basis: string | null): Promise<MemoryOverviewView> {
  return request('/api/memory/persona', { method: 'PUT', body: JSON.stringify({ text, basis }) });
}

export function undoPersonaChange(changeId: string): Promise<MemoryOverviewView> {
  return request(`/api/memory/persona/history/${encodeURIComponent(changeId)}/undo`, { method: 'POST' });
}

export function clearMood(): Promise<MemoryOverviewView> {
  return request('/api/memory/mood', { method: 'DELETE' });
}

/** 某个仓库（key）或自由对话（null）留着的日记，新的在前。 */
export async function fetchDiary(project: string | null): Promise<DiaryDayView[]> {
  return (await request<{ days: DiaryDayView[] }>(`/api/memory/diary?project=${encodeURIComponent(project ?? 'free')}`)).days;
}
