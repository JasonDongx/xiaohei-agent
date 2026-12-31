// 指挥官派单模型的候选列表（GET /api/commander/models）：三类角色各自能选什么。
// 小黑用应用里勾选的模型，Codex 读 ~/.codex/model_catalog.json；
// Claude Code 没有可列的模型目录，用自己的 auto 写法。都拿不到就给该角色的默认 auto。
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { DEFAULT_MODEL_ID, parseEnabledModels } from '../model-config.ts';
import { DEFAULT_DISPATCH_MODELS } from './commander-squad.ts';
import type { CommanderModelOptions } from './protocol.ts';

/** 拉目录（codex 的文件）不便宜，缓存一分钟。 */
const CACHE_TTL_MS = 60_000;
let cache: { at: number; value: CommanderModelOptions } | undefined;

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** 小黑：应用里勾选的模型（和输入框的模型下拉同源），再加当前会话模型。 */
export function xiaoheiModels(env: NodeJS.ProcessEnv = process.env): string[] {
  const current = env.XIAOHEI_MODEL?.trim() || DEFAULT_MODEL_ID;
  return parseEnabledModels(env.XIAOHEI_ENABLED_MODELS, current);
}

/** Claude Code：没有可列的模型目录，就用 Claude Code 自己的 auto 写法。 */
export function claudeModels(): string[] {
  return [DEFAULT_DISPATCH_MODELS.claude];
}

/** Codex：~/.codex/model_catalog.json 里的模型 id（免费 auto 在目录里就叫 auto(free)[1M]）。 */
export async function codexModels(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  try {
    const file = path.join(env.HOME || homedir(), '.codex', 'model_catalog.json');
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { models?: unknown };
    const entries = Array.isArray(parsed.models) ? parsed.models : [];
    const ids: string[] = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as { id?: unknown; hidden?: unknown };
      if (item.hidden === true) continue;
      if (typeof item.id === 'string' && item.id.trim()) ids.push(item.id.trim());
    }
    const list = unique(ids);
    return list.length > 0 ? list : [DEFAULT_DISPATCH_MODELS.codex];
  } catch {
    return [DEFAULT_DISPATCH_MODELS.codex];
  }
}

/** 三类角色各自能选的派单模型，每类第一项固定是该角色的默认 auto。默认带 60 秒缓存；fresh 为 true 时现拉。 */
export async function commanderModelOptions(
  env: NodeJS.ProcessEnv = process.env,
  options: { fresh?: boolean } = {},
): Promise<CommanderModelOptions> {
  if (!options.fresh && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;
  const [claude, codex] = await Promise.all([claudeModels(), codexModels(env)]);
  const withDefault = (kind: keyof CommanderModelOptions, list: readonly string[]) =>
    unique([DEFAULT_DISPATCH_MODELS[kind], ...list]);
  const value: CommanderModelOptions = {
    xiaohei: withDefault('xiaohei', xiaoheiModels(env)),
    claude: withDefault('claude', claude),
    codex: withDefault('codex', codex),
  };
  cache = { at: Date.now(), value };
  return value;
}
