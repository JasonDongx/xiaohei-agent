import { useEffect, type ReactNode } from 'react';
import { X } from 'lucide-react';

type SheetProps = {
  title: string;
  onClose(): void;
  children: ReactNode;
  /** 点遮罩、按返回键能不能关。确认码输入中这类不想被误触关掉的场合给 false。 */
  dismissible?: boolean;
};

/** 从底部升起的抽屉：拇指够得到，手机上比居中的弹窗顺手。 */
export function Sheet({ title, onClose, children, dismissible = true }: SheetProps) {
  useEffect(() => {
    if (!dismissible) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dismissible, onClose]);

  return (
    <div className="m-sheet-layer">
      <button type="button" className="m-sheet-backdrop" aria-label="关闭" tabIndex={-1} onClick={dismissible ? onClose : undefined} />
      <section className="m-sheet" role="dialog" aria-modal="true" aria-label={title}>
        <header className="m-sheet-head">
          <h2>{title}</h2>
          {dismissible ? (
            <button type="button" className="m-icon-button" aria-label="关闭" onClick={onClose}>
              <X size={20} />
            </button>
          ) : null}
        </header>
        <div className="m-sheet-body">{children}</div>
      </section>
    </div>
  );
}
