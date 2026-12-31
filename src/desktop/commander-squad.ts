// 指挥官队伍的纯函数（前后端共用，不碰 node 模块）：成员 id 的解析、命名、校验，以及「派给最空闲的成员」。
//
// 队伍是每个指挥官会话各自的配置：三类角色（小黑 / Claude Code / Codex），每类 0–4 人、全队 1–12 人。
// 成员 id 形如 `xiaohei-2`（角色-序号，序号 1–4），界面显示名按「该类只有 1 人用原名，2 人及以上带序号」生成。
import type { CommanderAgentId, CommanderTaskView } from './protocol.ts';

/** 三类角色，固定顺序。 */
export const COMMANDER_KINDS: readonly CommanderAgentId[] = ['xiaohei', 'claude', 'codex'];

/** 三类角色的显示名（和 Host 的 COMMANDER_AGENTS 一致）。 */
export const COMMANDER_KIND_NAMES: Record<CommanderAgentId, string> = {
  xiaohei: '小黑',
  claude: 'Claude Code',
  codex: 'Codex',
};

/** 每类最多几个成员。 */
export const MAX_PER_KIND = 4;
/** 全队最多几个成员（3 类 × 每类 4 人）。 */
export const MAX_SQUAD = 12;
/** 默认队伍：三类各 1 人（和引入队伍编排之前的三个 worker 完全一致）。 */
export const DEFAULT_COMMANDER_SQUAD: readonly string[] = ['xiaohei-1', 'claude-1', 'codex-1'];

/** 指挥官会话的派单模型：按角色配，只存改过的角色，没配的走默认的 auto。 */
export type CommanderDispatchModels = Partial<Record<CommanderAgentId, string>>;

/**
 * 三类角色派单默认用的 auto 模型：
 * - claude 写 `claude-auto[1m]`：`[1m]` 是 Claude Code 认的 1M 上下文写法（不带后缀时 CLI 对不认识的模型自己兜底）。
 * - codex 的 `auto(free)[1M]` 在 ~/.codex/model_catalog.json 里 context_window 就是 1000000。
 * - xiaohei 用应用的默认模型（和输入框的默认模型一致）。
 */
export const DEFAULT_DISPATCH_MODELS: Record<CommanderAgentId, string> = {
  xiaohei: 'magpie/auto/deepseek-v4.1-flash',
  claude: 'claude-auto[1m]',
  codex: 'auto(free)[1M]',
};

/** 模型名只认常见的模型 id 字符（如 auto(free)[1M]、DeepSeek-V4.1-Flash、magpie/auto/deepseek-v4.1-flash）。 */
const DISPATCH_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@+\-\[\]()/]*$/;
const DISPATCH_MODEL_MAX = 100;

/** 是不是一个合法的派单模型名：非空、不太长、不带空白和控制字符。 */
export function isDispatchModel(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  return text.length > 0 && text.length <= DISPATCH_MODEL_MAX && DISPATCH_MODEL_PATTERN.test(text);
}

/**
 * 校验并规范化一份「角色 → 模型」配置：不认识的键忽略，空值当没配；
 * 值不合法（不是字符串、带空白 / 怪字符、太长）返回 null。
 * 和默认一样的值不存，配置里只留改过的角色。
 */
export function normalizeCommanderModels(raw: unknown): CommanderDispatchModels | null {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const table = raw as Record<string, unknown>;
  const out: CommanderDispatchModels = {};
  for (const kind of COMMANDER_KINDS) {
    const value = table[kind];
    if (value === undefined || value === null || value === '') continue;
    if (!isDispatchModel(value)) return null;
    const text = value.trim();
    if (text !== DEFAULT_DISPATCH_MODELS[kind]) out[kind] = text;
  }
  return out;
}

/** 某角色的派单模型：没配或者存的坏了都回落默认的 auto。 */
export function dispatchModelOf(models: CommanderDispatchModels | null | undefined, kind: CommanderAgentId): string {
  const value = models?.[kind];
  return isDispatchModel(value) ? value.trim() : DEFAULT_DISPATCH_MODELS[kind];
}

export type SquadMember = {
  /** 成员 id：`<角色>-<序号>`。 */
  id: string;
  kind: CommanderAgentId;
  /** 序号 1–4。 */
  index: number;
  /** 显示名：该类只有 1 人时是原名（小黑），2 人及以上是「小黑 2」。 */
  name: string;
};

function isKind(value: string): value is CommanderAgentId {
  return (COMMANDER_KINDS as readonly string[]).includes(value);
}

/** 解析一个成员 id；不是合法的 `<角色>-<1..4>` 返回 null。 */
export function parseMemberId(raw: string): { id: string; kind: CommanderAgentId; index: number } | null {
  const text = String(raw ?? '').trim().toLowerCase();
  const match = /^([a-z]+)-(\d)$/.exec(text);
  if (!match) return null;
  const kind = match[1]!;
  const index = Number(match[2]);
  if (!isKind(kind) || index < 1 || index > MAX_PER_KIND) return null;
  return { id: `${kind}-${index}`, kind, index };
}

/** 拼一个成员 id。 */
export function memberIdOf(kind: CommanderAgentId, index: number): string {
  return `${kind}-${index}`;
}

/**
 * 把一份队伍配置校验并规范化：每个 id 合法、按角色和序号排好。
 * 非法（不是字符串数组、有坏 id、某类超过 4 人、全队不在 1–12 人）返回 null。
 * 重复的 id 只留一个（宽容一点，老数据里万一写重了不至于整个队伍作废）。
 */
export function normalizeSquad(squad: unknown): string[] | null {
  if (!Array.isArray(squad)) return null;
  const seen = new Set<string>();
  const counts = new Map<CommanderAgentId, number>();
  for (const raw of squad) {
    if (typeof raw !== 'string') return null;
    const parsed = parseMemberId(raw);
    if (!parsed) return null;
    if (seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    counts.set(parsed.kind, (counts.get(parsed.kind) ?? 0) + 1);
  }
  let total = 0;
  for (const kind of COMMANDER_KINDS) {
    const count = counts.get(kind) ?? 0;
    if (count > MAX_PER_KIND) return null;
    total += count;
  }
  if (total < 1 || total > MAX_SQUAD) return null;
  return orderSquad([...seen]);
}

/** 没配置或配置坏了都按默认三人算。 */
export function squadOf(squad: readonly string[] | undefined | null): string[] {
  return normalizeSquad(squad) ?? [...DEFAULT_COMMANDER_SQUAD];
}

/** 按「角色顺序 + 序号」排好的成员 id（调用方保证都是合法的）。 */
function orderSquad(ids: readonly string[]): string[] {
  const parsed = ids
    .map((id) => parseMemberId(id))
    .filter((item): item is { id: string; kind: CommanderAgentId; index: number } => item !== null);
  parsed.sort(
    (a, b) => COMMANDER_KINDS.indexOf(a.kind) - COMMANDER_KINDS.indexOf(b.kind) || a.index - b.index,
  );
  return parsed.map((item) => item.id);
}

/** 队伍里的成员，按角色和序号排好，带显示名。非法项被忽略。 */
export function squadMembers(squad: readonly string[]): SquadMember[] {
  const parsed = squad
    .map((id) => parseMemberId(id))
    .filter((item): item is { id: string; kind: CommanderAgentId; index: number } => item !== null);
  parsed.sort(
    (a, b) => COMMANDER_KINDS.indexOf(a.kind) - COMMANDER_KINDS.indexOf(b.kind) || a.index - b.index,
  );
  const counts = new Map<CommanderAgentId, number>();
  for (const item of parsed) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  return parsed.map((item) => ({
    ...item,
    name: (counts.get(item.kind) ?? 0) === 1 ? COMMANDER_KIND_NAMES[item.kind] : `${COMMANDER_KIND_NAMES[item.kind]} ${item.index}`,
  }));
}

/** 某类角色在队伍里的成员 id（按序号升序）。 */
export function membersOfKind(squad: readonly string[], kind: CommanderAgentId): string[] {
  return squadMembers(squad)
    .filter((member) => member.kind === kind)
    .map((member) => member.id);
}

/** 给成员 id 找显示名；不在队伍里返回 undefined。 */
export function memberNameOf(squad: readonly string[], memberId: string): string | undefined {
  return squadMembers(squad).find((member) => member.id === memberId)?.name;
}

/** 一个任务是不是还在跑（排队、运行中、等确认）。 */
function isActiveTask(task: CommanderTaskView): boolean {
  return task.status === 'queued' || task.status === 'running' || task.status === 'gate';
}

/**
 * 给某类角色挑一个成员：这一类里「当前活跃任务最少」的那位，并列时取序号最小的。
 * 一类都没入队返回 undefined。activeTasks 由调用方先按会话筛好（队伍是会话内的概念）。
 */
export function pickIdleMember(
  kind: CommanderAgentId,
  squad: readonly string[],
  activeTasks: readonly Pick<CommanderTaskView, 'memberId' | 'status' | 'agent'>[],
): string | undefined {
  const ids = membersOfKind(squad, kind);
  if (ids.length === 0) return undefined;
  let best = ids[0]!;
  let bestCount = Number.POSITIVE_INFINITY;
  for (const id of ids) {
    const count = activeTasks.filter((task) => isActiveTask(task as CommanderTaskView) && task.agent === kind && task.memberId === id).length;
    if (count < bestCount) {
      best = id;
      bestCount = count;
    }
  }
  return best;
}

/** 一类的数量（0–4）。 */
export function countOfKind(squad: readonly string[], kind: CommanderAgentId): number {
  return membersOfKind(squad, kind).length;
}

/** 队伍总人数。 */
export function squadSize(squad: readonly string[]): number {
  return squadMembers(squad).length;
}

/**
 * 往队伍里加一个该类的新成员：补「最小空号」，类满 4 人或全队满 12 人返回原队伍（新数组）。
 */
export function addSquadMember(squad: readonly string[], kind: CommanderAgentId): string[] {
  const members = squadMembers(squad);
  if (members.length >= MAX_SQUAD) return [...squad];
  const used = new Set(members.filter((member) => member.kind === kind).map((member) => member.index));
  if (used.size >= MAX_PER_KIND) return [...squad];
  let index = 1;
  while (used.has(index)) index += 1;
  return orderSquad([...members.map((member) => member.id), memberIdOf(kind, index)]);
}

/**
 * 从队伍里去掉一个成员（默认去掉该类序号最大的那个）；没有该类成员返回原队伍（新数组）。
 */
export function removeSquadMember(squad: readonly string[], kind: CommanderAgentId, memberId?: string): string[] {
  const members = squadMembers(squad).filter((member) => member.kind === kind);
  if (members.length === 0) return [...squad];
  const target = memberId ? members.find((member) => member.id === memberId) : members[members.length - 1];
  if (!target) return [...squad];
  return squadMembers(squad)
    .filter((member) => member.id !== target.id)
    .map((member) => member.id);
}
