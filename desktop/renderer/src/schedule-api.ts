// 「定时」页用的接口。和 api.ts 分开放：api.ts 已经很长，这一块自成一个功能。
import type { ScheduleDraft, ScheduleFormFields, ScheduledTaskView } from '../../../src/schedule.ts';
import type { SessionView } from '../../../src/desktop/protocol.ts';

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

export async function listSchedules(): Promise<ScheduledTaskView[]> {
  return (await request<{ tasks: ScheduledTaskView[] }>('/api/schedules')).tasks;
}

export async function createSchedule(draft: ScheduleDraft): Promise<ScheduledTaskView> {
  return (await request<{ task: ScheduledTaskView }>('/api/schedules', { method: 'POST', body: JSON.stringify(draft) })).task;
}

export async function updateSchedule(id: string, draft: ScheduleDraft): Promise<ScheduledTaskView> {
  return (await request<{ task: ScheduledTaskView }>(`/api/schedules/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(draft) })).task;
}

export async function setScheduleEnabled(id: string, enabled: boolean): Promise<ScheduledTaskView> {
  return (await request<{ task: ScheduledTaskView }>(`/api/schedules/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ enabled }) })).task;
}

export async function deleteSchedule(id: string): Promise<void> {
  await request(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** 立即运行：建一个普通的试跑会话，并给回要发出去的提示词。 */
export async function startTrial(id: string): Promise<{ session: SessionView; prompt: string }> {
  return request(`/api/schedules/${encodeURIComponent(id)}/trial`, { method: 'POST' });
}

/** 「用一句话描述」：只返回表单建议，不建任务。 */
export async function parseScheduleText(text: string): Promise<ScheduleFormFields> {
  return (await request<{ fields: ScheduleFormFields }>('/api/schedules/parse', { method: 'POST', body: JSON.stringify({ text }) })).fields;
}
