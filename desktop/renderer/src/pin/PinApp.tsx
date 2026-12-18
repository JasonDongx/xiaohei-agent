import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type WheelEvent as ReactWheelEvent } from 'react';
import type { PinBridge, PinInit } from '../../../../src/desktop/protocol.ts';

declare global {
  interface Window {
    xiaoheiPin?: PinBridge;
  }
}

// 浏览器里直接打开 pin.html 调样式时没有 preload：用一份什么都不做的实现兜底。
const bridge: PinBridge = window.xiaoheiPin ?? {
  init: () => Promise.reject(new Error('没有贴图数据')),
  moveBy: () => undefined,
  resizeBy: () => undefined,
  zoom: () => undefined,
  setOnTop: () => undefined,
  setOpacity: () => undefined,
  copy: () => Promise.resolve(false),
  save: () => Promise.resolve(null),
  ocr: () => undefined,
  onOcr: () => () => undefined,
  setText: () => undefined,
  close: () => undefined,
};

const OPACITY_STEPS = [1, 0.85, 0.7, 0.5];
/** 滚轮一格放大 / 缩小多少。 */
const ZOOM_STEP = 1.1;

export function PinApp() {
  const [pin, setPin] = useState<PinInit | null>(null);
  const [imageUrl, setImageUrl] = useState('');
  const [text, setText] = useState('');
  const [opacity, setOpacity] = useState(1);
  const [onTop, setOnTop] = useState(false);
  const [notice, setNotice] = useState('');
  const [ocrText, setOcrText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const drag = useRef<{ x: number; y: number; mode: 'move' | 'resize' } | null>(null);
  const delta = useRef({ dx: 0, dy: 0 });
  const frame = useRef<number | undefined>(undefined);

  useEffect(() => {
    let url = '';
    let cancelled = false;
    void bridge
      .init()
      .then((next) => {
        if (cancelled) return;
        if (next.png) {
          url = URL.createObjectURL(new Blob([new Uint8Array(next.png)], { type: 'image/png' }));
          setImageUrl(url);
        }
        setText(next.text ?? '');
        setOpacity(next.opacity);
        setOnTop(next.onTop);
        setPin(next);
      })
      .catch((error: unknown) => setNotice(error instanceof Error ? error.message : String(error)));
    const offOcr = bridge.onOcr((payload) => {
      setBusy(false);
      if (payload.ok) setOcrText(payload.text ?? '');
      else setNotice(payload.error ?? '识别失败');
    });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
      offOcr();
    };
  }, []);

  // 拖动和缩放都走窗口级的监听：鼠标拖出窗口外面也不会断。
  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      const current = drag.current;
      if (!current) return;
      const dx = event.screenX - current.x;
      const dy = event.screenY - current.y;
      if (dx === 0 && dy === 0) return;
      current.x = event.screenX;
      current.y = event.screenY;
      delta.current = { dx: delta.current.dx + dx, dy: delta.current.dy + dy };
      // 一帧只告诉主进程一次，别把 IPC 打满。
      if (frame.current !== undefined) return;
      frame.current = requestAnimationFrame(() => {
        frame.current = undefined;
        const moved = delta.current;
        delta.current = { dx: 0, dy: 0 };
        if (current.mode === 'move') bridge.moveBy(moved.dx, moved.dy);
        else bridge.resizeBy(moved.dx, moved.dy);
      });
    };
    const onUp = () => {
      drag.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    };
  }, []);

  function startDrag(event: ReactMouseEvent<HTMLElement>, mode: 'move' | 'resize') {
    if (event.button !== 0) return;
    event.preventDefault();
    drag.current = { x: event.screenX, y: event.screenY, mode };
  }

  function onWheel(event: ReactWheelEvent<HTMLDivElement>) {
    if (!pin || pin.kind !== 'image') return;
    bridge.zoom(event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP);
  }

  function cycleOpacity() {
    const index = OPACITY_STEPS.findIndex((step) => Math.abs(step - opacity) < 0.01);
    const next = OPACITY_STEPS[(index + 1) % OPACITY_STEPS.length] ?? 1;
    setOpacity(next);
    bridge.setOpacity(next);
  }

  function toggleTop() {
    const next = !onTop;
    setOnTop(next);
    bridge.setOnTop(next);
  }

  async function copy() {
    const ok = await bridge.copy();
    setNotice(ok ? '已复制' : '复制失败');
  }

  async function save() {
    const file = await bridge.save();
    setNotice(file ? `已存到 ${file}` : '保存失败');
  }

  const isImage = pin?.kind === 'image';

  return (
    <div className="pin-root" onWheel={onWheel}>
      {isImage && imageUrl ? (
        <img
          className="pin-image"
          src={imageUrl}
          alt=""
          draggable={false}
          onMouseDown={(event) => startDrag(event, 'move')}
        />
      ) : null}

      {pin?.kind === 'note' ? (
        <div className="pin-note">
          <div className="pin-note-bar" onMouseDown={(event) => startDrag(event, 'move')}>
            便签 · 拖这里移动
          </div>
          <textarea
            className="pin-note-text"
            value={text}
            spellCheck={false}
            onChange={(event) => {
              setText(event.target.value);
              bridge.setText(event.target.value);
            }}
          />
        </div>
      ) : null}

      {pin ? (
        <div className="pin-toolbar">
          <button type="button" onClick={() => void copy()}>
            复制
          </button>
          <button type="button" onClick={() => void save()}>
            保存
          </button>
          {isImage ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                setNotice('');
                bridge.ocr();
              }}
            >
              {busy ? '识别中…' : 'OCR'}
            </button>
          ) : null}
          <button type="button" onClick={toggleTop}>
            {onTop ? '取消最前' : '最前'}
          </button>
          <button type="button" onClick={cycleOpacity}>
            透明度 {Math.round(opacity * 100)}%
          </button>
          <button type="button" onClick={() => bridge.close()}>
            关闭
          </button>
        </div>
      ) : null}

      {ocrText !== null ? (
        <div className="pin-ocr">
          <pre>{ocrText || '（没识别出文字）'}</pre>
          <div className="pin-ocr-actions">
            <button type="button" onClick={() => void copy()}>
              复制文字
            </button>
            <button type="button" onClick={() => setOcrText(null)}>
              收起
            </button>
          </div>
        </div>
      ) : null}

      {pin ? <div className="pin-resize" onMouseDown={(event) => startDrag(event, 'resize')} /> : null}
      {notice ? <div className="pin-notice">{notice}</div> : null}
    </div>
  );
}
