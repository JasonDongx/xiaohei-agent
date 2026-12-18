// 从模型接口的 {baseUrl}/models 拉可用模型（OpenAI 兼容格式，baseUrl 已带 /v1），给「设置」里的勾选列表用；
// 顺便记下每个模型的上下文窗口和最大输出：id 后缀标了 `[1M]` 的按后缀，接口带 `context_window` / `context_length`
// 和 `max_output_tokens`（Magpie 这类网关会给）的按字段，给会话算压缩阈值、按模型收口 max_tokens。
// 在 Agent Host 里跑：key 在它的环境变量里，主进程不用把明文 key 交给别人。
import type { ModelCatalogView, ProviderCatalogView } from './desktop/protocol.ts';
import { PROVIDER_IDS, PROVIDERS, contextWindowFromLabel, modelRef, parseModelRef, type ProviderId } from './model-config.ts';
import { providerApiKey, providerBaseUrl } from './provider.ts';

const TIMEOUT_MS = 15_000;
const MAX_MODELS_PER_PROVIDER = 200;
const MAX_NAME_LENGTH = 120;
/** 为了窗口拉列表失败后，这么久内不再重拉：否则 /v1/models 不通时每一问都要先等一次超时。 */
const WINDOW_RETRY_MS = 60_000;

/**
 * 每个来源最近一次拉到的「模型 id → 标注窗口 / 最大输出」，id 已去掉后缀，没标的不在表里。
 * config 是拉的时候用的地址和 key：设置里改了就当没拉过。
 */
type WindowState = {
  config: string;
  windows?: Map<string, number>;
  maxOutputs?: Map<string, number>;
  failedAt?: number;
  pending?: Promise<void>;
};
const windowStates = new Map<ProviderId, WindowState>();

export async function fetchModelCatalog(): Promise<ModelCatalogView> {
  return { providers: await Promise.all(PROVIDER_IDS.map(fetchProviderCatalog)) };
}

/** 列表里这个模型标的窗口。还没拉到、地址或 key 改过、id 没标时是 undefined。 */
export function labeledContextWindow(provider: ProviderId, id: string): number | undefined {
  const state = windowStates.get(provider);
  return state?.config === providerConfig(provider) ? state.windows?.get(id) : undefined;
}

/** 列表里这个模型标的单次最大输出（max_output_tokens）。没标时是 undefined，按来源硬顶。 */
export function labeledMaxOutput(provider: ProviderId, id: string): number | undefined {
  const state = windowStates.get(provider);
  return state?.config === providerConfig(provider) ? state.maxOutputs?.get(id) : undefined;
}

/**
 * 会话开始前调：这套地址和 key 还没拉成功过就拉一次。并发的共用一次请求。
 * 不等的话，刚启动就接着聊的长会话会按 20 万算窗口，当场被压缩。
 */
export async function ensureLabeledWindows(provider: ProviderId): Promise<void> {
  const config = providerConfig(provider);
  const state = windowStates.get(provider);
  if (state?.config === config) {
    if (state.windows) return;
    if (state.pending) return state.pending;
    if (state.failedAt !== undefined && Date.now() - state.failedAt < WINDOW_RETRY_MS) return;
  }
  const pending = fetchProviderCatalog(provider).then(() => undefined);
  // 走到这里说明这套配置还没有拉到过窗口，不用保留旧状态；拉完 rememberWindows 会整份换掉它。
  windowStates.set(provider, { config, pending });
  return pending;
}

function providerConfig(provider: ProviderId): string {
  return `${providerBaseUrl(provider)}\n${providerApiKey(provider)}`;
}

type ModelLimits = { windows: Map<string, number>; maxOutputs: Map<string, number> };

/** 拉完记一笔。失败时同一套配置之前拉到的窗口和最大输出照用，只记下失败时间。 */
function rememberWindows(provider: ProviderId, config: string, limits: ModelLimits | undefined): void {
  if (limits) {
    windowStates.set(provider, { config, windows: limits.windows, maxOutputs: limits.maxOutputs });
    return;
  }
  const previous = windowStates.get(provider);
  windowStates.set(provider, {
    config,
    ...(previous?.config === config && previous.windows
      ? { windows: previous.windows, maxOutputs: previous.maxOutputs }
      : {}),
    failedAt: Date.now(),
  });
}

async function fetchProviderCatalog(provider: ProviderId): Promise<ProviderCatalogView> {
  const config = providerConfig(provider);
  const view = await requestProviderCatalog(provider);
  rememberWindows(provider, config, view.limits);
  return view.catalog;
}

async function requestProviderCatalog(
  provider: ProviderId,
): Promise<{ catalog: ProviderCatalogView; limits?: ModelLimits }> {
  const view: ProviderCatalogView = { provider, name: PROVIDERS[provider].name, models: [] };
  const failed = (error: string) => ({ catalog: { ...view, error } });
  const baseUrl = providerBaseUrl(provider).replace(/\/+$/, '');
  const apiKey = providerApiKey(provider);
  if (!baseUrl || !apiKey) return failed('还没有填 API Key，保存后再刷新');

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return failed(`连不上 ${baseUrl}：${fetchErrorText(error)}`);
  }
  if (!response.ok) return failed(`HTTP ${response.status}：${await responseErrorText(response)}`);

  try {
    const { models, windows, maxOutputs } = parseModels(provider, await response.json());
    return { catalog: { ...view, models }, limits: { windows, maxOutputs } };
  } catch {
    return failed('返回的不是模型列表');
  }
}

/**
 * OpenAI 兼容的 { data: [{ id, display_name?, context_window?, context_length?, max_output_tokens? }] }。
 * windows 是每个模型的上下文窗口，maxOutputs 是单次最大输出；键都是去掉后缀的 id。
 */
export function parseModels(
  provider: ProviderId,
  body: unknown,
): { models: ProviderCatalogView['models']; windows: Map<string, number>; maxOutputs: Map<string, number> } {
  const data = isRecord(body) && Array.isArray(body.data) ? body.data : null;
  if (!data) throw new Error('missing data');
  const seen = new Set<string>();
  const models: ProviderCatalogView['models'] = [];
  const windows = new Map<string, number>();
  const maxOutputs = new Map<string, number>();
  for (const item of data) {
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    // 有的接口在 id 后面带 [1M] 这种窗口标注，请求时不带也能调通，这里统一去掉；标的窗口另外记下。
    const id = item.id.replace(/\[[^\]]*\]$/, '');
    const parsed = parseModelRef(modelRef(provider, id));
    if (!parsed) continue;
    const ref = modelRef(parsed.provider, parsed.id);
    // 窗口：id 后缀优先，其次接口给的 context_window / context_length（Magpie 会给 116000 这种准确数）。
    const window =
      contextWindowFromLabel(item.id) ?? positiveInteger(item.context_window) ?? positiveInteger(item.context_length);
    // 同一个模型带后缀和不带后缀各列一次时，列表里只留一个，标的窗口和最大输出照样记上。
    if (window !== undefined) windows.set(parsed.id, window);
    const maxOutput = positiveInteger(item.max_output_tokens) ?? positiveInteger(item.max_completion_tokens);
    if (maxOutput !== undefined) maxOutputs.set(parsed.id, maxOutput);
    if (seen.has(ref)) continue;
    seen.add(ref);
    const name = typeof item.display_name === 'string' && item.display_name.trim() ? item.display_name.trim() : id;
    models.push({ ref, id, name: name.slice(0, MAX_NAME_LENGTH) });
    if (models.length >= MAX_MODELS_PER_PROVIDER) break;
  }
  return { models, windows, maxOutputs };
}

async function responseErrorText(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  try {
    const value = JSON.parse(text) as { error?: { message?: unknown } | unknown };
    const message = isRecord(value.error) ? value.error.message : value.error;
    if (typeof message === 'string' && message) return message.slice(0, 200);
  } catch {
    // 不是 JSON 就用原文
  }
  return text.slice(0, 200) || response.statusText || '请求失败';
}

function fetchErrorText(error: unknown): string {
  if (error instanceof Error && error.name === 'TimeoutError') return `${TIMEOUT_MS / 1000} 秒没有响应`;
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  if (cause && typeof cause.code === 'string') return cause.code;
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 接口里表示数量 / 上限的正整数；不是数字、不是整数、<= 0 都当没给。 */
function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}
