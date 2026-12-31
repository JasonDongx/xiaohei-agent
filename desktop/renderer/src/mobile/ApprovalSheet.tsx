import { useState } from 'react';
import type { ApprovalView } from '../../../../src/desktop/protocol.ts';
import type { MeView } from './api.ts';
import { ruleMeaning } from './logic.ts';
import { Sheet } from './Sheet.tsx';

export type PhoneDecision = 'allow' | 'allow-session' | 'allow-always' | 'deny';

type ApprovalSheetProps = {
  approval: ApprovalView;
  me: MeView | null;
  /** 没批成返回原因（确认码不对、已锁定、规则不合格……），批成了返回 null。 */
  onDecide(decision: PhoneDecision, options?: { confirmCode?: string; rule?: string }): Promise<string | null>;
  /** 先收起来，稍后再看；确认仍然挂着。 */
  onClose(): void;
};

/**
 * 确认抽屉，选项和电脑上的确认卡片一致：允许、本会话不再询问、以后都允许（存进白名单）、拒绝。
 * 要输确认码的两种：不带「本会话不再询问」的高危确认（红色风险提示）；「以后都允许」（它会长期放宽权限）。
 * 带 grantLabel 的提醒类确认（读仓库外普通文件、开网页、审查没做成）和桌面端一样，点允许就过、可以本会话免问，不要码。
 * 和服务端 checkRemoteDecision 同一个口径。拒绝不用码。没设码或已锁定时，抽屉里直接说清楚、不给输入框：输了也是白输。
 */
export function ApprovalSheet({ approval, me, onDecide, onClose }: ApprovalSheetProps) {
  const risky = Boolean(approval.risk) && !approval.grantLabel;
  const [ruling, setRuling] = useState(false);
  const [rule, setRule] = useState(approval.rule ?? '');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // 这一步要不要码；要但不能输时的原因。
  const needsCode = risky || ruling;
  const blocked =
    needsCode && me
      ? me.locked
        ? '确认码输错太多次，已锁定。回电脑上解锁后才能继续。'
        : !me.confirmCodeSet
          ? ruling
            ? '「以后都允许」会长期放宽权限。先在电脑上设置确认码，手机上才能这样做。'
            : '这是高风险操作。先在电脑上设置确认码，手机上才能放行。'
          : ''
      : '';
  const typeCode = needsCode && !blocked;

  async function decide(decision: PhoneDecision, rulePattern?: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    const problem = await onDecide(decision, {
      ...(decision !== 'deny' && typeCode ? { confirmCode: code } : {}),
      ...(rulePattern ? { rule: rulePattern } : {}),
    });
    if (problem) {
      setError(problem);
      setBusy(false);
      // 输错了清掉重输，别让人先删再输。
      if (/确认码不对/.test(problem)) setCode('');
    }
    // 成功：这条确认变成已处理，父组件会把抽屉换掉。
  }

  const trimmedRule = rule.trim();
  const codeField = typeCode ? (
    <label className="m-field">
      <span>确认码（6 位数字）</span>
      <input
        className="m-code-input"
        value={code}
        onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
        inputMode="numeric"
        pattern="[0-9]*"
        autoComplete="off"
        placeholder="······"
        maxLength={6}
        disabled={busy}
      />
    </label>
  ) : null;

  if (ruling && approval.rule) {
    return (
      <Sheet title="以后都允许" onClose={onClose}>
        <p className="m-approval-title">以后遇到这样的命令，直接放行</p>
        <pre className="m-approval-detail">{approval.detail}</pre>
        <label className="m-field">
          <span>规则</span>
          <input value={rule} onChange={(event) => setRule(event.target.value)} spellCheck={false} autoCapitalize="off" autoCorrect="off" disabled={busy} />
        </label>
        <p className="m-hint">
          {ruleMeaning(trimmedRule)}。含密钥的路径和高风险命令（git push、递归删除等）不受影响，仍然每次都问。规则存在电脑上，电脑设置里的「命令白名单」同步可见，所有会话共用。
        </p>
        {blocked ? <p className="m-error">{blocked}</p> : null}
        {codeField}
        {error ? (
          <p className="m-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="m-approval-actions">
          <button type="button" className="m-secondary" disabled={busy} onClick={() => setRuling(false)}>
            返回
          </button>
          <button
            type="button"
            className="m-primary"
            disabled={busy || Boolean(blocked) || !trimmedRule || code.length !== 6}
            onClick={() => void decide('allow-always', trimmedRule)}
          >
            {busy ? '处理中…' : '保存并允许'}
          </button>
        </div>
        {approval.rule !== approval.detail && trimmedRule !== approval.detail ? (
          <button type="button" className="m-link" disabled={busy} onClick={() => setRule(approval.detail)}>
            只记这一条
          </button>
        ) : null}
      </Sheet>
    );
  }

  return (
    <Sheet title="需要你确认" onClose={onClose}>
      <p className="m-approval-title">{approval.title}</p>
      {approval.risk ? <p className="m-approval-risk">{approval.risk}</p> : null}
      {approval.detail ? <pre className="m-approval-detail">{approval.detail}</pre> : null}

      {blocked ? <p className="m-error">{blocked}</p> : null}
      {codeField}
      {error ? (
        <p className="m-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="m-approval-actions">
        <button type="button" className="m-secondary" disabled={busy} onClick={() => void decide('deny')}>
          拒绝
        </button>
        <button
          type="button"
          className="m-primary"
          disabled={busy || Boolean(blocked) || (typeCode && code.length !== 6)}
          onClick={() => void decide('allow')}
        >
          {busy ? '处理中…' : '允许'}
        </button>
      </div>
      {approval.grantLabel ? (
        <button type="button" className="m-link" disabled={busy} onClick={() => void decide('allow-session')}>
          {approval.grantLabel}
        </button>
      ) : null}
      {approval.rule && !risky ? (
        <button
          type="button"
          className="m-link"
          disabled={busy}
          onClick={() => {
            setError('');
            setRuling(true);
          }}
        >
          以后都允许…
        </button>
      ) : null}
    </Sheet>
  );
}
