// 从各来源的模型列表接口拉可用模型，给「设置」里的勾选列表用；
// 顺便记下每个模型的上下文窗口和最大输出：id 后缀标了 `[1M]` 的按后缀，接口带 `context_window` / `context_length`
// 和 `max_output_tokens`（Magpie 这类网关会给）的按字段，Gemini 原生接口的 inputTokenLimit / outputTokenLimit 也认，
// 给会话算压缩阈值、按模型收口 max_tokens。
// 在 Agent Host 里跑：key 在 XIAOHEI_PROVIDERS 环境变量里，主进程不用把明文 key 交给别人。
import type { ModelCatalogView, ProviderCatalogView } from './desktop/protocol.ts';
import { contextWindowFromLabel, modelRef, parseModelRef, type ProviderId } from './model-config.ts';
import {
  PRESET_BY_ID,
  catalogFormatFor,
  isConnectionUsable,
  normalizeProviderId,
  providersFromEnv,
  type ProviderApi,
  type ProviderConnection,
} from './model-providers.ts';

const TIMEOUT_MS = 15_000;
const MAX_MODELS_PER_PROVIDER = 200;
const MAX_PAGES = 5;
const MAX_NAME_LENGTH = 120;
/** 为了窗口拉列表失败后，这么久内不再重拉：否则列表接口不通时每一问都要先等一次超时。 */
const WINDOW_RETRY_MS = 60_000;
const ANTHROPIC_VERSION = '2023-06-01';
const GEMINI_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
/** OpenAI 官方列表里混着 embedding / 图片 / 语音模型，对话用不上。 */
const NON_CHAT_PATTERN = /(embedding|tts|whisper|transcribe|realtime|audio|moderation|dall-e|gpt-image|omni-moderation)/i;

/**
 * 每个来源最近一次拉到的「模型 id → 标注窗口 / 最大输出」，id 已去掉后缀，没标的不在表里。
 * config 是拉的时候用的协议、地址和 key：设置里改了就当没拉过。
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
  const providers = providersFromEnv(process.env);
  const entries = Object.entries(providers);
  return {
    providers: await Promise.all(entries.map(([id, connection]) => fetchProviderCatalog(id, connection))),
  };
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
 * 会话开始前调：这套配置还没拉成功过就拉一次。并发的共用一次请求。
 * 不等的话，刚启动就接着聊的长会话会按 20 万算窗口，当场被压缩。
 */
export async function ensureLabeledWindows(provider: ProviderId): Promise<void> {
  const connection = providersFromEnv(process.env)[provider];
  if (!connection || !isConnectionUsable(connection)) return;
  const config = providerConfig(provider);
  const state = windowStates.get(provider);
  if (state?.config === config) {
    if (state.windows) return;
    if (state.pending) return state.pending;
    if (state.failedAt !== undefined && Date.now() - state.failedAt < WINDOW_RETRY_MS) return;
  }
  const pending = fetchProviderCatalog(provider, connection).then(() => undefined);
  // 走到这里说明这套配置还没有拉到过窗口，不用保留旧状态；拉完 rememberWindows 会整份换掉它。
  windowStates.set(provider, { config, pending });
  return pending;
}

function providerConfig(provider: ProviderId): string {
  const connection = providersFromEnv(process.env)[provider];
  return `${connection?.api ?? ''}\n${connection?.baseUrl ?? ''}\n${connection?.apiKey ?? ''}`;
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

async function fetchProviderCatalog(provider: ProviderId, connection: ProviderConnection): Promise<ProviderCatalogView> {
  const view: ProviderCatalogView = {
    provider,
    name: connection.name,
    api: connection.api,
    configured: false,
    models: [],
  };
  if (!isConnectionUsable(connection)) return view;

  const config = providerConfig(provider);
  const result = await requestProviderCatalog(provider, connection);
  rememberWindows(provider, config, result.limits);
  return { ...view, configured: true, ...result.catalog };
}

type CatalogResult = {
  catalog: Pick<ProviderCatalogView, 'models' | 'error'>;
  limits?: ModelLimits;
};

async function requestProviderCatalog(provider: ProviderId, connection: ProviderConnection): Promise<CatalogResult> {
  const preset = PRESET_BY_ID[provider];
  const format = catalogFormatFor(connection.api, preset);
  try {
    if (format === 'anthropic') return await requestAnthropicCatalog(provider, connection);
    if (format === 'google') return await requestGoogleCatalog(connection);
    return await requestOpenAICatalog(provider, connection);
  } catch (error) {
    return { catalog: { models: [], error: errorText(error) } };
  }
}

async function requestOpenAICatalog(provider: ProviderId, connection: ProviderConnection): Promise<CatalogResult> {
  const baseUrl = connection.baseUrl.replace(/\/+$/, '');
  const data = await fetchJson(`${baseUrl}/models`, {
    headers: { authorization: `Bearer ${connection.apiKey}` },
    baseUrl,
  });
  const { models, windows, maxOutputs } = parseModels(provider, data, {
    filter: provider === 'openai' ? (id) => !NON_CHAT_PATTERN.test(id) : undefined,
  });
  const result = { models, error: undefined };
  if (models.length === 0) return { catalog: { models: [], error: '接口没有返回模型' } };
  return { catalog: result, limits: { windows, maxOutputs } };
}

async function requestAnthropicCatalog(provider: ProviderId, connection: ProviderConnection): Promise<CatalogResult> {
  const baseUrl = connection.baseUrl.replace(/\/+$/, '');
  const seen = new Set<string>();
  const models: ProviderCatalogView['models'] = [];
  const windows = new Map<string, number>();
  const maxOutputs = new Map<string, number>();
  let afterId: string | undefined;

  for (let page = 0; page < MAX_PAGES && models.length < MAX_MODELS_PER_PROVIDER; page += 1) {
    const query = `limit=1000${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ''}`;
    const data = await fetchJson(`${baseUrl}/v1/models?${query}`, {
      headers: { 'x-api-key': connection.apiKey, 'anthropic-version': ANTHROPIC_VERSION },
      baseUrl,
    });
    const parsed = parseAnthropicModels(provider, data);
    for (const model of parsed.models) {
      if (seen.has(model.ref)) continue;
      seen.add(model.ref);
      models.push(model);
      if (models.length >= MAX_MODELS_PER_PROVIDER) break;
    }
    for (const [id, window] of parsed.windows) windows.set(id, window);
    for (const [id, output] of parsed.maxOutputs) maxOutputs.set(id, output);
    if (!isRecord(data) || data.has_more !== true) break;
    const lastId = typeof data.last_id === 'string' ? data.last_id : '';
    if (!lastId || lastId === afterId) break;
    afterId = lastId;
  }
  if (models.length === 0) return { catalog: { models: [], error: '接口没有返回模型' } };
  return { catalog: { models }, limits: { windows, maxOutputs } };
}

async function requestGoogleCatalog(connection: ProviderConnection): Promise<CatalogResult> {
  const seen = new Set<string>();
  const models: ProviderCatalogView['models'] = [];
  const windows = new Map<string, number>();
  const maxOutputs = new Map<string, number>();
  let pageToken: string | undefined;

  for (let page = 0; page < MAX_PAGES && models.length < MAX_MODELS_PER_PROVIDER; page += 1) {
    const query = `pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const data = await fetchJson(`${GEMINI_MODELS_URL}?${query}`, {
      headers: { 'x-goog-api-key': connection.apiKey },
      baseUrl: 'Gemini',
    });
    const parsed = parseGoogleModels(data);
    for (const model of parsed.models) {
      if (seen.has(model.ref)) continue;
      seen.add(model.ref);
      models.push(model);
      if (models.length >= MAX_MODELS_PER_PROVIDER) break;
    }
    for (const [id, window] of parsed.windows) windows.set(id, window);
    for (const [id, output] of parsed.maxOutputs) maxOutputs.set(id, output);
    if (!isRecord(data) || typeof data.nextPageToken !== 'string' || !data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  if (models.length === 0) return { catalog: { models: [], error: '接口没有返回模型' } };
  return { catalog: { models }, limits: { windows, maxOutputs } };
}

type FetchJsonOptions = { headers: Record<string, string>; baseUrl: string };

async function fetchJson(url: string, options: FetchJsonOptions): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: options.headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`连不上 ${options.baseUrl}：${fetchErrorText(error)}`);
  }
  if (!response.ok) {
    const detail = await responseErrorText(response);
    if (response.status === 401 || response.status === 403) {
      throw new Error(`API Key 无效或没有权限（HTTP ${response.status}）`);
    }
    if (response.status === 404) {
      throw new Error('接口不存在，检查地址是否该带 /v1（Anthropic 协议不带 /v1）');
    }
    throw new Error(`HTTP ${response.status}：${detail}`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error('返回的不是模型列表');
  }
}

/**
 * OpenAI 兼容的 { data: [{ id, display_name?, context_window?, context_length?, max_output_tokens? }] }。
 * windows 是每个模型的上下文窗口，maxOutputs 是单次最大输出；键都是去掉后缀的 id。
 */
export function parseModels(
  provider: ProviderId,
  body: unknown,
  options: { filter?: (id: string) => boolean } = {},
): { models: ProviderCatalogView['models']; windows: Map<string, number>; maxOutputs: Map<string, number> } {
  const data = isRecord(body) && Array.isArray(body.data) ? body.data : null;
  if (!data) throw new Error('missing data');
  const seen = new Set<string>();
  const models: ProviderCatalogView['models'] = [];
  const windows = new Map<string, number>();
  const maxOutputs = new Map<string, number>();
  const refProvider = normalizeProviderId(provider) ?? provider;
  for (const item of data) {
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    // 有的接口在 id 后面带 [1M] 这种窗口标注，请求时不带也能调通，这里统一去掉；标的窗口另外记下。
    const id = item.id.replace(/\[[^\]]*\]$/, '');
    if (options.filter && !options.filter(id)) continue;
    const parsed = parseModelRef(modelRef(refProvider, id));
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

/** Anthropic 的 { data: [{ id, display_name? }], has_more, last_id }。 */
export function parseAnthropicModels(
  provider: ProviderId,
  body: unknown,
): { models: ProviderCatalogView['models']; windows: Map<string, number>; maxOutputs: Map<string, number> } {
  const data = isRecord(body) && Array.isArray(body.data) ? body.data : null;
  if (!data) throw new Error('missing data');
  const seen = new Set<string>();
  const models: ProviderCatalogView['models'] = [];
  const refProvider = normalizeProviderId(provider) ?? provider;
  for (const item of data) {
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    const id = item.id.replace(/\[[^\]]*\]$/, '');
    const parsed = parseModelRef(modelRef(refProvider, id));
    if (!parsed) continue;
    const ref = modelRef(parsed.provider, parsed.id);
    if (seen.has(ref)) continue;
    seen.add(ref);
    const name = typeof item.display_name === 'string' && item.display_name.trim() ? item.display_name.trim() : id;
    models.push({ ref, id, name: name.slice(0, MAX_NAME_LENGTH) });
    if (models.length >= MAX_MODELS_PER_PROVIDER) break;
  }
  return { models, windows: new Map(), maxOutputs: new Map() };
}

/** Gemini 原生列表的 { models: [{ name: 'models/xxx', displayName, inputTokenLimit, outputTokenLimit }] }。 */
export function parseGoogleModels(
  body: unknown,
): { models: ProviderCatalogView['models']; windows: Map<string, number>; maxOutputs: Map<string, number> } {
  const data = isRecord(body) && Array.isArray(body.models) ? body.models : null;
  if (!data) throw new Error('missing data');
  const seen = new Set<string>();
  const models: ProviderCatalogView['models'] = [];
  const windows = new Map<string, number>();
  const maxOutputs = new Map<string, number>();
  for (const item of data) {
    if (!isRecord(item) || typeof item.name !== 'string') continue;
    const id = item.name.replace(/^models\//, '').replace(/\[[^\]]*\]$/, '');
    if (!id || /embedding|aqa|imagen/i.test(id)) continue;
    const parsed = parseModelRef(modelRef('gemini', id));
    if (!parsed) continue;
    const ref = modelRef(parsed.provider, parsed.id);
    if (seen.has(ref)) continue;
    seen.add(ref);
    const name = typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName.trim() : id;
    models.push({ ref, id, name: name.slice(0, MAX_NAME_LENGTH) });
    const window = positiveInteger(item.inputTokenLimit);
    if (window !== undefined) windows.set(parsed.id, window);
    const maxOutput = positiveInteger(item.outputTokenLimit);
    if (maxOutput !== undefined) maxOutputs.set(parsed.id, maxOutput);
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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 接口里表示数量 / 上限的正整数；不是数字、不是整数、<= 0 都当没给。 */
function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}
