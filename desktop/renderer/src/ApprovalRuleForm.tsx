import { useId, useState } from 'react';

type ApprovalRuleFormProps = {
  /** 要放行的那条命令原文。 */
  command: string;
  /** 预填的规则。 */
  suggested: string;
  busy: boolean;
  onSave(rule: string): void;
  onCancel(): void;
};

/**
 * 点「以后都允许」之后展开的小表单：看到规则、能改、再确认。
 * 对话里的闸门和待确认浮层共用。规则对不对由服务端判断，这里只管不让空的发出去。
 */
export function ApprovalRuleForm({ command, suggested, busy, onSave, onCancel }: ApprovalRuleFormProps) {
  const [text, setText] = useState(suggested);
  const inputId = useId();
  const rule = text.trim();
  const head = rule.endsWith(' *') ? rule.slice(0, -2) : undefined;
  const save = () => {
    if (!busy && rule) onSave(rule);
  };
  return (
    <div className="rule-form">
      <label className="rule-label" htmlFor={inputId}>
        以后遇到这样的命令，直接放行
      </label>
      <input
        id={inputId}
        className="rule-input"
        value={text}
        spellCheck={false}
        autoFocus
        disabled={busy}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            save();
          } else if (event.key === 'Escape') {
            event.stopPropagation();
            onCancel();
          }
        }}
      />
      <p className="rule-hint">
        {head ? (
          <>
            以 <code>{head}</code> 开头、后面跟什么参数都行；带 <code>; | &gt; $(</code> 的组合写法不算。
          </>
        ) : (
          '只放行和这条一模一样的命令。'
        )}
        含密钥的路径和高风险命令（git push、递归删除等）不受影响，仍然每次都问。
      </p>
      <div className="rule-actions">
        <button type="button" className="approval-button is-primary" disabled={busy || !rule} onClick={save}>
          保存并允许
        </button>
        {suggested !== command ? (
          <button type="button" className="approval-button" disabled={busy || text === command} onClick={() => setText(command)}>
            只记这一条
          </button>
        ) : null}
        <button type="button" className="approval-button" disabled={busy} onClick={onCancel}>
          返回
        </button>
      </div>
    </div>
  );
}
