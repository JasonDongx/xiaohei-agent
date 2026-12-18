/** 模型选择器用的显示逻辑：「来源/模型 id」拆开，来源给个人话的名字。 */

const PROVIDER_NAMES: Record<string, string> = {
  api: '通用 API',
};

/** `api/deepseek-flash` → `api` 和 `deepseek-flash`。没有来源前缀就是整个当 id。 */
export function splitModelRef(ref: string): { provider: string; id: string } {
  const slash = ref.indexOf('/');
  return slash > 0 ? { provider: ref.slice(0, slash), id: ref.slice(slash + 1) } : { provider: '', id: ref };
}

export function providerLabel(ref: string): string {
  const { provider } = splitModelRef(ref);
  return PROVIDER_NAMES[provider] ?? provider;
}

/** 模型的短名：去掉来源前缀和开头那个 claude-（有的网关给所有模型都套了这个前缀，信息量是零）。 */
export function modelLabel(ref: string): string {
  const { id } = splitModelRef(ref);
  return id.replace(/^claude-(?=.)/, '');
}

/**
 * 选择器里列哪些：电脑上勾选的；当前这个会话用的模型总在里面（可能是之前勾过、后来取消勾选的），
 * 否则选择器里一个选中项都没有，看起来像没选。
 */
export function modelChoices(enabled: readonly string[], current: string): string[] {
  const list = [...new Set(enabled)];
  return current && !list.includes(current) ? [...list, current] : list;
}
