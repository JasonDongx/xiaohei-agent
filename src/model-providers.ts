// 模型供应商：内置 9 个厂商预设、自定义来源（含预置的 Magpie）和协议标签。
// 不依赖 node: / process，主进程、渲染进程和 Host 都能直接引用。

/** 供应商接口协议，对应 pi-ai 的三个 API 实现。 */
export type ProviderApi = 'openai-completions' | 'openai-responses' | 'anthropic-messages';

export const PROVIDER_APIS: readonly ProviderApi[] = ['openai-completions', 'openai-responses', 'anthropic-messages'];

export function isProviderApi(value: unknown): value is ProviderApi {
  return typeof value === 'string' && (PROVIDER_APIS as readonly string[]).includes(value);
}

export function apiLabel(api: ProviderApi): string {
  if (api === 'anthropic-messages') return 'Anthropic Messages';
  if (api === 'openai-responses') return 'OpenAI Responses';
  return 'OpenAI 兼容';
}

/** 模型列表接口的格式：OpenAI 系 / Anthropic / Google 原生（Gemini 的 OpenAI 兼容端点没有 /models）。 */
export type CatalogFormat = 'openai' | 'anthropic' | 'google';

export type ProviderPreset = {
  id: string;
  name: string;
  api: ProviderApi;
  defaultBaseUrl: string;
  keyPlaceholder: string;
  consoleUrl?: string;
  note: string;
  /** 模型列表的接口格式，不写时按协议推断（Anthropic 协议走 anthropic，其余走 openai）。 */
  catalog?: CatalogFormat;
  /** 固定按 DeepSeek 的思考格式发（地址或模型名里不带 deepseek 时也认）。 */
  deepseekCompat?: boolean;
};

/** 内置厂商预设（按界面上的默认顺序）。本机 Magpie 不在这里，它是一条预置的自定义来源。 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'anthropic',
    name: 'Claude',
    api: 'anthropic-messages',
    defaultBaseUrl: 'https://api.anthropic.com',
    keyPlaceholder: 'sk-ant-…',
    consoleUrl: 'https://console.anthropic.com/settings/keys',
    note: 'Anthropic 官方 Messages 接口；系统提示、工具调用和思考档位都按原生协议发。',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    api: 'openai-responses',
    defaultBaseUrl: 'https://api.openai.com/v1',
    keyPlaceholder: 'sk-…',
    consoleUrl: 'https://platform.openai.com/api-keys',
    note: 'OpenAI 官方 Responses 接口；新模型的推理和工具调用按官方推荐格式发。',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    api: 'openai-completions',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    keyPlaceholder: 'sk-…',
    consoleUrl: 'https://platform.deepseek.com/api_keys',
    note: 'DeepSeek 官方 OpenAI 兼容接口；思考参数按 DeepSeek 的格式发（thinking + reasoning_effort）。',
    deepseekCompat: true,
  },
  {
    id: 'glm',
    name: '智谱 GLM',
    api: 'openai-completions',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    keyPlaceholder: 'id.secret',
    consoleUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    note: '智谱开放平台 OpenAI 兼容接口；GLM 系列始终思考，档位只有 low / high / max。',
  },
  {
    id: 'kimi',
    name: 'Kimi',
    api: 'openai-completions',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    keyPlaceholder: 'sk-…',
    consoleUrl: 'https://platform.moonshot.cn/console/api-keys',
    note: '月之暗面 OpenAI 兼容接口；Kimi K3 / K3.1 Pro 始终思考，档位只有 low / high / max。',
  },
  {
    id: 'qwen',
    name: '通义千问',
    api: 'openai-completions',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    keyPlaceholder: 'sk-…',
    consoleUrl: 'https://bailian.console.aliyun.com/',
    note: '阿里云百炼 OpenAI 兼容接口；Qwen3.7 / 3.8 / Qwen4 的思考档位按官方规则列。',
  },
  {
    id: 'gemini',
    name: 'Gemini',
    api: 'openai-completions',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyPlaceholder: 'AIza…',
    consoleUrl: 'https://aistudio.google.com/apikey',
    note: 'Google 的 OpenAI 兼容端点；模型列表走 Google 原生接口，能看到窗口和最大输出。',
    catalog: 'google',
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    api: 'openai-completions',
    defaultBaseUrl: 'https://api.minimaxi.com/v1',
    keyPlaceholder: 'eyJ…',
    consoleUrl: 'https://platform.minimaxi.com/',
    note: 'MiniMax 开放平台 OpenAI 兼容接口；M3.1 Flash / M4 自适应思考强制开，档位 low～max，不能关。',
  },
  {
    id: 'hunyuan',
    name: '腾讯混元',
    api: 'openai-completions',
    defaultBaseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    keyPlaceholder: 'sk-…',
    consoleUrl: 'https://console.cloud.tencent.com/hunyuan',
    note: '腾讯混元 OpenAI 兼容接口；Hy4 / Hy4-Flash 只有 high 和「不思考」两档。',
  },
];

export const PRESET_IDS: readonly string[] = PROVIDER_PRESETS.map((preset) => preset.id);
export const PRESET_BY_ID: Readonly<Record<string, ProviderPreset>> = Object.fromEntries(
  PROVIDER_PRESETS.map((preset) => [preset.id, preset]),
);

export const MAGPIE_PROVIDER_ID = 'magpie';
export const LEGACY_PROVIDER_ID = 'api';
export const MAGPIE_NAME = '本机 Magpie 网关';
export const MAGPIE_DEFAULT_BASE_URL = 'http://127.0.0.1:3425/v1';
export const MAGPIE_NOTE = '本机的 Magpie 网关，OpenAI 兼容；任意 Key 都收，地址默认是本机端口。';
export const MAX_CUSTOM_PROVIDERS = 8;
export const PROVIDER_MAX_OUTPUT_TOKENS = 128_000;

const CUSTOM_ID_PATTERN = /^custom-[1-9][0-9]{0,2}$/;

export function isPresetId(id: string): boolean {
  return Object.hasOwn(PRESET_BY_ID, id);
}

/** 自定义来源的 id：预置的 magpie（保留 id）或 custom-数字。 */
export function isCustomProviderId(id: string): boolean {
  return id === MAGPIE_PROVIDER_ID || CUSTOM_ID_PATTERN.test(id);
}

/** 模型引用里能当来源 id 的写法：内置预设、自定义、保留的 magpie，以及旧别名 api。 */
export function normalizeProviderId(id: string): string | undefined {
  if (id === LEGACY_PROVIDER_ID) return MAGPIE_PROVIDER_ID;
  if (isPresetId(id) || isCustomProviderId(id)) return id;
  return undefined;
}

export function isKnownProviderId(id: string): boolean {
  return normalizeProviderId(id) !== undefined;
}

export function catalogFormatFor(api: ProviderApi, preset?: Pick<ProviderPreset, 'catalog'>): CatalogFormat {
  if (preset?.catalog) return preset.catalog;
  return api === 'anthropic-messages' ? 'anthropic' : 'openai';
}

/** 主进程注入 Agent Host 的一个来源连接。未配置的来源 apiKey 是空字符串。 */
export type ProviderConnection = {
  api: ProviderApi;
  name: string;
  baseUrl: string;
  apiKey: string;
};

type Env = Record<string, string | undefined>;

/**
 * 从环境变量读来源表（XIAOHEI_PROVIDERS JSON）。没有这张表（命令行临时配 / 旧桌面端）时用旧的
 * XIAOHEI_BASE_URL + XIAOHEI_API_KEY 拼出保留来源 magpie；都没有返回空表。
 */
export function providersFromEnv(env: Env): Record<string, ProviderConnection> {
  const raw = env.XIAOHEI_PROVIDERS?.trim();
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const result: Record<string, ProviderConnection> = {};
        for (const [id, value] of Object.entries(parsed)) {
          if (!normalizeProviderId(id) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
          const item = value as Record<string, unknown>;
          if (!isProviderApi(item.api)) continue;
          result[normalizeProviderId(id)!] = {
            api: item.api,
            name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id,
            baseUrl: typeof item.baseUrl === 'string' ? item.baseUrl.trim() : '',
            apiKey: typeof item.apiKey === 'string' ? item.apiKey.trim() : '',
          };
        }
        if (Object.keys(result).length > 0) return result;
      }
    } catch {
      // 坏 JSON 当作没给，继续试旧环境变量。
    }
  }
  const baseUrl = env.XIAOHEI_BASE_URL?.trim() ?? '';
  const apiKey = env.XIAOHEI_API_KEY?.trim() ?? '';
  if (!baseUrl && !apiKey) return {};
  return {
    [MAGPIE_PROVIDER_ID]: { api: 'openai-completions', name: MAGPIE_NAME, baseUrl, apiKey },
  };
}

export function isConnectionUsable(connection: Pick<ProviderConnection, 'baseUrl' | 'apiKey'>): boolean {
  return Boolean(connection.baseUrl.trim() && connection.apiKey.trim());
}
