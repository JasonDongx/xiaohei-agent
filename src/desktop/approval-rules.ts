// 命令白名单：用户在确认卡片上点「以后都允许」存下来的规则，所有会话共用，跨启动保留。
// 权限门每次调工具都要读，所以以内存里的为准，文件只在启动时读一次、改动时写回。
// 数据目录在权限门的敏感路径里，小黑自己改这个文件每次都要用户点头；就算被改了，也要等下次启动才读，
// 读进来的每条规则还要重新过一遍 commandRuleProblem，不合格的直接丢掉。
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commandRuleProblem, matchesCommandRule } from '../agent-guard.ts';
import type { ApprovalRuleView } from './protocol.ts';

export const MAX_APPROVAL_RULES = 200;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** 规则存不下（满了、写盘失败之外的原因）时抛这个，消息可以直接给用户看。 */
export class ApprovalRulesError extends Error {}

/** 只留合法的规则：写法不合格的、重复的丢掉，id 缺了或重了补新的，时间不对用现在，限量。 */
export function cleanApprovalRules(value: unknown): ApprovalRuleView[] {
  const list = value && typeof value === 'object' ? (value as { rules?: unknown }).rules : undefined;
  if (!Array.isArray(list)) return [];
  const patterns = new Set<string>();
  const ids = new Set<string>();
  const rules: ApprovalRuleView[] = [];
  for (const item of list) {
    const record = item && typeof item === 'object' ? (item as { id?: unknown; pattern?: unknown; addedAt?: unknown }) : {};
    const pattern = typeof record.pattern === 'string' ? record.pattern : '';
    if (commandRuleProblem(pattern) !== undefined || patterns.has(pattern)) continue;
    const id = typeof record.id === 'string' && ID_PATTERN.test(record.id) && !ids.has(record.id) ? record.id : newId(ids);
    const addedAt = typeof record.addedAt === 'string' && !Number.isNaN(Date.parse(record.addedAt)) ? record.addedAt : new Date().toISOString();
    patterns.add(pattern);
    ids.add(id);
    rules.push({ id, pattern, addedAt });
    if (rules.length >= MAX_APPROVAL_RULES) break;
  }
  return rules;
}

function newId(taken: ReadonlySet<string>): string {
  let id = `rule-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  while (taken.has(id)) id = `rule-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  return id;
}

export class ApprovalRulesStore {
  #rules: readonly ApprovalRuleView[];
  #patterns: readonly string[];
  #chain: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly file: string,
    rules: ApprovalRuleView[],
  ) {
    this.#rules = rules;
    this.#patterns = rules.map((rule) => rule.pattern);
  }

  /** 读文件。没有文件就是空的；文件坏了（不是合法 JSON）改名留着，当空的用，不覆盖用户的东西。 */
  static async open(dataDir: string): Promise<ApprovalRulesStore> {
    const file = path.join(dataDir, 'approval-rules.json');
    let rules: ApprovalRuleView[] = [];
    try {
      const raw = await readFile(file, 'utf8');
      try {
        rules = cleanApprovalRules(JSON.parse(raw));
      } catch {
        await rename(file, path.join(dataDir, 'approval-rules.bad.json')).catch(() => undefined);
      }
    } catch {
      // 没有文件：一条规则都没有。
    }
    return new ApprovalRulesStore(file, rules);
  }

  list(): ApprovalRuleView[] {
    return this.#rules.map((rule) => ({ ...rule }));
  }

  /** 权限门每次调用都读，返回的数组不会被改，只会整个换掉。 */
  patterns(): readonly string[] {
    return this.#patterns;
  }

  /** 加一条。已经有同样的就返回已有的。规则不合格、满了会抛 ApprovalRulesError；写盘失败原样抛，这时内存里也不会有这条。 */
  add(pattern: string): Promise<ApprovalRuleView> {
    const problem = commandRuleProblem(pattern);
    if (problem) return Promise.reject(new ApprovalRulesError(problem));
    return this.#change((rules) => {
      const existing = rules.find((rule) => rule.pattern === pattern);
      if (existing) return { rules, result: { ...existing } };
      if (rules.length >= MAX_APPROVAL_RULES) {
        throw new ApprovalRulesError(`白名单已经有 ${MAX_APPROVAL_RULES} 条了，先到设置里删掉一些再加`);
      }
      const added = { id: newId(new Set(rules.map((rule) => rule.id))), pattern, addedAt: new Date().toISOString() };
      return { rules: [...rules, added], result: { ...added } };
    });
  }

  /**
   * 为眼前这条命令加规则：界面发来的规则不直接信，要自己站得住，还要能匹配这条命令，不然加进去也用不上。
   * 错误同 add。
   */
  addFor(pattern: string, command: string): Promise<ApprovalRuleView> {
    if (commandRuleProblem(pattern) === undefined && !matchesCommandRule(pattern, command)) {
      return Promise.reject(new ApprovalRulesError('规则要能匹配眼前这条命令，不然加进去也用不上'));
    }
    return this.add(pattern);
  }

  /** 删一条；没有这条返回 false。 */
  remove(id: string): Promise<boolean> {
    return this.#change((rules) => {
      const next = rules.filter((rule) => rule.id !== id);
      return { rules: next, result: next.length !== rules.length };
    });
  }

  /**
   * 串行改：算出新列表，写盘成功了才换到内存里，所以写不进去时不会出现「现在放行、重启后没了」。
   * fn 回传原来的列表（同一个对象）表示没改，不写盘。
   */
  #change<T>(fn: (rules: readonly ApprovalRuleView[]) => { rules: readonly ApprovalRuleView[]; result: T }): Promise<T> {
    const run = this.#chain.then(async () => {
      const { rules, result } = fn(this.#rules);
      if (rules === this.#rules || (rules.length === this.#rules.length && rules.every((rule, index) => rule === this.#rules[index]))) {
        return result;
      }
      await mkdir(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify({ rules }, null, 2)}\n`, 'utf8');
      await rename(temporary, this.file);
      this.#rules = rules;
      this.#patterns = rules.map((rule) => rule.pattern);
      return result;
    });
    this.#chain = run.catch(() => undefined);
    return run;
  }
}
