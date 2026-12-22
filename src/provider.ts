import {
  createModels,
  createProvider,
  type Api,
  type ApiKeyAuth,
  type Model,
  type OpenAICompletionsCompat,
} from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { labeledMaxOutput } from './model-catalog.ts';
import {
  DEFAULT_MAX_TOKENS,
  contextWindowForId,
  parseModelRef,
  type ProviderId,
} from './model-config.ts';
import {
  MAGPIE_NAME,
  PRESET_IDS,
  PRESET_BY_ID,
  PROVIDER_MAX_OUTPUT_TOKENS,
  isConnectionUsable,
  providersFromEnv,
  type ProviderApi,
  type ProviderConnection,
} from './model-providers.ts';

export type Models = ReturnType<typeof createModels>;

// 地址和 key 每次取用时从 XIAOHEI_PROVIDERS 环境变量读，不在模块加载时固定：
// 桌面端在「设置」里改完，Agent Host 更新 process.env，下一次请求就生效，不用重启。
// API key 由自定义的 ApiKeyAuth 在每次请求时现读来源表。

export function maxTokensFromEnv(): number {
  const raw = process.env.XIAOHEI_MAX_TOKENS?.trim();
  if (!raw) return DEFAULT_MAX_TOKENS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`XIAOHEI_MAX_TOKENS=${raw} 不是正整数`);
  return value;
}

/** 当前环境变量里的全部来源（含未配置的，apiKey 可能是空字符串）。 */
export function runtimeProviders(): Record<string, ProviderConnection> {
  return providersFromEnv(process.env);
}

export function providerConnection(provider: ProviderId): ProviderConnection | undefined {
  return runtimeProviders()[provider];
}

export function providerBaseUrl(provider: ProviderId): string {
  return providerConnection(provider)?.baseUrl ?? '';
}

export function providerApiKey(provider: ProviderId): string {
  return providerConnection(provider)?.apiKey ?? '';
}

/**
 * OpenAI 兼容接口的兼容项。默认按最通用的来：
 * - 不用 store（非 OpenAI 官方基本没有）和 developer 角色（很多兼容服务只认 system）；
 * - max_tokens 字段（max_completion_tokens 很多兼容服务不认）。
 * 地址、模型 id 带 deepseek 或来源是 DeepSeek 预设时按 DeepSeek 的格式发思考参数（thinking + reasoning_effort）。
 */
export function apiCompat(provider: ProviderId, baseUrl: string, id: string): OpenAICompletionsCompat {
  const deepseek = Boolean(PRESET_BY_ID[provider]?.deepseekCompat) || /deepseek/i.test(baseUrl) || /deepseek/i.test(id);
  return {
    supportsStore: false,
    supportsDeveloperRole: false,
    maxTokensField: 'max_tokens',
    ...(deepseek ? { thinkingFormat: 'deepseek' as const, requiresReasoningContentOnAssistantMessages: true } : {}),
  };
}

export type ModelDefinitionOptions = {
  /** 会话里用带截图的输入；划词 / 起标题这些辅助调用只发文本。 */
  input?: ('text' | 'image')[];
  /** 会话模型的窗口还要叠加用户设的上下文上限，调用方自己算好传进来。 */
  contextWindow?: number;
};

/** 按来源协议生成一个 pi-ai 模型定义。 */
export function modelDefinition(
  connection: ProviderConnection & { id: string },
  id: string,
  maxTokens: number,
  options: ModelDefinitionOptions = {},
): Model<Api> {
  // 单次输出上限：来源硬顶、接口在 /models 里标的 max_output_tokens（如 minimax-m4 只有 16000）、设置的 max_tokens，
  // 三者取最小。列表还没拉到时按硬顶，不会卡住请求。
  const modelMaxTokens = labeledMaxOutput(connection.id, id) ?? PROVIDER_MAX_OUTPUT_TOKENS;
  const common = {
    id,
    name: id,
    provider: connection.id,
    baseUrl: connection.baseUrl,
    reasoning: true,
    input: options.input ?? ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: options.contextWindow ?? contextWindowForId(id),
    maxTokens: Math.min(maxTokens, PROVIDER_MAX_OUTPUT_TOKENS, modelMaxTokens),
  };
  if (connection.api === 'anthropic-messages') {
    return { ...common, api: 'anthropic-messages' } as Model<'anthropic-messages'>;
  }
  if (connection.api === 'openai-responses') {
    return { ...common, api: 'openai-responses' } as Model<'openai-responses'>;
  }
  return {
    ...common,
    api: 'openai-completions',
    compat: apiCompat(connection.id, connection.baseUrl, id),
  } as Model<'openai-completions'>;
}

function apiStreamsFor(api: ProviderApi) {
  if (api === 'anthropic-messages') return anthropicMessagesApi();
  if (api === 'openai-responses') return openAIResponsesApi();
  return openAICompletionsApi();
}

/**
 * 每次请求现读来源表。设置里改了 key，下一次请求就用新的，不用重启 Host；
 * 也不依赖每个来源固定名字的环境变量（自定义来源的 id 事先不知道）。
 */
function providerApiKeyAuth(providerId: string, name: string): ApiKeyAuth {
  return {
    name: `${name} API key`,
    resolve: async ({ signal }) => {
      signal.throwIfAborted();
      const key = providersFromEnv(process.env)[providerId]?.apiKey.trim();
      return key ? { auth: { apiKey: key }, source: 'settings' } : undefined;
    },
  };
}

let cache: { key: string; models: Models } | undefined;

/**
 * 按当前来源表注册填了地址的模型来源。地址或协议没变时复用同一个实例。
 * 模型列表不预先注册：可选的模型由设置决定，pi-ai 发请求时只按 model.provider 找来源。
 */
export function apiModels(): Models {
  const providers = runtimeProviders();
  const entries = Object.entries(providers).filter(([, connection]) => connection.baseUrl.trim() !== '');
  const key = entries.map(([id, connection]) => `${id}|${connection.api}|${connection.baseUrl}`).join('\n');
  if (cache?.key === key) return cache.models;

  const models = createModels();
  for (const [id, connection] of entries) {
    models.setProvider(
      createProvider({
        id,
        name: connection.name,
        baseUrl: connection.baseUrl,
        auth: { apiKey: providerApiKeyAuth(id, connection.name) },
        models: [],
        api: apiStreamsFor(connection.api),
      }),
    );
  }
  cache = { key, models };
  return models;
}

function providerLabel(provider: ProviderId): string {
  const connection = runtimeProviders()[provider];
  if (connection?.name) return connection.name;
  if (PRESET_BY_ID[provider]) return PRESET_BY_ID[provider].name;
  if (provider === 'magpie') return MAGPIE_NAME;
  return provider;
}

/**
 * 按「来源/模型 id」取模型。来源没配好时直接报错，告诉用户去哪里填；
 * envName 只用于报错时说明是哪个配置项。
 */
export function requireModel(ref: string, envName: string): Model<Api> {
  const parsed = parseModelRef(ref);
  if (!parsed) {
    throw new Error(`${envName}=${ref} 格式不对，要写成「来源/模型 id」，来源可选：${PRESET_IDS.join('、')}、magpie、custom-数字`);
  }
  const { provider, id } = parsed;
  const connection = runtimeProviders()[provider];
  const name = providerLabel(provider);
  if (!connection) {
    throw new Error(`缺少模型来源 ${name}：在小黑的「设置 → 模型 → 模型来源」里配置它（命令行入口读同一份设置）`);
  }
  if (!connection.baseUrl.trim()) {
    throw new Error(`缺少 ${name} 的地址：在小黑的「设置 → 模型 → 模型来源」里填好地址（命令行入口读同一份设置）`);
  }
  if (!connection.apiKey.trim()) {
    throw new Error(`缺少 ${name} 的 API Key：在小黑的「设置 → 模型 → 模型来源」里填好 Key（命令行入口读同一份设置）`);
  }
  if (!isConnectionUsable(connection)) {
    throw new Error(`模型来源 ${name} 还没有配置完整：在小黑的「设置 → 模型 → 模型来源」里检查地址和 API Key`);
  }
  return modelDefinition({ ...connection, id: provider }, id, maxTokensFromEnv());
}
