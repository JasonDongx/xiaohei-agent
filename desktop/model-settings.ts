// 桌面端的模型设置：保存在 userData/model-settings.json（权限 600，只有本账户能读），API key 也在里面。
// 不用系统钥匙串：风险大且各平台行为不一；key 明文存本账户私有文件里，和设置文件一起按 600 权限保护。
// 小黑自己的工具读写这个目录都要确认（agent-guard 的敏感目录）；key 只按需注入 Agent Host 的环境变量，不发给渲染进程。
// 一个模型来源：通用 OpenAI 兼容 API，地址和 key 都由用户填；模型都写成「来源/模型 id」。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ModelSettingsView, ProviderSettingsView } from '../src/desktop/protocol.ts';
import {
  CONTEXT_LIMIT_RANGE,
  DEFAULT_ENABLED_MODELS,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MODEL_ID,
  DEFAULT_MEMORY_MODEL_ID,
  DEFAULT_QUICK_MODEL_ID,
  DEFAULT_REVIEW_MODEL_ID,
  DEFAULT_TITLE_MODEL_ID,
  MAX_ENABLED_MODELS,
  MAX_TOKENS_RANGE,
  PROVIDER_IDS,
  PROVIDERS,
  contextLimitFromEnv,
  effortLabel,
  effortLevelsFor,
  isContextLimit,
  isEffortLevel,
  isProviderId,
  normalizeModelRef,
  resolveEffort,
  shortModelName,
  type EffortLevel,
  type HostEnvKey,
  type ProviderId,
} from '../src/model-config.ts';
import {
  DEFAULT_STYLE,
  STYLE_ENV_KEY,
  parseStyleSettings,
  styleTextFor,
  validateStyleSettings,
  type StyleSettings,
} from '../src/style-config.ts';

type StoredProvider = {
  baseUrl?: string;
  apiKey?: string;
};

type StoredSettings = {
  version: 2;
  providers: Partial<Record<ProviderId, StoredProvider>>;
  model?: string;
  quickModel?: string;
  maxTokens?: number;
  /** 每个模型记住的上下文上限（token 数），键是「来源/模型 id」；0 表示不限。没记过的模型不在表里。 */
  contextLimits?: Record<string, number>;
  /** 每个模型记住的思考强度，键是「来源/模型 id」。只留勾选着的模型。 */
  efforts?: Record<string, EffortLevel>;
  /** 没有时用 DEFAULT_ENABLED_MODELS。 */
  enabledModels?: string[];
  /** 回答风格；没有时是默认风格（不额外加要求）。 */
  style?: StyleSettings;
};

export type ModelSettingsStore = {
  view(): ModelSettingsView;
  /** 注入 Agent Host 的完整环境变量；空字符串表示没有配置。 */
  hostEnv(): Record<HostEnvKey, string>;
  /** patch 来自渲染进程，按 unknown 校验。 */
  update(patch: unknown): Promise<ModelSettingsView>;
};

type Options = {
  file: string;
  /** 设置里没填的项沿用这里（进程环境变量）；打包后不读环境变量。 */
  fallbackEnv?: NodeJS.ProcessEnv;
  packaged: boolean;
};

const MAX_KEY_LENGTH = 512;

export async function loadModelSettings(options: Options): Promise<ModelSettingsStore> {
  let stored = await readStored(options.file);
  const env = options.packaged ? {} : (options.fallbackEnv ?? {});

  const provider = (id: ProviderId) => {
    const { baseUrlEnv, apiKeyEnv, defaultBaseUrl } = PROVIDERS[id];
    const storedKey = stored.providers[id]?.apiKey ?? '';
    const envKey = env[apiKeyEnv]?.trim() ?? '';
    return {
      baseUrl: stored.providers[id]?.baseUrl || env[baseUrlEnv]?.trim() || defaultBaseUrl,
      apiKey: storedKey || envKey,
      apiKeySource: storedKey ? 'settings' : envKey ? 'env' : 'none',
    } as const;
  };

  const models = (settings: StoredSettings) => {
    const model = settings.model || envModel(env.XIAOHEI_MODEL) || DEFAULT_MODEL_ID;
    const quickModel = settings.quickModel || envModel(env.XIAOHEI_QUICK_MODEL) || DEFAULT_QUICK_MODEL_ID;
    // 正在用的模型总在列表里，输入框的下拉才能显示当前选中项。
    const enabledModels = unique([...(settings.enabledModels ?? DEFAULT_ENABLED_MODELS), model, quickModel]);
    return { model, quickModel, enabledModels };
  };

  const maxTokens = () => stored.maxTokens || validMaxTokens(env.XIAOHEI_MAX_TOKENS) || DEFAULT_MAX_TOKENS;
  /** 每个模型记住的上下文上限；表里没这个模型就是不限。 */
  const contextLimits = (): Record<string, number> => ({ ...stored.contextLimits });
  /** 没记过时沿用环境变量里的 XIAOHEI_EFFORT，再不行用这个模型的默认档。 */
  const effortFor = (ref: string): EffortLevel => resolveEffort(ref, stored.efforts?.[ref] ?? env.XIAOHEI_EFFORT?.trim());
  const efforts = (): Record<string, EffortLevel> => {
    const { model } = models(stored);
    return { ...stored.efforts, [model]: effortFor(model) };
  };

  const view = (): ModelSettingsView => ({
    providers: PROVIDER_IDS.map((id): ProviderSettingsView => {
      const current = provider(id);
      return {
        id,
        name: PROVIDERS[id].name,
        baseUrl: current.baseUrl,
        defaultBaseUrl: PROVIDERS[id].defaultBaseUrl,
        apiKeySource: current.apiKeySource,
        apiKeyHint: current.apiKey ? current.apiKey.slice(-4) : '',
      };
    }),
    ...models(stored),
    maxTokens: maxTokens(),
    contextLimits: contextLimits(),
    efforts: efforts(),
    maxTokensRange: { ...MAX_TOKENS_RANGE },
    style: stored.style ?? DEFAULT_STYLE,
    packaged: options.packaged,
  });

  return {
    view,
    hostEnv: () => {
      const current = models(stored);
      const result = {
        XIAOHEI_MODEL: current.model,
        XIAOHEI_QUICK_MODEL: current.quickModel,
        XIAOHEI_TITLE_MODEL: envModel(env.XIAOHEI_TITLE_MODEL) || DEFAULT_TITLE_MODEL_ID,
        XIAOHEI_REVIEW_MODEL: envModel(env.XIAOHEI_REVIEW_MODEL) || DEFAULT_REVIEW_MODEL_ID,
        XIAOHEI_MEMORY_MODEL: envModel(env.XIAOHEI_MEMORY_MODEL) || DEFAULT_MEMORY_MODEL_ID,
        XIAOHEI_MAX_TOKENS: String(maxTokens()),
        // 全局兜底只跟环境变量走（打包版没有）；表里没这个模型时才用它。
        XIAOHEI_CONTEXT_LIMIT: String(contextLimitFromEnv(env)),
        // 输入框旁选的上限按模型记，Host 按会话模型从这张表里查。
        XIAOHEI_CONTEXT_LIMITS: JSON.stringify(contextLimits()),
        XIAOHEI_EFFORT: effortFor(current.model),
        // 模型跟会话走：Host 要从这张表里找这个会话模型自己的档位。
        XIAOHEI_EFFORTS: JSON.stringify(efforts()),
        // 手机上的模型选择器要列这些：Host 自己不存设置，只能由主进程推过去。
        XIAOHEI_ENABLED_MODELS: JSON.stringify(current.enabledModels),
        [STYLE_ENV_KEY]: styleTextFor(stored.style ?? DEFAULT_STYLE),
      } as Record<HostEnvKey, string>;
      for (const id of PROVIDER_IDS) {
        const { baseUrlEnv, apiKeyEnv } = PROVIDERS[id];
        const connection = provider(id);
        result[baseUrlEnv] = connection.baseUrl;
        result[apiKeyEnv] = connection.apiKey;
      }
      return result;
    },
    update: async (patch) => {
      const value = patchObject(patch, '设置');
      const next: StoredSettings = { ...stored, providers: { ...stored.providers } };

      if ('providers' in value) {
        for (const [id, raw] of Object.entries(patchObject(value.providers, '模型来源'))) {
          if (!isProviderId(id)) throw new Error(`不认识的模型来源：${id}`);
          next.providers[id] = providerPatch(id, raw, next.providers[id] ?? {});
        }
      }
      if ('enabledModels' in value) next.enabledModels = enabledModelsValue(value.enabledModels);
      if ('model' in value) next.model = modelRefValue(value.model, '会话模型');
      if ('quickModel' in value) next.quickModel = modelRefValue(value.quickModel, '划词模型');
      if ('maxTokens' in value) next.maxTokens = maxTokensValue(value.maxTokens);
      if ('contextLimits' in value) next.contextLimits = { ...next.contextLimits, ...contextLimitsValue(value.contextLimits) };
      if ('efforts' in value) next.efforts = { ...next.efforts, ...effortsValue(value.efforts) };
      if ('style' in value) next.style = validateStyleSettings(value.style);

      // 会话模型和划词模型只能从勾选的模型里选。这次改了勾选就按新列表查，否则按当前显示的列表查。
      const allowed = 'enabledModels' in value ? (next.enabledModels ?? []) : models(stored).enabledModels;
      // 还没勾选过时，列表是默认值加上正在用的模型（可能来自环境变量）。换模型前先把它存下来，
      // 否则换走之后，原来那个模型就从输入框的下拉里消失了。
      if (!next.enabledModels && ('model' in value || 'quickModel' in value)) next.enabledModels = allowed;
      const chosen = models(next);
      if (('model' in value || 'enabledModels' in value) && !allowed.includes(chosen.model)) {
        throw new Error(`会话模型 ${chosen.model} 没有勾选`);
      }
      if (('quickModel' in value || 'enabledModels' in value) && !allowed.includes(chosen.quickModel)) {
        throw new Error(`划词模型 ${chosen.quickModel} 没有勾选`);
      }

      // 取消勾选的模型不再记它的档位和上限，文件不会越积越多。
      if (next.efforts) next.efforts = pickEfforts(next.efforts, chosen.enabledModels);
      if (next.contextLimits) next.contextLimits = pickContextLimits(next.contextLimits, chosen.enabledModels);

      await writeStored(options.file, next);
      stored = next;
      return view();
    },
  };
}

function providerPatch(id: ProviderId, raw: unknown, current: StoredProvider): StoredProvider {
  const label = PROVIDERS[id].name;
  const value = patchObject(raw, label);
  const stored: StoredProvider = { ...current };

  if ('baseUrl' in value) {
    const baseUrl = normalizeBaseUrl(stringValue(value.baseUrl, `${label} 地址`), label);
    if (baseUrl) stored.baseUrl = baseUrl;
    else delete stored.baseUrl;
  }
  if ('apiKey' in value) {
    const key = stringValue(value.apiKey, `${label} API Key`).trim();
    if (!key) {
      delete stored.apiKey;
    } else {
      if (key.length > MAX_KEY_LENGTH || /\s/.test(key)) throw new Error(`${label} API Key 格式不对：不能含空格或换行`);
      stored.apiKey = key;
    }
  }
  return stored;
}

/** 文件是自己写的，但仍按字段校验，坏字段丢掉而不是让启动失败。旧版本里别的模型来源的设置在换来源后直接丢掉。 */
async function readStored(file: string): Promise<StoredSettings> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { version: 2, providers: {} };
    throw error;
  }
  const value = JSON.parse(text) as Record<string, unknown>;
  const stored: StoredSettings = { version: 2, providers: {} };
  const providers = isRecord(value.providers) ? value.providers : {};
  for (const id of PROVIDER_IDS) {
    const raw = isRecord(providers[id]) ? providers[id] : {};
    const item: StoredProvider = {};
    if (typeof raw.baseUrl === 'string' && raw.baseUrl) item.baseUrl = raw.baseUrl;
    if (typeof raw.apiKey === 'string' && raw.apiKey) item.apiKey = raw.apiKey;
    stored.providers[id] = item;
  }

  const model = typeof value.model === 'string' ? normalizeModelRef(value.model) : '';
  if (model) stored.model = model;
  const quickModel = typeof value.quickModel === 'string' ? normalizeModelRef(value.quickModel) : '';
  if (quickModel) stored.quickModel = quickModel;
  if (Array.isArray(value.enabledModels)) {
    const listed = unique(
      value.enabledModels.flatMap((item) => (typeof item === 'string' && normalizeModelRef(item) ? [normalizeModelRef(item)] : [])),
    ).slice(0, MAX_ENABLED_MODELS);
    if (listed.length > 0) stored.enabledModels = listed;
  }
  if (typeof value.maxTokens === 'number' && inMaxTokensRange(value.maxTokens)) stored.maxTokens = value.maxTokens;
  if (isRecord(value.contextLimits)) {
    const contextLimits: Record<string, number> = {};
    for (const [raw, limit] of Object.entries(value.contextLimits)) {
      const ref = normalizeModelRef(raw);
      if (ref && typeof limit === 'number' && isContextLimit(limit)) contextLimits[ref] = limit;
    }
    stored.contextLimits = contextLimits;
  }
  if (value.style !== undefined) stored.style = parseStyleSettings(value.style);
  if (isRecord(value.efforts)) {
    const efforts: Record<string, EffortLevel> = {};
    for (const [raw, level] of Object.entries(value.efforts)) {
      const ref = normalizeModelRef(raw);
      if (ref && isEffortLevel(level) && effortLevelsFor(ref).includes(level)) efforts[ref] = level;
    }
    stored.efforts = efforts;
  }
  return stored;
}

async function writeStored(file: string, data: StoredSettings): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(temporary, file);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function patchObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label}格式不对`);
  return value;
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label}必须是文本`);
  return value;
}

/** 空字符串表示恢复默认地址。 */
function normalizeBaseUrl(input: string, label: string): string {
  const raw = input.trim();
  if (!raw) return '';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} 地址不是合法的网址：${raw}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`${label} 地址只支持 http/https`);
  if (url.username || url.password) throw new Error(`${label} 地址里不要带用户名或密码`);
  // 这是 OpenAI SDK 的 baseURL（SDK 自己拼 /chat/completions），一般以 /v1 结尾。
  // 只填了域名（path 是 / 或空）就补上 /v1；其他路径（/api/v1、/compatible-mode/v1 这类）原样留着。
  const normalized = url.toString().replace(/\/+$/, '');
  return url.pathname === '/' || url.pathname === '' ? `${normalized}/v1` : normalized;
}

function modelRefValue(value: unknown, label: string): string {
  const ref = normalizeModelRef(stringValue(value, label));
  if (!ref) throw new Error(`${label}格式不对，要写成「来源/模型 id」`);
  return ref;
}

function enabledModelsValue(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('勾选的模型格式不对');
  const refs = unique(value.map((item) => modelRefValue(item, '勾选的模型')));
  if (refs.length === 0) throw new Error('至少勾选一个模型');
  if (refs.length > MAX_ENABLED_MODELS) throw new Error(`最多勾选 ${MAX_ENABLED_MODELS} 个模型`);
  return refs;
}

function maxTokensValue(value: unknown): number {
  if (typeof value !== 'number' || !inMaxTokensRange(value)) {
    throw new Error(`单次回复上限要是 ${MAX_TOKENS_RANGE.min}～${MAX_TOKENS_RANGE.max} 之间的整数`);
  }
  return value;
}

/** 0 表示取消上限；其他值要在范围内。 */
function contextLimitValue(value: unknown): number {
  if (typeof value !== 'number' || !isContextLimit(value)) {
    throw new Error(`上下文上限要留空，或者填 ${CONTEXT_LIMIT_RANGE.min}～${CONTEXT_LIMIT_RANGE.max} 之间的整数`);
  }
  return value;
}

/** 只改给出的模型；0 表示取消这个模型的上限。 */
function contextLimitsValue(value: unknown): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [raw, limit] of Object.entries(patchObject(value, '上下文上限'))) {
    const ref = modelRefValue(raw, '上下文上限的模型');
    if (typeof limit !== 'number' || !isContextLimit(limit)) {
      throw new Error(`${shortModelName(ref)} 的上下文上限只能是 0（不限）或者 ${CONTEXT_LIMIT_RANGE.min}～${CONTEXT_LIMIT_RANGE.max} 之间的整数`);
    }
    result[ref] = limit;
  }
  return result;
}

function pickContextLimits(limits: Record<string, number>, refs: readonly string[]): Record<string, number> {
  return Object.fromEntries(Object.entries(limits).filter(([ref]) => refs.includes(ref)));
}

/** 只接受这个模型自己有的档位，比如 DeepSeek 没有 xhigh。 */
function effortsValue(value: unknown): Record<string, EffortLevel> {
  const result: Record<string, EffortLevel> = {};
  for (const [raw, level] of Object.entries(patchObject(value, '思考强度'))) {
    const ref = modelRefValue(raw, '思考强度的模型');
    const levels = effortLevelsFor(ref);
    if (!isEffortLevel(level) || !levels.includes(level)) {
      throw new Error(`${shortModelName(ref)} 的思考强度只能是 ${levels.map(effortLabel).join('、')}`);
    }
    result[ref] = level;
  }
  return result;
}

function pickEfforts(efforts: Record<string, EffortLevel>, refs: readonly string[]): Record<string, EffortLevel> {
  return Object.fromEntries(Object.entries(efforts).filter(([ref]) => refs.includes(ref)));
}

function inMaxTokensRange(value: number): boolean {
  return Number.isInteger(value) && value >= MAX_TOKENS_RANGE.min && value <= MAX_TOKENS_RANGE.max;
}

function envModel(value: string | undefined): string {
  return normalizeModelRef(value?.trim() ?? '');
}

function validMaxTokens(value: string | undefined): number {
  const parsed = Number(value?.trim());
  return inMaxTokensRange(parsed) ? parsed : 0;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
