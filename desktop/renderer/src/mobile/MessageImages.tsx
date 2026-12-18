import { useEffect, useState } from 'react';
import { LoaderCircle, X } from 'lucide-react';
import type { TimelineItem } from '../../../../src/desktop/protocol.ts';
import { imageUrl } from './api.ts';
import { formatBytes } from './logic.ts';

type UserItem = Extract<TimelineItem, { kind: 'user' }>;

/**
 * 提问里带的图。历史消息只带引用（imageRefs）：气泡里先显示电脑缩好的缩略图，点开才取原图。
 * 刚在手机上发出的提问还带着完整的图片内容（images），直接显示，和以前一样。
 */
export function MessageImages({ sessionId, item }: { sessionId: string; item: UserItem }) {
  const [open, setOpen] = useState<number | null>(null);
  const refs = item.imageRefs ?? [];

  // 看原图时按手机的返回键，是关掉原图，不是退出整个对话：打开时垫一条历史记录，返回键退掉的就是它。
  useEffect(() => {
    if (open === null) return;
    const onPop = () => setOpen(null);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [open]);

  if (item.images?.length) {
    return (
      <div className="m-images">
        {item.images.map((image, index) => (
          <img key={index} src={`data:${image.mimeType};base64,${image.data}`} alt={image.name ?? '图片'} />
        ))}
      </div>
    );
  }
  if (refs.length === 0) return null;

  const show = (index: number) => {
    history.pushState({ xhViewer: true }, '');
    setOpen(index);
  };
  const close = () => {
    if (history.state?.xhViewer) history.back();
    else setOpen(null);
  };
  const current = open === null ? undefined : refs[open];

  return (
    <>
      <div className="m-images">
        {refs.map((ref, index) => (
          <Thumb key={index} src={imageUrl(sessionId, item.id, index, 'thumb')} label={ref.name ?? `图片 ${index + 1}`} onOpen={() => show(index)} />
        ))}
      </div>
      {current && open !== null ? (
        <Viewer
          src={imageUrl(sessionId, item.id, open, 'full')}
          label={current.name ?? `图片 ${open + 1}`}
          size={formatBytes(current.bytes)}
          onClose={close}
        />
      ) : null}
    </>
  );
}

/** 缩略图小方块：加载前占位，加载失败写明白，点一下重试。 */
function Thumb({ src, label, onOpen }: { src: string; label: string; onOpen(): void }) {
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const retry = () => {
    setState('loading');
    setAttempt((count) => count + 1);
  };
  return (
    <button type="button" className={`m-thumb is-${state}`} aria-label={`查看图片：${label}`} onClick={state === 'failed' ? retry : onOpen}>
      {state === 'failed' ? (
        <span className="m-thumb-note">没加载出来，点一下重试</span>
      ) : (
        <img
          key={attempt}
          src={attempt === 0 ? src : `${src}&retry=${attempt}`}
          alt={label}
          decoding="async"
          onLoad={() => setState('ready')}
          onError={() => setState('failed')}
        />
      )}
    </button>
  );
}

/**
 * 全屏看原图。点图在「适应屏幕」和「原始大小」之间切换（原始大小可以拖着看细节），点右上角关闭。
 * 不靠双指缩放：App 的 WebView 里能不能捏合缩放取决于系统设置，切换大小在哪里都能用。
 */
function Viewer({ src, label, size, onClose }: { src: string; label: string; size: string; onClose(): void }) {
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [actual, setActual] = useState(false);
  return (
    <div className="m-viewer" role="dialog" aria-modal="true" aria-label={label}>
      <header className="m-viewer-bar">
        <span className="m-viewer-title">{label}</span>
        {size ? <span className="m-viewer-size">原图 {size}</span> : null}
        <span className="m-spacer" />
        <button type="button" className="m-icon-button" aria-label="关闭" onClick={onClose}>
          <X size={22} />
        </button>
      </header>
      <div className={`m-viewer-stage${actual ? ' is-actual' : ''}`}>
        {state === 'loading' ? (
          <p className="m-viewer-note">
            <LoaderCircle className="m-spin" size={18} /> 正在加载原图…
          </p>
        ) : null}
        {state === 'failed' ? <p className="m-viewer-note">原图没加载出来，关掉再点一次试试</p> : null}
        <img
          src={src}
          alt={label}
          hidden={state !== 'ready'}
          onLoad={() => setState('ready')}
          onError={() => setState('failed')}
          onClick={() => setActual((value) => !value)}
        />
      </div>
    </div>
  );
}
