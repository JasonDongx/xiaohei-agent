import { useEffect, useRef, useState } from 'react';
import type { ApprovalRuleView } from '../../../../src/desktop/protocol.ts';
import { getApprovalRules, removeApprovalRule } from './api.ts';
import { isNetworkError, ruleMeaning } from './logic.ts';
import { Sheet } from './Sheet.tsx';

/** 删除要点两下的间隔：规则一删，同样的命令马上又要问了。 */
const ARM_MS = 3000;

/**
 * 命令白名单：和电脑设置页里是同一份（存在电脑上的小黑里，所有设备、所有会话共用）。
 * 手机上能看、能删。删只会让小黑更爱问，所以不用确认码；添加只走确认卡片上的「以后都允许」，要确认码。
 */
export function RulesSheet({ onClose }: { onClose(): void }) {
  const [rules, setRules] = useState<ApprovalRuleView[] | null>(null);
  const [error, setError] = useState('');
  const [armed, setArmed] = useState('');
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    getApprovalRules().then(
      (next) => alive && setRules(next),
      (caught: unknown) => alive && setError(isNetworkError(caught) ? '连不上电脑上的小黑' : (caught as Error).message),
    );
    return () => {
      alive = false;
      window.clearTimeout(timer.current);
    };
  }, []);

  async function remove(id: string) {
    if (armed !== id) {
      setArmed(id);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setArmed(''), ARM_MS);
      return;
    }
    setArmed('');
    setError('');
    try {
      setRules(await removeApprovalRule(id));
    } catch (caught) {
      setError(isNetworkError(caught) ? '连不上电脑上的小黑，稍后再试' : (caught as Error).message);
    }
  }

  return (
    <Sheet title="命令白名单" onClose={onClose}>
      <p className="m-hint m-hint-top">
        在确认卡片上点「以后都允许」存下来的命令规则，和电脑设置里是同一份。命中的命令不再询问。含密钥的路径和高风险命令（git push、递归删除等）不受白名单影响，仍然每次都问。
      </p>
      {error ? (
        <p className="m-error" role="alert">
          {error}
        </p>
      ) : null}
      {!rules && !error ? <p className="m-loading">正在读取…</p> : null}
      {rules && rules.length === 0 ? <p className="m-loading">还没有规则。小黑要跑命令时，确认卡片上点「以后都允许」就会存到这里。</p> : null}
      {rules && rules.length > 0 ? (
        <ul className="m-rules">
          {rules.map((rule) => (
            <li key={rule.id}>
              <div className="m-rule-main">
                <code>{rule.pattern}</code>
                <span>{ruleMeaning(rule.pattern)}</span>
              </div>
              <button type="button" className={`m-rule-remove${armed === rule.id ? ' is-armed' : ''}`} onClick={() => void remove(rule.id)}>
                {armed === rule.id ? '再点一次删除' : '删除'}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </Sheet>
  );
}
