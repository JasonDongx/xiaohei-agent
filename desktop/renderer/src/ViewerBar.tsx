import { Fragment, type ReactNode } from 'react';
import { joinPath, type PathLead } from '../../../src/desktop/preview-paths.ts';

/**
 * 查看器顶上那一条：左边是文件位置（目录可以点：仓库里的在左边树里定位，仓库外的在访达里显示），右边放这个查看器自己的工具。
 * 仓库外的文件带 lead：从 ~ 或 / 起。路径太长时目录那几段先缩，文件名一直完整。
 */
export function ViewerBar({
  path,
  lead,
  onRevealDir,
  children,
}: {
  path: string;
  lead?: PathLead;
  /** 不传就只显示、不能点（浏览器预览里没有访达）。 */
  onRevealDir?: (dir: string) => void;
  children?: ReactNode;
}) {
  const base = lead?.dir ?? '';
  const rest = base ? path.slice(base.length + 1) : path;
  const parts = rest.split('/');
  const file = parts.pop() ?? rest;
  const crumbs = parts.map((part, index) => ({ label: part, dir: joinPath(base, parts.slice(0, index + 1).join('/')) }));
  if (lead) crumbs.unshift({ label: lead.label, dir: lead.dir });
  const title = lead ? `${lead.label.endsWith('/') ? lead.label : `${lead.label}/`}${rest}` : path;
  return (
    <header className="pv-bar">
      <nav className="pv-crumbs" aria-label="文件位置" title={title}>
        {crumbs.map((crumb, index) => (
          <Fragment key={index}>
            {onRevealDir ? (
              <button type="button" className="pv-crumb" onClick={() => onRevealDir(crumb.dir)}>
                {crumb.label}
              </button>
            ) : (
              <span className="pv-crumb">{crumb.label}</span>
            )}
            {/* 「/」这一节本身就是分隔符，后面不再加一个。 */}
            {crumb.label === '/' ? null : (
              <span className="pv-crumb-sep" aria-hidden="true">
                /
              </span>
            )}
          </Fragment>
        ))}
        <span className="pv-crumb-file">{file}</span>
      </nav>
      {children ? <div className="pv-bar-tools">{children}</div> : null}
    </header>
  );
}

/** 工具栏里的两三个互斥选项（渲染 / 源码、并排 / 行内）。 */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: ReactNode; title: string }[];
  onChange(value: T): void;
}) {
  return (
    <div className="pv-segment" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          title={option.title}
          className={value === option.value ? 'is-on' : ''}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
