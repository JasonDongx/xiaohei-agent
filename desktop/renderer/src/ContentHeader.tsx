import { useEffect, useState } from 'react';
import { Icon } from './Icon.tsx';
import { platformKeys } from './platform-keys.ts';

type ContentHeaderProps = {
  title: string;
  scope: string;
  hasWorkspace: boolean;
  running: boolean;
  /** 本轮到目前为止跑了几圈模型响应。 */
  rounds: number;
  /** 这次运行开始的时刻（Date.now()），用来显示已用时长。 */
  startedAt: number | null;
  /** 左侧栏现在展开着。开关就在标题左边，和右侧栏开关对称；收起来时它还在原地，点了再展开。 */
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  /** 有没有会话：新会话里右侧栏整个不出现，连开关也不画。 */
  panelAvailable: boolean;
  /** 右侧栏现在是不是打开的。 */
  panelOpen: boolean;
  onTogglePanel: () => void;
};

export function ContentHeader(props: ContentHeaderProps) {
  const elapsed = useElapsed(props.running ? props.startedAt : null);
  return (
    <header className="content-header">
      <button
        type="button"
        className={`icon-button content-sidebar-toggle${props.sidebarOpen ? ' is-on' : ''}`}
        title={props.sidebarOpen ? `收起侧边栏（${platformKeys('⌘B')}）` : `展开侧边栏（${platformKeys('⌘B')}）`}
        aria-label="侧边栏"
        aria-pressed={props.sidebarOpen}
        onClick={props.onToggleSidebar}
      >
        <Icon name="panelLeft" />
      </button>
      <h1>{props.title}</h1>
      <span className="scope-chip content-scope">
        <Icon name={props.hasWorkspace ? 'folder' : 'chat'} />
        {props.scope}
      </span>
      <div className="content-header-spacer" />
      {props.running && (props.rounds > 0 || elapsed) ? (
        <span className="content-status">
          {props.rounds > 0 ? `第 ${props.rounds} 轮` : ''}
          {props.rounds > 0 && elapsed ? ' · ' : ''}
          {elapsed}
        </span>
      ) : null}
      {props.panelAvailable ? (
        <button
          type="button"
          className={`icon-button content-panel-toggle${props.panelOpen ? ' is-on' : ''}`}
          title={props.panelOpen ? `收起右侧栏（${platformKeys('⌘⌥B')}）` : `打开右侧栏（${platformKeys('⌘⌥B')}）`}
          aria-label="右侧栏"
          aria-pressed={props.panelOpen}
          onClick={props.onTogglePanel}
        >
          <Icon name="panelRight" />
        </button>
      ) : null}
    </header>
  );
}

/** 从 startedAt 到现在的 mm:ss，每秒刷一次；没在跑时为空。 */
function useElapsed(startedAt: number | null): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  if (startedAt === null) return '';
  const total = Math.max(0, Math.floor((now - startedAt) / 1000));
  const minutes = String(Math.floor(total / 60)).padStart(2, '0');
  const seconds = String(total % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}
