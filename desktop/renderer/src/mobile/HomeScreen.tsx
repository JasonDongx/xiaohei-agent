import { useEffect, useState } from 'react';
import { CircleAlert, Check, Folder, MessageCircle, Ellipsis, Plus } from 'lucide-react';
import type { SessionView, WorkspaceView } from '../../../../src/desktop/protocol.ts';
import { logoUrl } from '../brand.ts';
import { getApprovalMode, type MeView } from './api.ts';
import { approvalModeLabel, homeSections, relativeTime, scopeName } from './logic.ts';
import { RulesSheet } from './RulesSheet.tsx';
import { FontSizeControl } from './SettingsSheet.tsx';
import { Sheet } from './Sheet.tsx';

declare global {
  interface Window {
    /** 手机 App（android/）注入的接口。在普通浏览器里没有这个对象。 */
    XiaoheiApp?: { changeServer(): void; version(): string };
  }
}

type HomeScreenProps = {
  sessions: SessionView[];
  workspaces: WorkspaceView[];
  me: MeView | null;
  /** 连不上电脑上的小黑。 */
  offline: boolean;
  onOpen(sessionId: string): void;
  onNew(): void;
  onLogout(): Promise<void>;
};

export function HomeScreen({ sessions, workspaces, me, offline, onOpen, onNew, onLogout }: HomeScreenProps) {
  const [menu, setMenu] = useState(false);
  const [rules, setRules] = useState(false);
  const [mode, setMode] = useState('');
  // 确认模式在电脑上设置，手机上只读：打开菜单时现读，电脑上刚改过也是新的。
  useEffect(() => {
    if (menu) void getApprovalMode().then(setMode, () => undefined);
  }, [menu]);
  const sections = homeSections(sessions);
  const empty = sections.waiting.length + sections.running.length + sections.recent.length === 0;

  const row = (session: SessionView) => (
    <SessionRow key={session.id} session={session} scope={scopeName(session, workspaces)} onOpen={() => onOpen(session.id)} />
  );

  return (
    <div className="m-screen">
      <header className="m-header">
        <img className="m-logo" src={logoUrl} alt="" width={28} height={28} />
        <h1 className="m-title">小黑</h1>
        <span className="m-spacer" />
        <button type="button" className="m-icon-button" aria-label="设备和设置" onClick={() => setMenu(true)}>
          <Ellipsis size={22} />
        </button>
      </header>

      {offline ? (
        <p className="m-banner is-warn" role="status">
          连不上电脑上的小黑。电脑睡着了，或者手机上的 Tailscale 断了？
        </p>
      ) : null}

      <div className="m-scroll">
        {sections.waiting.length > 0 ? (
          <section className="m-section">
            <h2 className="m-section-title is-waiting">等你确认</h2>
            <ul className="m-list">{sections.waiting.map(row)}</ul>
          </section>
        ) : null}
        {sections.running.length > 0 ? (
          <section className="m-section">
            <h2 className="m-section-title">进行中</h2>
            <ul className="m-list">{sections.running.map(row)}</ul>
          </section>
        ) : null}
        {sections.recent.length > 0 ? (
          <section className="m-section">
            <h2 className="m-section-title">最近</h2>
            <ul className="m-list">{sections.recent.map(row)}</ul>
          </section>
        ) : null}
        {empty ? (
          <div className="m-empty">
            <MessageCircle size={36} strokeWidth={1.4} />
            <p>还没有会话。点右下角的加号，让小黑开始做点什么。</p>
          </div>
        ) : null}
      </div>

      <button type="button" className="m-fab" aria-label="新会话" onClick={onNew}>
        <Plus size={26} />
      </button>

      {rules ? <RulesSheet onClose={() => setRules(false)} /> : null}

      {menu ? (
        <Sheet title="这台手机" onClose={() => setMenu(false)}>
          <dl className="m-facts">
            <div>
              <dt>设备名</dt>
              <dd>{me?.device.name ?? '—'}</dd>
            </div>
            {mode ? (
              <div>
                <dt>确认模式</dt>
                <dd>{approvalModeLabel(mode)}</dd>
              </div>
            ) : null}
            <div>
              <dt>确认码</dt>
              <dd>{me ? (me.locked ? '已锁定，要回电脑解锁' : me.confirmCodeSet ? '已设置' : '没设置，高风险操作手机上批不了') : '—'}</dd>
            </div>
          </dl>
          <button
            type="button"
            className="m-secondary m-spaced"
            onClick={() => {
              setMenu(false);
              setRules(true);
            }}
          >
            命令白名单
          </button>
          <FontSizeControl />
          <p className="m-hint">确认码、添加或移除手机，都在电脑上的小黑里：设置 → 手机。</p>
          {window.XiaoheiApp ? (
            <button type="button" className="m-secondary m-spaced" onClick={() => window.XiaoheiApp?.changeServer()}>
              换电脑地址
            </button>
          ) : null}
          <button
            type="button"
            className="m-danger"
            onClick={() => {
              setMenu(false);
              void onLogout();
            }}
          >
            退出这台手机
          </button>
        </Sheet>
      ) : null}
    </div>
  );
}

function SessionRow({ session, scope, onOpen }: { session: SessionView; scope: string; onOpen(): void }) {
  const waiting = session.activeRun?.waiting;
  const running = Boolean(session.activeRun) && !waiting;
  const unseen = !session.activeRun && session.finishedAt;
  return (
    <li>
      <button type="button" className={`m-row${waiting ? ' is-waiting' : ''}`} onClick={onOpen}>
        <span className="m-row-main">
          <span className="m-row-title">{session.title}</span>
          <span className="m-row-sub">
            {waiting ? (
              <>等你确认：{waiting.title}</>
            ) : (
              <>
                {session.workspaceId ? <Folder size={12} aria-hidden /> : null}
                {scope} · {relativeTime(session.updatedAt)}
              </>
            )}
          </span>
        </span>
        {waiting ? <span className="m-dot is-waiting" role="img" aria-label="等你确认" /> : null}
        {running ? <span className="m-dot is-running" role="img" aria-label="正在跑" /> : null}
        {unseen ? (
          <span className={`m-mark${session.finishedKind === 'failed' ? ' is-failed' : ''}`} role="img" aria-label={session.finishedKind === 'failed' ? '失败了' : '做完了'}>
            {session.finishedKind === 'failed' ? <CircleAlert size={16} /> : <Check size={16} />}
          </span>
        ) : null}
        {!session.activeRun && !unseen && session.interruptedAt ? (
          <span className="m-mark is-failed" role="img" aria-label="上次被中断了">
            <CircleAlert size={16} />
          </span>
        ) : null}
      </button>
    </li>
  );
}
