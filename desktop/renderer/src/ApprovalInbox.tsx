import { useState } from 'react';
import type { ApprovalDecision, ApprovalView } from '../../../src/desktop/protocol.ts';
import { ApprovalRuleForm } from './ApprovalRuleForm.tsx';

/**
 * 浮层里的一条：别的会话在等确认。
 * 带上会话信息，点按钮时不用先切过去。
 */
export type RemoteApproval = {
  sessionId: string;
  sessionTitle: string;
  toolCallId: string;
  approval: ApprovalView;
};

type ApprovalInboxProps = {
  items: RemoteApproval[];
  /** 发出去批得动就返回 true；没批成（网络挂了）返回 false，卡片把按钮放开让人重试。 */
  onDecide(item: RemoteApproval, decision: ApprovalDecision, rule?: string): Promise<boolean>;
  /** 切到那个会话看完整上下文。 */
  onOpen(sessionId: string): void;
  /** 右侧栏打开时的右侧留白，像素。不传就用样式里的默认值。 */
  insetRight?: number;
};

/**
 * 待确认浮层。正在看的会话不进这里——那边的确认就在对话里，多一份只是噪音。
 * 不跟着视图走：在设置页、划词页也照样显示。
 */
export function ApprovalInbox({ items, onDecide, onOpen, insetRight }: ApprovalInboxProps) {
  if (items.length === 0) return null;
  return (
    <aside
      className="approval-inbox"
      aria-label="其他会话的待确认操作"
      style={insetRight === undefined ? undefined : { right: insetRight }}
    >
      <p className="approval-inbox-head">
        {items.length === 1 ? '另一个会话在等你确认' : `${items.length} 个会话在等你确认`}
      </p>
      {items.map((item) => (
        <InboxCard key={item.approval.id} item={item} onDecide={onDecide} onOpen={onOpen} />
      ))}
    </aside>
  );
}

function InboxCard({
  item,
  onDecide,
  onOpen,
}: {
  item: RemoteApproval;
  onDecide: ApprovalInboxProps['onDecide'];
  onOpen: ApprovalInboxProps['onOpen'];
}) {
  const [busy, setBusy] = useState(false);
  const [ruling, setRuling] = useState(false);
  const approval = item.approval;
  const decide = (decision: ApprovalDecision, rule?: string) => {
    if (busy) return;
    setBusy(true);
    // 请求没到服务端就把按钮放开：审批还没被批，人得能再试一次。
    void onDecide(item, decision, rule).then((sent) => {
      if (!sent) setBusy(false);
    });
  };
  return (
    <article
      className={`inbox-card${approval.risk ? ' is-risky' : ''}`}
      role="group"
      aria-label={`需要确认：${approval.title}`}
    >
      <div className="inbox-meta">
        <span className="inbox-session" title={item.sessionTitle}>
          {item.sessionTitle || '未命名会话'}
        </span>
        <span className="inbox-tag">需要确认</span>
        <button type="button" className="inbox-open" disabled={busy} onClick={() => onOpen(item.sessionId)}>
          去看看
        </button>
      </div>
      <strong className="inbox-title">{approval.title}</strong>
      {approval.risk ? <p className="inbox-why">{approval.risk}</p> : null}
      {approval.detail ? <pre className="inbox-detail">{approval.detail}</pre> : null}
      {ruling && approval.rule ? (
        <ApprovalRuleForm
          command={approval.detail}
          suggested={approval.rule}
          busy={busy}
          onSave={(rule) => decide('allow-always', rule)}
          onCancel={() => setRuling(false)}
        />
      ) : (
        <div className="inbox-actions">
          <button type="button" className="approval-button is-primary" disabled={busy} onClick={() => decide('allow')}>
            允许
          </button>
          {approval.grantLabel ? (
            <button type="button" className="approval-button" disabled={busy} onClick={() => decide('allow-session')}>
              {approval.grantLabel}
            </button>
          ) : null}
          {approval.rule ? (
            <button
              type="button"
              className="approval-button"
              disabled={busy}
              title="把这类命令存进白名单，所有会话以后都不再问"
              onClick={() => setRuling(true)}
            >
              以后都允许
            </button>
          ) : null}
          <button type="button" className="approval-button is-danger" disabled={busy} onClick={() => decide('deny')}>
            拒绝
          </button>
        </div>
      )}
    </article>
  );
}
