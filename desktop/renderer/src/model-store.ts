import { useCallback, useEffect, useState } from 'react';
import type { ModelCatalogView } from '../../../src/desktop/protocol.ts';
import { listModelCatalog } from './api.ts';

/**
 * 各来源 /v1/models 拉到的列表，全应用共用一份：输入框的模型下拉和设置页的「可用模型」共用一次拉取。
 * 同一时刻只有一个请求在飞；这次拉不到就沿用上次的列表，只把原因显示出来。
 */
type ModelStore = {
  catalog: ModelCatalogView | null;
  loading: boolean;
  /** 这次拉取失败的原因；之前拉到过列表时照样有 catalog。 */
  error: string;
};

let state: ModelStore = { catalog: null, loading: false, error: '' };
let pending: Promise<void> | undefined;
/** 每发一次请求加一；只有最后一次的结果算数，旧请求回来得晚也不覆盖它。 */
let sequence = 0;
const listeners = new Set<(next: ModelStore) => void>();

function publish(next: ModelStore): void {
  state = next;
  for (const listener of listeners) listener(next);
}

/** force：正在飞的那次不算数，重新拉（比如刚保存了新的地址或 key）。 */
function load(force = false): Promise<void> {
  if (force) pending = undefined;
  if (pending) return pending;
  const mine = ++sequence;
  publish({ ...state, loading: true, error: '' });
  const request: Promise<void> = listModelCatalog()
    .then((catalog) => {
      if (mine === sequence) publish({ catalog, loading: false, error: '' });
    })
    .catch((caught: unknown) => {
      if (mine === sequence) {
        publish({ ...state, loading: false, error: caught instanceof Error ? caught.message : String(caught) });
      }
    })
    .finally(() => {
      if (mine === sequence) pending = undefined;
    });
  pending = request;
  return request;
}

/** 挂上就拉一次；返回的 reload 给「刷新」按钮和保存了新 key 之后用。 */
export function useModelCatalog(): ModelStore & { reload(): void } {
  const [current, setCurrent] = useState(state);
  useEffect(() => {
    listeners.add(setCurrent);
    setCurrent(state);
    void load();
    return () => {
      listeners.delete(setCurrent);
    };
  }, []);
  const reload = useCallback(() => {
    void load(true);
  }, []);
  return { ...current, reload };
}

/** 「来源/模型 id」→ 模型倍率（如 0.08X），来源没给的模型不在表里。 */
export function costRatios(catalog: ModelCatalogView | null): Record<string, string> {
  const ratios: Record<string, string> = {};
  for (const provider of catalog?.providers ?? []) {
    for (const model of provider.models) if (model.ratio) ratios[model.ref] = model.ratio;
  }
  return ratios;
}

/** 供应商 id → 显示名，输入框的模型菜单和设置页按供应商分组时用。 */
export function providerNames(catalog: ModelCatalogView | null): Record<string, string> {
  const names: Record<string, string> = {};
  for (const provider of catalog?.providers ?? []) names[provider.provider] = provider.name;
  return names;
}
