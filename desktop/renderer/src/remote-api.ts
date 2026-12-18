import type { RemotePairingView, RemoteStatusView } from '../../../src/desktop/protocol.ts';

// 设置页「手机」一节用的接口。都只在本机口上有：手机口的白名单里没有 /api/remote。

async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { ...init, headers: { 'content-type': 'application/json', ...init.headers } });
  if (!response.ok) {
    let message = response.statusText || `请求失败（${response.status}）`;
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === 'string') message = body.error;
    } catch {
      // 不是 JSON：用状态文字。
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

export async function getRemote(): Promise<RemoteStatusView> {
  return (await call<{ remote: RemoteStatusView }>('/api/remote')).remote;
}

export async function setRemoteEnabled(enabled: boolean): Promise<RemoteStatusView> {
  return (await call<{ remote: RemoteStatusView }>('/api/remote', { method: 'PUT', body: JSON.stringify({ enabled }) })).remote;
}

export async function createPairing(): Promise<RemotePairingView> {
  return (await call<{ pairing: RemotePairingView }>('/api/remote/pairing', { method: 'POST' })).pairing;
}

export async function removeRemoteDevice(id: string): Promise<RemoteStatusView> {
  return (await call<{ remote: RemoteStatusView }>(`/api/remote/devices/${encodeURIComponent(id)}`, { method: 'DELETE' })).remote;
}

export async function setConfirmCode(code: string): Promise<RemoteStatusView> {
  return (await call<{ remote: RemoteStatusView }>('/api/remote/confirm-code', { method: 'PUT', body: JSON.stringify({ code }) })).remote;
}

export async function unlockRemote(): Promise<RemoteStatusView> {
  return (await call<{ remote: RemoteStatusView }>('/api/remote/unlock', { method: 'POST' })).remote;
}
