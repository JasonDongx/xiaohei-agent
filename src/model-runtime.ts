// 会话用的 pi ModelRuntime：按来源协议（OpenAI 兼容 / OpenAI Responses / Anthropic Messages）注册 provider。
// 划词、起标题、审命令、抽记忆仍然直接走 pi-ai（provider.ts），它们不需要会话、工具和压缩。
import path from 'node:path';
import type { Api, Model, ThinkingLevelMap } from '@earendil-works/pi-ai';
import { DEFAULT_COMPACTION_SETTINGS, ModelRuntime } from '@earendil-works/pi-coding-agent';
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MODEL_ID,
  EFFORT_LEVELS,
  capContextWindow,
  contextLimitForRef,
  contextWindowForId,
  effortLevelsFor,
  isEffortLevel,
  modelRef,
  normalizeModelRef,
  parseModelRef,
  resolveEffort,
  type EffortLevel,
  type ProviderId,
} from './model-config.ts';
import { ensureLabeledWindows, labeledContextWindow } from './model-catalog.ts';
import { modelDefinition, providerConnection, requireModel } from './provider.ts';

/**
 * 指挥官会话单独的上下文预算：只压指挥官会话，不影响全局窗口和其他会话。
 * 300K 减去给回复预留的 max_tokens（默认 32K）后，pi 的自动压缩阈值约 27 万。
 */
export const COMMANDER_CONTEXT_WINDOW = 300_000;

/**
 * 会话模型的实际上下文窗口：/v1/models 里给了 window（id 后缀 `[1M]` 或 `context_window` / `context_length` 字段）就用它，
 * 没给就按模型名猜（DeepSeek 100 万，其他 20 万）；这个模型记了「上下文上限」（XIAOHEI_CONTEXT_LIMITS 表里，
 * 没有就用 XIAOHEI_CONTEXT_LIMIT 兜底）就再取两者里小的那个。
 * 自动压缩阈值（窗口 - reserveTokens）和右栏进度条的分母都按这个数算，所以压低上限就是让压缩提前触发。
 * options.commander 为 true（指挥官会话）时再压到 COMMANDER_CONTEXT_WINDOW 以内；模型本身或用户设的上限更小时不放大。
 * 要拿准数先 await windowsReady(ref)。
 */
export function contextWindowFor(ref: string, options: { commander?: boolean } = {}): number {
  const parsed = parseModelRef(ref);
  const labeled = parsed
    ? labeledContextWindow(parsed.provider, parsed.id) || contextWindowForId(parsed.id)
    : DEFAULT_CONTEXT_WINDOW;
  const window = capContextWindow(labeled, contextLimitForRef(process.env, ref));
  return options.commander ? Math.min(window, COMMANDER_CONTEXT_WINDOW) : window;
}

/** 这个模型所在的来源还没拉过列表就拉一次，之后 contextWindowFor 才拿得到标注。拉失败不报错，按默认窗口。 */
export async function windowsReady(ref: string): Promise<void> {
  const parsed = parseModelRef(ref);
  if (parsed) await ensureLabeledWindows(parsed.provider);
}

/**
 * 压缩要预留多少 token（阈值 = 窗口 - 它）。至少要和这次用的 max_tokens 一样大：
 * 否则输入顶到阈值时再要一份完整回复，还是会撞上游上限。pi 默认只留 16384，比默认 max_tokens 32000 还小。
 * 窗口很小时（比如把上限压到 5 万、max_tokens 给到 12.8 万）预留不能吃掉整个窗口，最多占一半。
 */
export function compactionReserve(maxTokens: number | undefined, contextWindow?: number): number {
  const usable = typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 0;
  const reserve = Math.max(DEFAULT_COMPACTION_SETTINGS.reserveTokens, usable);
  return contextWindow && contextWindow > 0 ? Math.min(reserve, Math.floor(contextWindow / 2)) : reserve;
}

/**
 * 会话模型，「来源/模型 id」。每次取用时读环境变量：桌面端在输入框或「设置」里换了之后下一轮就生效。
 * 格式不对时原样返回，由 requireModel 报出具体原因。
 */
export function currentModelId(): string {
  const raw = process.env.XIAOHEI_MODEL?.trim();
  return raw ? normalizeModelRef(raw) || raw : DEFAULT_MODEL_ID;
}

/**
 * 会话模型的思考强度。和模型一样每次取用时读环境变量，下一问生效。
 * 不是档位名就报错；是档位名但这个模型没有（比如给 DeepSeek 填 xhigh）就用这个模型的默认档。
 */
export function currentEffort(ref = currentModelId()): EffortLevel {
  const raw = process.env.XIAOHEI_EFFORT?.trim();
  if (raw && !isEffortLevel(raw)) throw new Error(`XIAOHEI_EFFORT=${raw} 不对，可选：${EFFORT_LEVELS.join('、')}`);
  return resolveEffort(ref, raw);
}

/**
 * 会话实际用的思考强度。模型跟着会话走，档位仍按模型记，所以不能只看当前默认模型那一档：
 * 主进程把「每个模型记住的档位」整表放在 XIAOHEI_EFFORTS 里，这里取这个模型的。
 * 表里没有这个模型（没记住过）就用这个模型的默认档；没有整表时退回旧逻辑。
 */
export function effortForSession(ref: string): EffortLevel {
  const raw = process.env.XIAOHEI_EFFORTS?.trim();
  if (raw) {
    try {
      const table: unknown = JSON.parse(raw);
      if (table && typeof table === 'object' && !Array.isArray(table)) {
        return resolveEffort(ref, (table as Record<string, unknown>)[ref]);
      }
    } catch {
      // 坏 JSON 当作没传，下面走旧逻辑。
    }
  }
  return currentEffort(ref);
}

/** 告诉 pi 这个模型有哪些档位：没有的标 null，xhigh / max 要写明才放行。 */
function thinkingLevelMapFor(ref: string): ThinkingLevelMap {
  const levels = effortLevelsFor(ref);
  const map: ThinkingLevelMap = { minimal: null };
  for (const level of EFFORT_LEVELS) {
    if (!levels.includes(level)) map[level] = null;
    else if (level === 'xhigh' || level === 'max') map[level] = level;
  }
  return map;
}

const runtimes = new Map<string, Promise<ModelRuntime>>();
/** 每个来源注册过的模型。同一进程里换过模型时，旧会话还在跑也能找到它的模型。 */
const usedModels = new Map<ProviderId, Set<string>>();

/** pi 的 apiKey 配置会把 $ 当环境变量模板 / ! 开头的当命令；字面 key 里的 $ / 开头 ! 要转义。 */
function escapeConfigLiteral(value: string): string {
  const escaped = value.replace(/\$/g, () => '$$');
  return escaped.startsWith('!') ? `$${escaped}` : escaped;
}

/**
 * 取会话模型。地址、key、协议每次从 XIAOHEI_PROVIDERS 读：设置改完推给 Host，下一轮就生效。
 * 每一问开始都重新注册 provider：密钥按当前来源表里的值传进去（pi 会把它当配置模板解析，$ 已转义）。
 */
export async function chatModel(
  agentDir: string,
  ref = currentModelId(),
  options: { commander?: boolean } = {},
): Promise<{ modelRuntime: ModelRuntime; model: Model<Api> }> {
  // 先等模型列表（窗口、最大输出、标注）：下面 requireModel / registerProvider 都要用这些数。
  await windowsReady(ref);
  const base = requireModel(ref, 'XIAOHEI_MODEL');
  const provider = base.provider as ProviderId;
  const connection = providerConnection(provider);
  if (!connection) throw new Error(`模型来源 ${provider} 不在当前配置里`);
  const modelRuntime = await runtimeFor(agentDir);

  const ids = usedModels.get(provider) ?? new Set<string>();
  ids.add(base.id);
  usedModels.set(provider, ids);

  modelRuntime.registerProvider(provider, {
    name: connection.name,
    baseUrl: base.baseUrl,
    apiKey: escapeConfigLiteral(connection.apiKey),
    api: connection.api,
    models: [...ids].map((id) => {
      const idRef = modelRef(provider, id);
      // 默认所有模型都能看图，图原样发过去；真遇到不支持的，由 image-support.ts 在收尾时认出来再提示。
      // 窗口：id 后缀标了 [1M] 的按 100 万，其他按 20 万；设置里的「上下文上限」再取小的那个。
      const definition = modelDefinition({ ...connection, id: provider }, id, base.maxTokens, {
        contextWindow: contextWindowFor(idRef),
        input: ['text', 'image'],
      });
      return { ...definition, thinkingLevelMap: thinkingLevelMapFor(idRef) };
    }),
  });

  const model = modelRuntime.getModel(provider, base.id);
  if (!model) throw new Error(`模型 ${ref} 注册失败`);
  if (!options.commander) return { modelRuntime, model };
  // 指挥官会话只压这一问传给 pi 的模型对象，不改注册表里给其他会话共用的窗口。
  const contextWindow = contextWindowFor(modelRef(provider, base.id), { commander: true });
  return { modelRuntime, model: contextWindow === model.contextWindow ? model : { ...model, contextWindow } };
}

function runtimeFor(agentDir: string): Promise<ModelRuntime> {
  let runtime = runtimes.get(agentDir);
  if (!runtime) {
    // 不读 ~/.pi/agent 的 models.json 和登录信息，也不联网拉内置模型目录。
    runtime = ModelRuntime.create({
      authPath: path.join(agentDir, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false,
    });
    runtimes.set(agentDir, runtime);
    runtime.catch(() => runtimes.delete(agentDir));
  }
  return runtime;
}
