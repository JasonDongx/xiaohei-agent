import { useEffect, useRef, useState } from 'react';
import type { ApprovalRuleView } from '../../../src/desktop/protocol.ts';
import { getApprovalRules, removeApprovalRule } from './api.ts';
import { fullTime } from './session-time.ts';
import { SettingsBlock } from './SettingsBlock.tsx';

const DELETE_CONFIRM_MS = 3000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 规则的白话解释：星号规则放行一类命令，其余只放行这一条。 */
function meaning(pattern: string): string {
  return pattern.endsWith(' *') ? `放行以 ${pattern.slice(0, -2)} 开头的命令` : '只放行这一条命令';
}

/**
 * 设置页的「命令白名单」小节：列出在确认卡片上点「以后都允许」存下的规则，可以删。
 * 添加只走确认卡片：规则要对着一条真实的命令才有意义，也只有那里能核对它能不能匹配。
 */
export function ApprovalRulesSettings() {
  const [rules, setRules] = useState<ApprovalRuleView[] | null>(null);
  const [error, setError] = useState('');
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    getApprovalRules().then(
      (next) => {
        if (alive.current) setRules(next);
      },
      (caught: unknown) => {
        if (alive.current) setError(errorText(caught));
      },
    );
    return () => {
      alive.current = false;
    };
  }, []);

  async function remove(id: string) {
    setError('');
    try {
      const next = await removeApprovalRule(id);
      if (alive.current) setRules(next);
    } catch (caught) {
      if (alive.current) setError(errorText(caught));
    }
  }

  return (
    <SettingsBlock
      title="命令白名单"
      hint={
        <>
          在确认卡片上点「以后都允许」存下来的命令规则，所有会话共用。命中的命令不再询问，自动模式下也不再交给审查模型。
          含密钥的路径和高风险命令（<code>git push</code>、递归删除等）不受白名单影响，仍然每次都问。
          <code>git status *</code> 表示以 <code>git status</code> 开头、后面跟什么参数都行；不带 <code>*</code> 的只放行一模一样的命令。
        </>
      }
    >
      <div className="settings-card">
        {error ? (
          <p className="rule-empty is-bad" role="alert">
            {error}
          </p>
        ) : null}
        {!rules && !error ? <p className="rule-empty">正在读取…</p> : null}
        {rules && rules.length === 0 ? (
          <p className="rule-empty">还没有规则。小黑要跑命令时，确认卡片上点「以后都允许」就会存到这里。</p>
        ) : null}
        {rules && rules.length > 0 ? (
          <ul className="rule-list">
            {rules.map((rule) => (
              <RuleRow key={rule.id} rule={rule} onRemove={remove} />
            ))}
          </ul>
        ) : null}
      </div>
    </SettingsBlock>
  );
}

function RuleRow({ rule, onRemove }: { rule: ApprovalRuleView; onRemove(id: string): Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  function askDelete() {
    if (!confirming) {
      setConfirming(true);
      timer.current = setTimeout(() => setConfirming(false), DELETE_CONFIRM_MS);
      return;
    }
    clearTimeout(timer.current);
    void onRemove(rule.id);
  }

  const added = fullTime(rule.addedAt);
  return (
    <li className="rule-row">
      <div className="rule-main">
        <code className="rule-pattern">{rule.pattern}</code>
        <span className="rule-meta">
          {meaning(rule.pattern)}
          {added ? ` · 添加于 ${added}` : ''}
        </span>
      </div>
      {/* 删除按钮的样式沿用 mcp-settings.css 里的 mcp-link：灰色小字，点第一下变红要求再点一次。 */}
      <button type="button" className={`mcp-link is-danger${confirming ? ' is-armed' : ''}`} onClick={askDelete}>
        {confirming ? '再点一次删除' : '删除'}
      </button>
    </li>
  );
}
