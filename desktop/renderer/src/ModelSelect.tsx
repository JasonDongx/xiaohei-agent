import { modelOptionLabel } from '../../../src/model-config.ts';

/** 模型下拉：选项只来自勾选的模型。会话模型和划词模型共用一个样子。 */
export function ModelSelect(props: {
  value: string;
  options: string[];
  /** 「来源/模型 id」→ 模型倍率，显示在模型名后面；还没拉到列表时为空。 */
  costRatios?: Record<string, string>;
  onChange(value: string): void;
}) {
  // 一个都没勾时保留当前值，避免受控 select 没有匹配项。
  const options = props.options.includes(props.value) ? props.options : [props.value, ...props.options];
  return (
    <select className="settings-select" value={props.value} onChange={(event) => props.onChange(event.target.value)}>
      {options.map((ref) => (
        <option key={ref} value={ref} title={ref}>{modelOptionLabel(ref, props.costRatios?.[ref])}</option>
      ))}
    </select>
  );
}
