// 桌面端的模型设置：保存在 userData/model-settings.json（权限 600，只有本账户能读），API key 也在里面。
// 不用系统钥匙串：风险大且各平台行为不一；key 明文存本账户私有文件里，和设置文件一起按 600 权限保护。
// 小黑自己的工具读写这个目录都要确认（agent-guard 的敏感目录）；key 只按需注入 Agent Host 的环境变量，不发给渲染进程。
//
// v3：内置 9 个厂商预设（providers 里记地址 / Key 覆盖），加上自定义来源（customProviders，含预置的
// id 为 magpie 的「本机 Magpie 网关」）。模型都写成「来源/模型 id」；旧 api/... 归一成 magpie/...。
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
  contextLimitFromEnv,
  effortLabel,
  effortLevelsFor,
  isContextLimit,
  isEffortLevel,
  normalizeModelRef,
  resolveEffort,
  shortModelName,
  type EffortLevel,
  type HostEnvKey,
  type ProviderId,
} from '../src/model-config.ts';
import {
  MAGPIE_DEFAULT_BASE_URL,
  MAGPIE_NAME,
  MAGPIE_NOTE,
  MAGPIE_PROVIDER_ID,
  MAX_CUSTOM_PROVIDERS,
  PRESET_BY_ID,
  PROVIDER_PRESETS,
  isCustomProviderId,
  isPresetId,
  isProviderApi,
  normalizeProviderId,
  type ProviderApi,
  type ProviderConnection,
} from '../src/model-providers.ts';
import {
  DEFAULT_STYLE,
  STYLE_ENV_KEY,
  parseStyleSettings,
  styleTextFor,
  validateStyleSettings,
  type StyleSettings,
} from '../src/style-config.ts';

type StoredConnection = {
  baseUrl?: string;
  apiKey?: string;
};

type StoredCustomProvider = {
  id: string;
  name: string;
  api: ProviderApi;
  baseUrl?: string;
  apiKey?: string;
};

type StoredSettings = {
  version: 3;
  /** 内置预设的连接覆盖（没改过的项不在表里，地址走预设默认值）。 */
  providers: Record<string, StoredConnection>;
  /** 自定义来源；第一条默认是预置的 magpie（用户删了就没了）。 */
  customProviders: StoredCustomProvider[];
  /** 下一个自定义来源的编号，删掉的不复用。 */
  nextCustom?: number;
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
const MAX_NAME_LENGTH = 40;
const CUSTOM_ID_PATTERN = /^custom-([1-9][0-9]{0,2})$/;

type ResolvedProvider = {
  id: ProviderId;
  kind: 'preset' | 'custom';
  name: string;
  api: ProviderApi;
  baseUrl: string;
  defaultBaseUrl: string;
  apiKey: string;
  apiKeySource: 'settings' | 'env' | 'none';
  configured: boolean;
  keyPlaceholder: string;
  consoleUrl?: string;
  note?: string;
};

function seededMagpie(): StoredCustomProvider {
  return { id: MAGPIE_PROVIDER_ID, name: MAGPIE_NAME, api: 'openai-completions' };
}

function freshStored(): StoredSettings {
  return { version: 3, providers: {}, customProviders: [seededMagpie()], nextCustom: 1 };
}

export async function loadModelSettings(options: Options): Promise<ModelSettingsStore> {
  let stored = await readStored(options.file);
  const env = options.packaged ? {} : (options.fallbackEnv ?? {});

  const customById = (settings: StoredSettings, id: string): StoredCustomProvider | undefined =>
    settings.customProviders.find((item) => item.id === id);

  const resolvePreset = (settings: StoredSettings, id: string): ResolvedProvider => {
    const preset = PRESET_BY_ID[id];
    const saved = settings.providers[id] ?? {};
    const baseUrl = saved.baseUrl?.trim() || preset.defaultBaseUrl;
    const apiKey = saved.apiKey?.trim() ?? '';
    return {
      id,
      kind: 'preset',
      name: preset.name,
      api: preset.api,
      baseUrl,
      defaultBaseUrl: preset.defaultBaseUrl,
      apiKey,
      apiKeySource: apiKey ? 'settings' : 'none',
      configured: Boolean(baseUrl && apiKey),
      keyPlaceholder: preset.keyPlaceholder,
      ...(preset.consoleUrl ? { consoleUrl: preset.consoleUrl } : {}),
      note: preset.note,
    };
  };

  const resolveCustom = (custom: StoredCustomProvider): ResolvedProvider => {
    const isMagpie = custom.id === MAGPIE_PROVIDER_ID;
    const storedBase = custom.baseUrl?.trim() ?? '';
    const envBase = isMagpie ? (env.XIAOHEI_BASE_URL?.trim() ?? '') : '';
    const baseUrl = storedBase || envBase || (isMagpie ? MAGPIE_DEFAULT_BASE_URL : '');
    const storedKey = custom.apiKey?.trim() ?? '';
    const envKey = isMagpie ? (env.XIAOHEI_API_KEY?.trim() ?? '') : '';
    const apiKey = storedKey || envKey;
    return {
      id: custom.id,
      kind: 'custom',
      name: custom.name,
      api: custom.api,
      baseUrl,
      defaultBaseUrl: '',
      apiKey,
      apiKeySource: storedKey ? 'settings' : envKey ? 'env' : 'none',
      configured: Boolean(baseUrl && apiKey),
      keyPlaceholder: isMagpie ? 'magpie-xiaohei' : 'sk-…',
      ...(isMagpie ? { note: MAGPIE_NOTE } : {}),
    };
  };

  /** 所有来源：内置预设（按预设顺序）在前，自定义来源（含 magpie）在后。 */
  const resolveAll = (settings: StoredSettings): ResolvedProvider[] => [
    ...PROVIDER_PRESETS.map((preset) => resolvePreset(settings, preset.id)),
    ...settings.customProviders.map(resolveCustom),
  ];

  const models = (settings: StoredSettings) => {
    const model = settings.model || envModel(env.XIAOHEI_MODEL) || DEFAULT_MODEL_ID;
    const quickModel = settings.quickModel || envModel(env.XIAOHEI_QUICK_MODEL) || DEFAULT_QUICK_MODEL_ID;
    // 正在用的模型总在列表里，输入框的下拉才能显示当前选中项。
    const enabledModels = unique([...(settings.enabledModels ?? DEFAULT_ENABLED_MODELS), model, quickModel]);
    return { model, quickModel, enabledModels };
  };

  const maxTokens = (settings: StoredSettings = stored) =>
    settings.maxTokens || validMaxTokens(env.XIAOHEI_MAX_TOKENS) || DEFAULT_MAX_TOKENS;
  const contextLimits = (settings: StoredSettings = stored): Record<string, number> => ({ ...settings.contextLimits });
  const effortFor = (settings: StoredSettings, ref: string): EffortLevel =>
    resolveEffort(ref, settings.efforts?.[ref] ?? env.XIAOHEI_EFFORT?.trim());
  const efforts = (settings: StoredSettings): Record<string, EffortLevel> => {
    const { model } = models(settings);
    return { ...settings.efforts, [model]: effortFor(settings, model) };
  };

  const view = (): ModelSettingsView => {
    const providers: ProviderSettingsView[] = resolveAll(stored).map((provider) => ({
      id: provider.id,
      kind: provider.kind,
      name: provider.name,
      api: provider.api,
      baseUrl: provider.baseUrl,
      defaultBaseUrl: provider.defaultBaseUrl,
      apiKeySource: provider.apiKeySource,
      apiKeyHint: provider.apiKey ? provider.apiKey.slice(-4) : '',
      configured: provider.configured,
      keyPlaceholder: provider.keyPlaceholder,
      ...(provider.consoleUrl ? { consoleUrl: provider.consoleUrl } : {}),
      ...(provider.note ? { note: provider.note } : {}),
    }));
    return {
      providers,
      ...models(stored),
      maxTokens: maxTokens(),
      contextLimits: contextLimits(),
      efforts: efforts(stored),
      maxTokensRange: { ...MAX_TOKENS_RANGE },
      style: stored.style ?? DEFAULT_STYLE,
      packaged: options.packaged,
    };
  };

  return {
    view,
    hostEnv: () => {
      const current = models(stored);
      const resolved = resolveAll(stored);
      const table: Record<string, ProviderConnection> = {};
      for (const provider of resolved) {
        table[provider.id] = {
          api: provider.api,
          name: provider.name,
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
        };
      }
      const magpie = resolved.find((provider) => provider.id === MAGPIE_PROVIDER_ID);
      const result = {
        XIAOHEI_PROVIDERS: JSON.stringify(table),
        XIAOHEI_BASE_URL: magpie?.baseUrl ?? '',
        XIAOHEI_API_KEY: magpie?.apiKey ?? '',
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
        XIAOHEI_EFFORT: effortFor(stored, current.model),
        // 模型跟会话走：Host 要从这张表里找这个会话模型自己的档位。
        XIAOHEI_EFFORTS: JSON.stringify(efforts(stored)),
        // 手机上的模型选择器要列这些：Host 自己不存设置，只能由主进程推过去。
        XIAOHEI_ENABLED_MODELS: JSON.stringify(current.enabledModels),
        [STYLE_ENV_KEY]: styleTextFor(stored.style ?? DEFAULT_STYLE),
      } as Record<HostEnvKey, string>;
      return result;
    },
    update: async (patch) => {
      const value = patchObject(patch, '设置');
      const next: StoredSettings = {
        ...stored,
        providers: { ...stored.providers },
        customProviders: stored.customProviders.map((item) => ({ ...item })),
      };

      // 先处理自定义来源的增删，后面的 providers 更新才能改到新加的那条。
      if ('customProviders' in value) {
        const ops = patchObject(value.customProviders, '自定义来源');
        if ('add' in ops) addCustomProvider(next, ops.add);
        if ('remove' in ops) removeCustomProvider(next, stringValue(ops.remove, '删除的自定义来源'), models(next));
      }

      if ('providers' in value) {
        for (const [id, raw] of Object.entries(patchObject(value.providers, '模型来源'))) {
          updateProvider(next, id, raw);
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

function addCustomProvider(settings: StoredSettings, raw: unknown): void {
  const userCustoms = settings.customProviders.filter((item) => item.id !== MAGPIE_PROVIDER_ID).length;
  if (userCustoms >= MAX_CUSTOM_PROVIDERS) {
    throw new Error(`最多添加 ${MAX_CUSTOM_PROVIDERS} 个自定义来源`);
  }
  const value = patchObject(raw, '自定义来源');
  const api = 'api' in value ? providerApiValue(value.api, '自定义来源的接口类型') : 'openai-completions';
  const name = 'name' in value ? nameValue(value.name) : '自定义来源';
  const baseUrl = 'baseUrl' in value ? normalizeBaseUrl(stringValue(value.baseUrl, '自定义来源 地址'), api, '自定义来源') : '';
  const apiKey = 'apiKey' in value ? apiKeyValue(value.apiKey, '自定义来源 API Key') : '';

  let n = Math.max(settings.nextCustom ?? 1, maxCustomNumber(settings.customProviders) + 1);
  while (settings.customProviders.some((item) => item.id === `custom-${n}`)) n += 1;
  const id = `custom-${n}`;
  settings.nextCustom = n + 1;
  settings.customProviders.push({
    id,
    name,
    api,
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
  });
}

function removeCustomProvider(settings: StoredSettings, id: string, current: { model: string; quickModel: string; enabledModels: string[] }): void {
  const target = settings.customProviders.find((item) => item.id === id);
  if (!target) throw new Error(`找不到自定义来源：${id}`);
  const keep = current.enabledModels.filter((ref) => providerOfRef(ref) !== id);
  if (keep.length === 0) {
    throw new Error('至少保留一个勾选模型：先勾选别的模型，再删除这个来源');
  }
  settings.customProviders = settings.customProviders.filter((item) => item.id !== id);
  const model = providerOfRef(current.model) === id ? keep[0] : current.model;
  const quickModel = providerOfRef(current.quickModel) === id ? keep[0] : current.quickModel;
  settings.model = model;
  settings.quickModel = quickModel;
  settings.enabledModels = keep.includes(model) && keep.includes(quickModel) ? keep : unique([...keep, model, quickModel]);
  if (settings.efforts) settings.efforts = pickEfforts(settings.efforts, settings.enabledModels);
  if (settings.contextLimits) settings.contextLimits = pickContextLimits(settings.contextLimits, settings.enabledModels);
}

function updateProvider(settings: StoredSettings, id: string, raw: unknown): void {
  if (!isKnownProviderForStored(settings, id)) throw new Error(`不认识的模型来源：${id}`);
  const value = patchObject(raw, `模型来源 ${id}`);
  if (isPresetId(id)) {
    if ('name' in value || 'api' in value) throw new Error(`内置预设 ${id} 不能修改名称或接口类型`);
    const label = PRESET_BY_ID[id].name;
    const stored = { ...(settings.providers[id] ?? {}) };
    if ('baseUrl' in value) {
      const baseUrl = normalizeBaseUrl(stringValue(value.baseUrl, `${label} 地址`), PRESET_BY_ID[id].api, label);
      if (baseUrl) stored.baseUrl = baseUrl;
      else delete stored.baseUrl;
    }
    if ('apiKey' in value) setConnectionKey(stored, value.apiKey, `${label} API Key`);
    settings.providers[id] = stored;
    return;
  }

  const custom = settings.customProviders.find((item) => item.id === id);
  if (!custom) throw new Error(`找不到自定义来源：${id}`);
  const label = custom.name;
  if ('name' in value) custom.name = nameValue(value.name);
  let api = custom.api;
  if ('api' in value) {
    api = providerApiValue(value.api, `${label} 的接口类型`);
    custom.api = api;
  }
  if ('baseUrl' in value) {
    const baseUrl = normalizeBaseUrl(stringValue(value.baseUrl, `${label} 地址`), api, custom.name);
    if (baseUrl) custom.baseUrl = baseUrl;
    else delete custom.baseUrl;
  } else if ('api' in value && custom.baseUrl) {
    // 改了协议但没重填地址：按新协议重新规整已有地址（比如 Anthropic 去掉 /v1）。
    custom.baseUrl = normalizeBaseUrl(custom.baseUrl, api, custom.name) || undefined;
    if (!custom.baseUrl) delete custom.baseUrl;
  }
  if ('apiKey' in value) {
    const stored: StoredConnection = { ...(custom.apiKey ? { apiKey: custom.apiKey } : {}) };
    setConnectionKey(stored, value.apiKey, `${custom.name} API Key`);
    if (stored.apiKey) custom.apiKey = stored.apiKey;
    else delete custom.apiKey;
  }
}

function isKnownProviderForStored(settings: StoredSettings, id: string): boolean {
  if (isPresetId(id)) return true;
  return settings.customProviders.some((item) => item.id === id);
}

function setConnectionKey(stored: StoredConnection, value: unknown, label: string): void {
  const key = apiKeyValue(value, label);
  if (key) stored.apiKey = key;
  else delete stored.apiKey;
}

/** 文件是自己写的，但仍按字段校验，坏字段丢掉而不是让启动失败。v2 文件读的时候自动迁到 v3。 */
async function readStored(file: string): Promise<StoredSettings> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return freshStored();
    throw error;
  }
  const value = JSON.parse(text) as Record<string, unknown>;
  const isV3 = value.version === 3;
  const stored: StoredSettings = isV3
    ? { version: 3, providers: {}, customProviders: [] }
    : migrateV2(value);

  if (isV3) {
    const providers = isRecord(value.providers) ? value.providers : {};
    for (const preset of PROVIDER_PRESETS) {
      const entry = providers[preset.id];
      const raw: Record<string, unknown> = isRecord(entry) ? entry : {};
      const item: StoredConnection = {};
      if (typeof raw.baseUrl === 'string' && raw.baseUrl.trim()) item.baseUrl = raw.baseUrl.trim();
      if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) item.apiKey = raw.apiKey.trim();
      if (item.baseUrl || item.apiKey) stored.providers[preset.id] = item;
    }
    const customList: unknown[] = Array.isArray(value.customProviders) ? value.customProviders : [];
    const seen = new Set<string>();
    let userCustoms = 0;
    for (const raw of customList) {
      if (!isRecord(raw)) continue;
      const id = typeof raw.id === 'string' ? raw.id : '';
      if (!isCustomProviderId(id) || seen.has(id)) continue;
      if (id !== MAGPIE_PROVIDER_ID && userCustoms >= MAX_CUSTOM_PROVIDERS) continue;
      seen.add(id);
      const api = isProviderApi(raw.api) ? raw.api : 'openai-completions';
      const name =
        typeof raw.name === 'string' && raw.name.trim()
          ? raw.name.trim().slice(0, MAX_NAME_LENGTH)
          : id === MAGPIE_PROVIDER_ID
            ? MAGPIE_NAME
            : '自定义来源';
      const item: StoredCustomProvider = { id, name, api };
      if (typeof raw.baseUrl === 'string' && raw.baseUrl.trim()) item.baseUrl = raw.baseUrl.trim();
      if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) item.apiKey = raw.apiKey.trim();
      stored.customProviders.push(item);
      if (id !== MAGPIE_PROVIDER_ID) userCustoms += 1;
    }
    const next = typeof value.nextCustom === 'number' && Number.isInteger(value.nextCustom) && value.nextCustom > 0
      ? value.nextCustom
      : maxCustomNumber(stored.customProviders) + 1;
    stored.nextCustom = Math.max(next, maxCustomNumber(stored.customProviders) + 1);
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

/** v2 只有一个通用来源 api（默认是 Magpie 网关）：搬成自定义来源 magpie，引用 api/... 归一成 magpie/...。 */
function migrateV2(value: Record<string, unknown>): StoredSettings {
  const providers = isRecord(value.providers) ? value.providers : {};
  const legacy = isRecord(providers.api) ? providers.api : {};
  const magpie: StoredCustomProvider = { id: MAGPIE_PROVIDER_ID, name: MAGPIE_NAME, api: 'openai-completions' };
  if (typeof legacy.baseUrl === 'string' && legacy.baseUrl.trim()) {
    try {
      const normalized = normalizeBaseUrl(legacy.baseUrl, 'openai-completions', MAGPIE_NAME);
      if (normalized) magpie.baseUrl = normalized;
    } catch {
      // 旧文件里的坏地址丢掉，走默认地址，不让启动失败。
    }
  }
  if (typeof legacy.apiKey === 'string' && legacy.apiKey.trim()) magpie.apiKey = legacy.apiKey.trim();
  return { version: 3, providers: {}, customProviders: [magpie], nextCustom: 1 };
}

function maxCustomNumber(customProviders: readonly StoredCustomProvider[]): number {
  let max = 0;
  for (const item of customProviders) {
    const match = CUSTOM_ID_PATTERN.exec(item.id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max;
}

async function writeStored(file: string, data: StoredSettings): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(temporary, file);
}

function providerOfRef(ref: string): string {
  return normalizeProviderId(ref.slice(0, Math.max(0, ref.indexOf('/')))) ?? ref.split('/')[0];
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

function nameValue(value: unknown): string {
  const name = stringValue(value, '自定义来源名称').trim();
  if (!name) throw new Error('自定义来源名称不能为空');
  if (name.length > MAX_NAME_LENGTH) throw new Error(`自定义来源名称最多 ${MAX_NAME_LENGTH} 个字`);
  return name;
}

function providerApiValue(value: unknown, label: string): ProviderApi {
  if (!isProviderApi(value)) throw new Error(`${label}不对，可选：openai-completions、openai-responses、anthropic-messages`);
  return value;
}

function apiKeyValue(value: unknown, label: string): string {
  const key = stringValue(value, label).trim();
  if (!key) return '';
  if (key.length > MAX_KEY_LENGTH || /\s/.test(key)) throw new Error(`${label} 格式不对：不能含空格或换行`);
  return key;
}

/** 空字符串表示恢复默认地址（预设）或清空地址（自定义来源）。 */
function normalizeBaseUrl(input: string, api: ProviderApi, label: string): string {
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
  if (api === 'anthropic-messages') {
    // Anthropic SDK 自己拼 /v1/messages：地址只填域名、不带 /v1；误填了 /v1 结尾时去掉。
    if (url.pathname === '/v1' || url.pathname === '/v1/') url.pathname = '/';
    return url.toString().replace(/\/+$/, '');
  }
  // OpenAI SDK 的 baseURL（SDK 自己拼 /chat/completions 或 /responses），一般以 /v1 结尾。
  // 只填了域名（path 是 / 或空）就补上 /v1；其他路径（/api/paas/v4、/compatible-mode/v1 这类）原样留着。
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
