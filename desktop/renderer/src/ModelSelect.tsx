import { modelOptionLabel, parseModelRef } from '../../../src/model-config.ts';

/** 模型下拉：选项只来自勾选的模型，按供应商分组。会话模型和划词模型共用一个样子。 */
export function ModelSelect(props: {
  value: string;
  options: string[];
  /** 「来源/模型 id」→ 模型倍率，显示在模型名后面；还没拉到列表时为空。 */
  costRatios?: Record<string, string>;
  /** 供应商 id → 显示名（自定义来源用用户起的名字），用来做分组标题。 */
  providerNames?: Record<string, string>;
  onChange(value: string): void;
}) {
  // 一个都没勾时保留当前值，避免受控 select 没有匹配项。
  const options = props.options.includes(props.value) ? props.options : [props.value, ...props.options];
  const groups: { id: string; label: string; refs: string[] }[] = [];
  for (const ref of options) {
    const id = parseModelRef(ref)?.provider ?? 'magpie';
    let group = groups.find((item) => item.id === id);
    if (!group) {
      group = { id, label: props.providerNames?.[id] ?? id, refs: [] };
      groups.push(group);
    }
    group.refs.push(ref);
  }
  return (
    <select className="settings-select" value={props.value} onChange={(event) => props.onChange(event.target.value)}>
      {groups.length <= 1 && !props.providerNames ? (
        options.map((ref) => (
          <option key={ref} value={ref} title={ref}>{modelOptionLabel(ref, props.costRatios?.[ref])}</option>
        ))
      ) : (
        groups.map((group) => (
          <optgroup key={group.id} label={group.label}>
            {group.refs.map((ref) => (
              <option key={ref} value={ref} title={ref}>{modelOptionLabel(ref, props.costRatios?.[ref])}</option>
            ))}
          </optgroup>
        ))
      )}
    </select>
  );
}
