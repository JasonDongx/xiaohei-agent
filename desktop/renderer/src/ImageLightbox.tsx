// 看图浮层：输入框里待发送的图和对话流里发出去的图共用。背后压暗，图完整放进屏幕不裁切，
// 点任意处或按 Esc 关掉。挂到 body 上，不受消息气泡的裁剪和层叠影响。
import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon.tsx';

export function ImageLightbox({
  src,
  alt,
  hint = '点任意处或按 Esc 关闭',
  onClose,
}: {
  src: string;
  alt: string;
  hint?: string;
  onClose(): void;
}) {
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // 别让会话区、输入框的 Esc 监听也收到。
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return createPortal(
    <div className="image-lightbox" role="dialog" aria-modal="true" aria-label="查看图片" onClick={onClose}>
      <img src={src} alt={alt} />
      <button
        type="button"
        className="image-lightbox-close"
        title="关闭预览"
        aria-label="关闭预览"
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
      >
        <Icon name="close" />
      </button>
      {hint ? <p className="image-lightbox-hint">{hint}</p> : null}
    </div>,
    document.body,
  );
}
