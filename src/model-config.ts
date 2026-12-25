// 模型配置的取值范围和默认值。不依赖 pi-ai，也不读 process：桌面主进程和渲染进程都能直接引用。
// 命令行入口读环境变量或应用里的设置；桌面端由主进程按「设置」里的值注入 Agent Host。
import { STYLE_ENV_KEY } from './style-config.ts';

// 模型来源的 id 规则由 model-providers.ts 管：内置 9 个预设、custom-数字、保留的 magpie，
// 旧别名 api 一律归一到 magpie。模型都写成「来源/模型 id」。
import {
  MAGPIE_PROVIDER_ID,
  isConnectionUsable,
  normalizeProviderId,
  providersFromEnv,
} from './model-providers.ts';

export type ProviderId = string;

type Env = Record<string, string | undefined>;

// ---- 模型引用 ----
// 模型都写成「来源/模型 id」，如 magpie/auto/deepseek-v4.1-flash、anthropic/claude-opus-5-5、custom-1/gpt-6.2-sol。
// 不带来源的写法（XIAOHEI_MODEL=deepseek-flash）当作默认来源 magpie；
// 旧别名 api/... 也归一成 magpie/...（设置文件 v2 迁移和旧会话都靠它）。
// id 本身可以带 /（Magpie 这类网关的 id 是 provider/model），按第一个 / 切出来源，剩下的整段当 id。

// 每段只认字母数字和 . _ : -，最多三段（如 auto/deepseek-v4.1-flash、trae-cn/minimax-m4）；
// 不能以 / 开头或结尾、不能有空段。
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}(?:\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}){0,2}$/;

export type ParsedModelRef = { provider: ProviderId; id: string };

export function parseModelRef(value: string): ParsedModelRef | null {
  const raw = value.trim();
  const slash = raw.indexOf('/');
  let provider: string;
  let id: string;
  if (slash === -1) {
    provider = MAGPIE_PROVIDER_ID;
    id = raw;
  } else {
    const normalized = normalizeProviderId(raw.slice(0, slash));
    if (!normalized) return null;
    provider = normalized;
    id = raw.slice(slash + 1);
  }
  if (!MODEL_ID_PATTERN.test(id)) return null;
  return { provider, id };
}

export function modelRef(provider: ProviderId, id: string): string {
  return `${provider}/${id}`;
}

/** 补上来源前缀；格式不对返回空字符串。旧 api/... 归一成 magpie/...。 */
export function normalizeModelRef(value: string): string {
  const parsed = parseModelRef(value);
  return parsed ? modelRef(parsed.provider, parsed.id) : '';
}

/**
 * 模型菜单按来源归组：勾选列表可能把同一来源的模型隔开，不能只合并相邻的同名标题。
 * 来源按第一次出现的顺序排，来源内保持勾选顺序；按 id 分组，同名自定义来源也不会混在一起。
 */
export function groupModelRefsByProvider(refs: readonly string[]): { provider: ProviderId; refs: string[] }[] {
  const groups = new Map<ProviderId, string[]>();
  for (const ref of refs) {
    const provider = parseModelRef(ref)?.provider ?? 'magpie';
    const group = groups.get(provider);
    if (group) group.push(ref);
    else groups.set(provider, [ref]);
  }
  return [...groups].map(([provider, groupedRefs]) => ({ provider, refs: groupedRefs }));
}

/** 输入框旁显示的短名：去掉来源和 claude- / claude-kr-claude- 前缀。 */
export function shortModelName(ref: string): string {
  const parsed = parseModelRef(ref);
  const id = parsed?.id ?? ref;
  return id.replace(/^claude-(kr-claude-)?/, '') || id;
}

/**
 * 下拉选项里的名字：短名后面跟模型倍率（如 deepseek-v4.1-flash · 0.08X）。
 * 不带来源名；两个来源的同名模型靠选项的悬停提示（完整 ref）区分。
 * 倍率从各来源的 /v1/models 来，还没拉到或来源没给时只有短名。
 */
export function modelOptionLabel(ref: string, ratio?: string): string {
  const name = parseModelRef(ref) ? shortModelName(ref) : ref;
  const value = ratio?.trim();
  return value ? `${name} · ${value}` : name;
}

// ---- 默认值 ----

/** 默认模型：本机 Magpie 网关（预置自定义来源 magpie）的 DeepSeek V4.1 Flash 路由组，会话、划词、起标题、审命令、抽记忆都用它。 */
export const DEFAULT_MODEL_ID = 'magpie/auto/deepseek-v4.1-flash';
export const DEFAULT_QUICK_MODEL_ID = 'magpie/auto/deepseek-v4.1-flash';
export const DEFAULT_TITLE_MODEL_ID = 'magpie/auto/deepseek-v4.1-flash';
export const DEFAULT_REVIEW_MODEL_ID = 'magpie/auto/deepseek-v4.1-flash';
export const DEFAULT_MEMORY_MODEL_ID = 'magpie/auto/deepseek-v4.1-flash';
/** 设置里还没勾选过模型时，输入框里能选的模型：Magpie 的 DeepSeek V4.1 Flash 和 MiniMax M4，其他等用户自己在设置里勾。 */
export const DEFAULT_ENABLED_MODELS = ['magpie/auto/deepseek-v4.1-flash', 'magpie/trae-cn/minimax-m4'] as const;
/** 勾选数量上限，防止设置文件被写坏后无限增长。 */
export const MAX_ENABLED_MODELS = 100;

/**
 * 设置里勾选的、输入框和手机上能选的模型。主进程把整张表以 JSON 数组推给 Host（XIAOHEI_ENABLED_MODELS）。
 * Host 自己不存这份设置：没推过（浏览器预览、终端入口）、内容不是字符串数组时，退回默认勾选加上当前会话模型，
 * 当前模型总在列表里，选择器才能显示选中项。
 */
export function parseEnabledModels(raw: string | undefined, current: string): string[] {
  let listed: unknown;
  try {
    listed = raw?.trim() ? JSON.parse(raw) : undefined;
  } catch {
    listed = undefined;
  }
  const refs = Array.isArray(listed)
    ? listed.flatMap((item) => (typeof item === 'string' && normalizeModelRef(item) ? [normalizeModelRef(item)] : []))
    : [...DEFAULT_ENABLED_MODELS];
  return [...new Set([...refs, current])].slice(0, MAX_ENABLED_MODELS + 1);
}
export const DEFAULT_MAX_TOKENS = 32000;
/** thinking 也计入 max_tokens，下限别给太小。超过来源上限时按来源上限发。 */
export const MAX_TOKENS_RANGE = { min: 1024, max: 128000 } as const;

// ---- 上下文窗口 ----
// 窗口是模型的参数，不让用户填：/v1/models 里 id 带 `[1M]` 后缀或给了 `context_window` / `context_length` 字段的按它算；
// 都没给就 DeepSeek 系列按 100 万，其他按 20 万。它只影响两件事：pi 什么时候压缩（窗口 - reserveTokens）、右栏进度条的分母。
// 猜大了吃不下时，pi 会先吃一次上游的超窗口报错，再压缩重试一次。

/** 不知道窗口的模型按 20 万算。 */
export const DEFAULT_CONTEXT_WINDOW = 200_000;

/** 按模型 id 猜上下文窗口：DeepSeek 官方系列是 100 万，其他按 20 万。 */
export function contextWindowForId(id: string): number {
  return /(^|[-_/])deepseek/i.test(id) ? 1_000_000 : DEFAULT_CONTEXT_WINDOW;
}

/**
 * 「上下文上限」：实际窗口取模型窗口和它里小的那个。0 表示不设上限，跟随模型自己的窗口。
 * 实际窗口决定 pi 什么时候自动压缩（窗口 - reserveTokens）、右栏进度条的分母，
 * 所以压低上限 = 自动压缩跟着提前触发，长上下文模型也不会一路跑到贵价档。
 * 每个模型各自记住自己的上限（XIAOHEI_CONTEXT_LIMITS，和思考强度一个路数）：
 * 阶梯线本来就是模型自己的事（GPT-6.2 Sol 是 272k 输入整笔跳档，Gemini 是 128k）。
 */
export const DEFAULT_CONTEXT_LIMIT = 0;
export const CONTEXT_LIMIT_RANGE = { min: 50_000, max: 2_000_000 } as const;

/** 输入框旁可选的几档。value 是 token 数，0 = 不限。 */
export const CONTEXT_LIMIT_OPTIONS = [
  { value: 0, label: '不限', hint: '跟随模型自己的窗口' },
  { value: 200_000, label: '200K', hint: '日常推荐，标准价档' },
  { value: 270_000, label: '270K', hint: '贴着 GPT 272k 阶梯线，仍在标准价' },
  { value: 500_000, label: '500K', hint: '读大仓库、长文档时临时用' },
  { value: 1_000_000, label: '1M', hint: '基本等于不压' },
] as const;

/** 0（不设上限）也算合法。 */
export function isContextLimit(value: number): boolean {
  return value === 0 || (Number.isInteger(value) && value >= CONTEXT_LIMIT_RANGE.min && value <= CONTEXT_LIMIT_RANGE.max);
}

/** 输入框旁显示的名字：选项里有就用选项的，没有（比如以后改了选项表）就按 K 写。 */
export function contextLimitLabel(limit: number): string {
  const option = CONTEXT_LIMIT_OPTIONS.find((item) => item.value === limit);
  if (option) return option.label;
  return limit > 0 ? `${Math.round(limit / 1000)}K` : '不限';
}

/** 环境变量里的全局上限（兜底，命令行入口用）：没填、0、不是合法整数都当不设上限，不因为一个坏值让会话起不来。 */
export function contextLimitFromEnv(env: Env): number {
  const raw = env.XIAOHEI_CONTEXT_LIMIT?.trim();
  if (!raw) return DEFAULT_CONTEXT_LIMIT;
  const value = Number(raw);
  return isContextLimit(value) ? value : DEFAULT_CONTEXT_LIMIT;
}

/** 「来源/模型 id」→ 上限 的整表（XIAOHEI_CONTEXT_LIMITS）。表里没这个模型、JSON 坏了、值不合法都返回 undefined。 */
export function contextLimitFromTable(raw: string | undefined, ref: string): number | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const table: unknown = JSON.parse(raw);
    if (!table || typeof table !== 'object' || Array.isArray(table)) return undefined;
    const value = (table as Record<string, unknown>)[ref];
    return typeof value === 'number' && isContextLimit(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** 这个模型实际生效的上限：表里记了就用表的，没记过用全局兜底，都没有就是 0（不限）。 */
export function contextLimitForRef(env: Env, ref: string): number {
  return contextLimitFromTable(env.XIAOHEI_CONTEXT_LIMITS, ref) ?? contextLimitFromEnv(env);
}

/** 实际窗口：模型窗口和上限里小的那个；上限为 0 表示不压。 */
export function capContextWindow(window: number, limit: number): number {
  return limit > 0 ? Math.min(window, limit) : window;
}

/** 只认 `[1M]`、`[200K]` 这种结尾；1M 按 100 万算（Anthropic 的口径），不按 1048576。 */
export function contextWindowFromLabel(rawId: string): number | undefined {
  const match = /\[(\d+(?:\.\d+)?)([KM])\]$/i.exec(rawId.trim());
  if (!match) return undefined;
  const value = Math.round(Number(match[1]) * (match[2].toUpperCase() === 'M' ? 1_000_000 : 1_000));
  return value > 0 ? value : undefined;
}

// ---- 思考强度（effort） ----
// off 发 thinking: disabled；其余发 adaptive thinking + output_config.effort。只管会话模型，划词和联网搜索不思考。
// 每个模型能选的档位按它自己的规则来，每个模型分别记住自己的档位。按各家模型文档分成这些族：
// - DeepSeek：官方只有 low / high / max，medium、xhigh 会被折成 high（api-docs.deepseek.com 思考模式，2026-12-01）。
//   默认 high，和官方不传时一样。thinking: disabled 可以关掉思考。
// - Opus：Anthropic 的 low / medium / high / xhigh / max。Opus 5.5 直连时不允许关思考，所以没有 off。
//   默认 high：Anthropic 建议写代码、多步工具调用至少用 high。
// - Sonnet 5 起：Anthropic 的 low / medium / high / xhigh / max，另加 off。
//   默认 high（API 不传 effort 时就是 high）；纯聊天想省 token 用 low 或 off。
// - MiniMax M3.1 Flash / M4：官方 low / medium / high / xhigh / max 五档，自适应思考强制开，没有 off
//   （2026-12-14 官方文档：发 thinking: disabled 或 reasoning_effort: none 会 400）。默认 high，和 Opus 一样。
// - GLM 5.3 / 5.3-Flash / 5.4：官方 low / high / max 三档，始终思考，不能关。默认 high。
// - Kimi K3 / K3.1 Pro：官方 low / high / max，始终思考，不能关。默认 high。
// - Qwen3.7 / 3.8：官方 off / low / medium / xhigh（没有 high、max）。默认 xhigh，和官方不传时一样。
// - Qwen4：官方 off / low / high / xhigh（没有 medium、max）。默认 high，和官方不传时一样。
// - GPT-6.1 / 6.2 Sol：官方 low / medium / high / xhigh / max，不能关思考（发 none 会 400）。默认 high。
// - GPT-5.6 luna / sol / terra：官方 none + low / medium / high / xhigh / max，能关思考 → 六档。默认 high。
// - 混元 Hy4 / Hy4-Flash：官方只有 high 和 no_think 两档 → off / high。默认 high。
// - Claude Haiku 5.5：Anthropic 五档，能关思考 → 六档。默认 high。
// - Haiku 4.5 是预算式思考的老模型，没有 effort → 走通用四档。
// - Amazon Ergo：官方 low / medium / high / xhigh / max，不能关思考。默认 high。
// - 其他模型：通用的 off / low / medium / high，默认 off（和以前一样不思考）。
// - 老的 Sonnet（5 以前）还是通用四档：那时候的 xhigh 不认，关思考也还合法。

export const EFFORT_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

const GENERIC_EFFORTS: readonly EffortLevel[] = ['off', 'low', 'medium', 'high'];

type ModelFamily =
  | 'deepseek'
  | 'opus'
  | 'sonnet'
  | 'minimax'
  | 'glm'
  | 'kimi'
  | 'qwen3'
  | 'qwen4'
  | 'gpt56'
  | 'gpt6'
  | 'hy'
  | 'haiku5'
  | 'ergo'
  | 'other';

/** 一个模型族能选的档位（从低到高）和没记过 / 记的档位不支持时用的默认档。 */
type EffortRule = { levels: readonly EffortLevel[]; fallback: EffortLevel };

/** 每个族自己能用的档位。xhigh / max 要在这里写了才会在 thinkingLevelMap 里放行。 */
const EFFORT_RULES: Record<ModelFamily, EffortRule> = {
  // 官方只有 low / high / max，medium、xhigh 折成 high；thinking: disabled 能关。
  deepseek: { levels: ['off', 'low', 'high', 'max'], fallback: 'high' },
  // 不能关思考，xhigh / max 要 thinkingLevelMap 写明才放行。
  opus: { levels: ['low', 'medium', 'high', 'xhigh', 'max'], fallback: 'high' },
  // 五档 + off（网关实测能关）。
  sonnet: { levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], fallback: 'high' },
  // 官方五档，自适应思考强制开，发 disabled 会 400。
  minimax: { levels: ['low', 'medium', 'high', 'xhigh', 'max'], fallback: 'high' },
  // 官方三档，始终思考，不能关。
  glm: { levels: ['low', 'high', 'max'], fallback: 'high' },
  kimi: { levels: ['low', 'high', 'max'], fallback: 'high' },
  // Qwen3.7 / 3.8 没有 high、max；默认用官方默认的 xhigh。
  qwen3: { levels: ['off', 'low', 'medium', 'xhigh'], fallback: 'xhigh' },
  // Qwen4 没有 medium、max。
  qwen4: { levels: ['off', 'low', 'high', 'xhigh'], fallback: 'high' },
  // GPT-5.6 能关（none），GPT-6 不能关。
  gpt56: { levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], fallback: 'high' },
  gpt6: { levels: ['low', 'medium', 'high', 'xhigh', 'max'], fallback: 'high' },
  // 混元只有 high 和 no_think 两档。
  hy: { levels: ['off', 'high'], fallback: 'high' },
  haiku5: { levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], fallback: 'high' },
  ergo: { levels: ['low', 'medium', 'high', 'xhigh', 'max'], fallback: 'high' },
  other: { levels: GENERIC_EFFORTS, fallback: 'off' },
};

function modelFamily(ref: string): ModelFamily {
  const id = (parseModelRef(ref)?.id ?? ref).toLowerCase();
  if (id.includes('deepseek')) return 'deepseek';
  if (id.includes('opus')) return 'opus';
  if (id.includes('minimax')) return 'minimax';
  // 只认 Sonnet 5 及以后（`sonnet-5`、`sonnet-5.5`、`sonnet-5-5`，前面可能带 claude- / kr-claude-，后面可能带 [1M]）。
  if (/sonnet-5(?![0-9])/.test(id)) return 'sonnet';
  if (id.includes('glm')) return 'glm';
  if (id.includes('kimi')) return 'kimi';
  if (id.includes('qwen')) return /qwen-?4(?![0-9])/.test(id) ? 'qwen4' : 'qwen3';
  if (id.includes('gpt-5.6')) return 'gpt56';
  if (id.includes('gpt-6')) return 'gpt6';
  if (id.includes('hy4')) return 'hy';
  // Haiku 5.5 有五档；Haiku 4.5 没有 effort，落到 other 走通用四档。
  if (/haiku-5(?![0-9])/.test(id)) return 'haiku5';
  if (id.includes('ergo')) return 'ergo';
  return 'other';
}

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value);
}

/** 这个模型能选的档位，从低到高。 */
export function effortLevelsFor(ref: string): readonly EffortLevel[] {
  return EFFORT_RULES[modelFamily(ref)].levels;
}

export function defaultEffortFor(ref: string): EffortLevel {
  return EFFORT_RULES[modelFamily(ref)].fallback;
}

/** 记住的档位这个模型不支持（或者没记过）时，用这个模型的默认档。 */
export function resolveEffort(ref: string, value: unknown): EffortLevel {
  return isEffortLevel(value) && effortLevelsFor(ref).includes(value) ? value : defaultEffortFor(ref);
}

export function effortLabel(level: EffortLevel): string {
  return level === 'off' ? '不思考' : `思考 ${level}`;
}

export const MODEL_ENV_KEYS = [
  'XIAOHEI_PROVIDERS',
  'XIAOHEI_BASE_URL',
  'XIAOHEI_API_KEY',
  'XIAOHEI_MODEL',
  'XIAOHEI_QUICK_MODEL',
  'XIAOHEI_TITLE_MODEL',
  'XIAOHEI_REVIEW_MODEL',
  'XIAOHEI_MEMORY_MODEL',
  'XIAOHEI_DREAM_MODEL',
  'XIAOHEI_MAX_TOKENS',
  'XIAOHEI_CONTEXT_LIMIT',
  'XIAOHEI_EFFORT',
] as const;
export type ModelEnvKey = (typeof MODEL_ENV_KEYS)[number];

/** 主进程注入 Agent Host 的全部环境变量：模型配置、每个模型记住的思考强度和上下文上限、回答风格。 */
export const HOST_ENV_KEYS = [...MODEL_ENV_KEYS, 'XIAOHEI_EFFORTS', 'XIAOHEI_CONTEXT_LIMITS', 'XIAOHEI_ENABLED_MODELS', STYLE_ENV_KEY] as const;
export type HostEnvKey = (typeof HOST_ENV_KEYS)[number];

/** 这个来源的地址和 key 都有了才能发请求。 */
export function isProviderConfigured(provider: ProviderId, env: Env): boolean {
  const connection = providersFromEnv(env)[provider];
  return Boolean(connection && isConnectionUsable(connection));
}

/** 当前会话模型所属的来源配好了才算可用。 */
export function isModelConfigured(env: Env): boolean {
  const parsed = parseModelRef(env.XIAOHEI_MODEL?.trim() || DEFAULT_MODEL_ID);
  return parsed ? isProviderConfigured(parsed.provider, env) : false;
}
