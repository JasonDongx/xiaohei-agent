import type { ReactNode } from 'react';

type SettingsBlockProps = {
  /** 块的稳定 id，留给测试和辅助技术用。 */
  id?: string;
  title: string;
  /** 标题下的一句说明。可以用 <code> 之类的行内元素。 */
  hint?: ReactNode;
  /** 标题同一行右侧的操作或状态（刷新、恢复默认这类）。 */
  aside?: ReactNode;
  children: ReactNode;
};

/**
 * 设置页里的一节：小节标题 + 说明，下面是卡片或内容。
 * 一个分组的页面里按顺序排着若干块，块与块的间距由 .settings-panel 给。
 */
export function SettingsBlock({ id, title, hint, aside, children }: SettingsBlockProps) {
  return (
    <section id={id} className="settings-block">
      <header className="settings-block-head">
        <div className="settings-block-title">
          <h2>{title}</h2>
          {hint ? <p>{hint}</p> : null}
        </div>
        {aside ? <div className="settings-block-aside">{aside}</div> : null}
      </header>
      {children}
    </section>
  );
}
