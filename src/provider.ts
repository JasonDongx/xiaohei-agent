import { createModels, createProvider, envApiKeyAuth, type Model, type OpenAICompletionsCompat } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { labeledMaxOutput } from './model-catalog.ts';
import {
  DEFAULT_MAX_TOKENS,
  PROVIDER_IDS,
  PROVIDERS,
  contextWindowForId,
  parseModelRef,
  type ProviderId,
} from './model-config.ts';

export type Models = ReturnType<typeof createModels>;

// 地址、key 和 max_tokens 每次取用时从环境变量读，不在模块加载时固定：
// 桌面端在「设置」里改完，Agent Host 更新 process.env，下一次请求就生效，不用重启。
// API key 由 envApiKeyAuth 在每次请求时读对应来源的环境变量。

export function maxTokensFromEnv(): number {
  const raw = process.env.XIAOHEI_MAX_TOKENS?.trim();
  if (!raw) return DEFAULT_MAX_TOKENS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`XIAOHEI_MAX_TOKENS=${raw} 不是正整数`);
  return value;
}

/** OpenAI SDK 的 baseURL（带 /v1，SDK 自己拼 /chat/completions）。没填返回空字符串。 */
export function providerBaseUrl(provider: ProviderId): string {
  return process.env[PROVIDERS[provider].baseUrlEnv]?.trim() ?? '';
}

export function providerApiKey(provider: ProviderId): string {
  return process.env[PROVIDERS[provider].apiKeyEnv]?.trim() ?? '';
}

/**
 * OpenAI 兼容接口的兼容项。默认按最通用的来：
 * - 不用 store（非 OpenAI 官方基本没有）和 developer 角色（很多兼容服务只认 system）；
 * - max_tokens 字段（max_completion_tokens 很多兼容服务不认）。
 * 地址或模型 id 带 deepseek 的按 DeepSeek 的格式发思考参数（thinking + reasoning_effort）。
 */
export function apiCompat(baseUrl: string, id: string): OpenAICompletionsCompat {
  const deepseek = /deepseek/i.test(baseUrl) || /deepseek/i.test(id);
  return {
    supportsStore: false,
    supportsDeveloperRole: false,
    maxTokensField: 'max_tokens',
    ...(deepseek ? { thinkingFormat: 'deepseek' as const, requiresReasoningContentOnAssistantMessages: true } : {}),
  };
}

export function apiModel(
  provider: ProviderId,
  id: string,
  baseUrl: string,
  maxTokens: number,
): Model<'openai-completions'> {
  // 单次输出上限：来源硬顶、接口在 /v1/models 里标的 max_output_tokens（如 minimax-m4 只有 16000）、设置的 max_tokens，
  // 三者取最小。列表还没拉到时按来源硬顶，不会卡住请求。
  const modelMaxTokens = labeledMaxOutput(provider, id) ?? PROVIDERS[provider].maxOutputTokens;
  return {
    id,
    name: id,
    api: 'openai-completions',
    provider,
    baseUrl,
    reasoning: true,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: contextWindowForId(id),
    // 请求里的 max_tokens 取 options.maxTokens ?? model.maxTokens
    maxTokens: Math.min(maxTokens, PROVIDERS[provider].maxOutputTokens, modelMaxTokens),
    compat: apiCompat(baseUrl, id),
  };
}

let cache: { key: string; models: Models } | undefined;

/**
 * 按当前环境变量注册填了地址的模型来源。地址没变时复用同一个实例。
 * 模型列表不预先注册：可选的模型由设置决定，pi-ai 发请求时只按 model.provider 找来源。
 */
export function apiModels(): Models {
  const baseUrls = PROVIDER_IDS.map((provider) => [provider, providerBaseUrl(provider)] as const);
  const key = baseUrls.map(([provider, baseUrl]) => `${provider}=${baseUrl}`).join('\n');
  if (cache?.key === key) return cache.models;

  const models = createModels();
  for (const [provider, baseUrl] of baseUrls) {
    if (!baseUrl) continue;
    const { name, apiKeyEnv } = PROVIDERS[provider];
    models.setProvider(
      createProvider({
        id: provider,
        name,
        baseUrl,
        auth: { apiKey: envApiKeyAuth(`${name} API key`, [apiKeyEnv]) },
        models: [],
        api: openAICompletionsApi(),
      }),
    );
  }
  cache = { key, models };
  return models;
}

/**
 * 按「来源/模型 id」取模型。来源没配好时直接报错，告诉用户去哪里填；
 * envName 只用于报错时说明是哪个配置项。
 */
export function requireModel(ref: string, envName: string): Model<'openai-completions'> {
  const parsed = parseModelRef(ref);
  if (!parsed) throw new Error(`${envName}=${ref} 格式不对，要写成「来源/模型 id」，来源可选：${PROVIDER_IDS.join('、')}`);
  const { provider, id } = parsed;
  const { name, baseUrlEnv, apiKeyEnv } = PROVIDERS[provider];
  const baseUrl = providerBaseUrl(provider);
  if (!baseUrl) throw new Error(`缺少 ${baseUrlEnv}：在小黑的「设置 → 模型」里填 ${name} 的地址（命令行入口读同一份设置）`);
  if (!providerApiKey(provider)) {
    throw new Error(`缺少 ${apiKeyEnv}：在小黑的「设置 → 模型」里填 ${name} 的 API Key（命令行入口读同一份设置）`);
  }
  return apiModel(provider, id, baseUrl, maxTokensFromEnv());
}
