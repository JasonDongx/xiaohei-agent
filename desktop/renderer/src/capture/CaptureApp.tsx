import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import { Copy, Download, LoaderCircle, Pin, ScanText, Send, Square, Trash2, Undo2, X, type LucideIcon } from 'lucide-react';
import {
  CAPTURE_MARK_STROKE,
  type CaptureAction,
  type CaptureBridge,
  type CaptureCandidate,
  type CaptureFrame,
  type CaptureRect,
  type CaptureShape,
} from '../../../../src/desktop/protocol.ts';

declare global {
  interface Window {
    xiaoheiCapture?: CaptureBridge;
  }
}

// 浏览器里直接打开 capture.html 调样式时没有 preload：用一份什么都不做的实现兜底。
const bridge: CaptureBridge = window.xiaoheiCapture ?? {
  frame: () => Promise.reject(new Error('没有截图画面')),
  hit: () => undefined,
  onCandidates: () => () => undefined,
  commit: () => Promise.resolve({ ok: false, message: '没有截图画面' }),
  onOcr: () => () => undefined,
  copy: () => undefined,
  pinText: () => undefined,
  sendText: () => undefined,
  cancel: () => undefined,
};

/** 鼠标移动时最多隔这么久问一次主进程「这下面是啥」。 */
const HIT_INTERVAL_MS = 40;
/** 按下后挪动超过这么多像素才算拖拽，否则算点选。 */
const DRAG_THRESHOLD = 4;
/** 拖出来的框至少这么大才算数，再小就当没拖。 */
const MIN_SELECTION = 6;
/** 拖手柄改选区时，最小边长。 */
const MIN_RESIZE = 12;
/** 候选对应的点和点选位置差这么多以内，就直接用现成的候选，不必再问一次。 */
const CLICK_TOLERANCE = 3;
/** 点选之后最多等识别结果多久：超了就提示手动框选，别让画面一直僵着。 */
const CLICK_TIMEOUT_MS = 800;
/** 选区边框的粗细：画在选区里的红框要按它往回挪，才对得上截图里的位置。 */
const FRAME_PX = 1.5;

type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

type DragState =
  | { kind: 'new'; x: number; y: number; moved: boolean }
  | { kind: 'move'; x: number; y: number; rect: CaptureRect }
  | { kind: 'resize'; handle: Handle; rect: CaptureRect }
  | { kind: 'draw'; x: number; y: number; moved: boolean };

/** 工具栏只放图标，意思靠悬停提示说清楚。复制和取消单独排在最右边。 */
const TOOLBAR_ACTIONS: { id: CaptureAction; label: string; icon: LucideIcon; hint?: string }[] = [
  { id: 'save', label: '保存', icon: Download, hint: 'Ctrl+S' },
  { id: 'pin', label: '贴图', icon: Pin },
  { id: 'ocr', label: 'OCR', icon: ScanText },
  { id: 'send', label: '发给小黑', icon: Send },
];

/** 八个手柄：0 / 0.5 / 1 是边框上的左中右、上中下。 */
const HANDLES: { id: Handle; x: number; y: number; cursor: string }[] = [
  { id: 'nw', x: 0, y: 0, cursor: 'nwse-resize' },
  { id: 'n', x: 0.5, y: 0, cursor: 'ns-resize' },
  { id: 'ne', x: 1, y: 0, cursor: 'nesw-resize' },
  { id: 'e', x: 1, y: 0.5, cursor: 'ew-resize' },
  { id: 'se', x: 1, y: 1, cursor: 'nwse-resize' },
  { id: 's', x: 0.5, y: 1, cursor: 'ns-resize' },
  { id: 'sw', x: 0, y: 1, cursor: 'nesw-resize' },
  { id: 'w', x: 0, y: 0.5, cursor: 'ew-resize' },
];

const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** 徽标上告诉用户「现在框的是整屏、窗口，还是窗口里的一块主要区域」。 */
const KIND_LABEL: Record<CaptureCandidate['kind'], string> = {
  panel: '区域',
  window: '窗口',
  screen: '整屏',
};

export function CaptureApp() {
  const [frame, setFrame] = useState<CaptureFrame | null>(null);
  const [imageUrl, setImageUrl] = useState('');
  const [candidates, setCandidates] = useState<CaptureCandidate[]>([]);
  const [level, setLevel] = useState(0);
  /** 定住的选区。定住之后才能用工具栏和画红框。 */
  const [selection, setSelection] = useState<CaptureRect | null>(null);
  /** 正在拖的新选区：松手之前不算数，也不弹工具栏。 */
  const [draft, setDraft] = useState<CaptureRect | null>(null);
  const [tool, setTool] = useState<'none' | 'rect'>('none');
  /** 画在选区里的红框，坐标相对选区左上角。 */
  const [shapes, setShapes] = useState<CaptureShape[]>([]);
  const [drawing, setDrawing] = useState<CaptureShape | null>(null);
  const [busy, setBusy] = useState<CaptureAction | null>(null);
  const [notice, setNotice] = useState('');
  const [ocr, setOcr] = useState<{ text: string; engine: string; ms: number } | { error: string } | null>(null);
  const [toolbarSize, setToolbarSize] = useState<Size | null>(null);
  const [cardSize, setCardSize] = useState<Size | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const drag = useRef<DragState | null>(null);
  const seq = useRef(0);
  const lastHitAt = useRef(0);
  const pendingHit = useRef<Point | null>(null);
  const hitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** 每一次命中测试问的是哪一点：答案回来时靠它判断这批候选是不是还新鲜。 */
  const hitPoints = useRef(new Map<number, Point>());
  /** 界面上这批候选对应的是哪一点。 */
  const candidatesPoint = useRef<Point | null>(null);
  /** 点选时候选还没跟上来：记下这次问的序号，答案回来就定住选区。 */
  const pendingClick = useRef<{ seq: number; timer: ReturnType<typeof setTimeout> } | null>(null);

  const clearPendingClick = useCallback(() => {
    if (!pendingClick.current) return;
    clearTimeout(pendingClick.current.timer);
    pendingClick.current = null;
  }, []);

  const lockSelection = useCallback((rect: CaptureRect) => {
    setSelection(rect);
    setDraft(null);
    setShapes([]);
    setDrawing(null);
    setTool('none');
  }, []);

  useEffect(() => {
    let url = '';
    let cancelled = false;
    void bridge
      .frame()
      .then((next) => {
        if (cancelled) return;
        url = URL.createObjectURL(new Blob([new Uint8Array(next.png)], { type: 'image/png' }));
        setFrame(next);
        setImageUrl(url);
      })
      .catch((error: unknown) => setNotice(error instanceof Error ? error.message : String(error)));
    const offCandidates = bridge.onCandidates((payload) => {
      const point = hitPoints.current.get(payload.seq) ?? null;
      hitPoints.current.delete(payload.seq);
      const click = pendingClick.current;
      if (click && click.seq === payload.seq) {
        // 点选等的就是这一份：按最小的那个候选定住，工具栏跟着出来。
        clearTimeout(click.timer);
        pendingClick.current = null;
        setCandidates(payload.list);
        setLevel(0);
        candidatesPoint.current = point;
        const target = payload.list[0]?.rect;
        if (target) lockSelection(target);
        return;
      }
      // 只认最后一次问的：鼠标跑得快时旧答案会晚到。
      if (payload.seq !== seq.current) return;
      setCandidates(payload.list);
      setLevel(0);
      candidatesPoint.current = point;
    });
    const offOcr = bridge.onOcr((payload) => {
      setBusy(null);
      if (payload.ok && payload.result) {
        setOcr({ text: payload.result.text, engine: payload.result.engine, ms: payload.result.ms });
      } else {
        setOcr({ error: payload.error ?? '识别失败' });
      }
    });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
      clearTimeout(hitTimer.current);
      clearPendingClick();
      offCandidates();
      offOcr();
    };
  }, [lockSelection, clearPendingClick]);

  const sendHit = useCallback((x: number, y: number) => {
    seq.current += 1;
    hitPoints.current.clear();
    hitPoints.current.set(seq.current, { x, y });
    bridge.hit(x, y, seq.current);
    return seq.current;
  }, []);

  /** 问主进程「这一点下面有哪些可识别区域」：马上发一次，之后最多每 40ms 一次。 */
  const requestHit = useCallback(
    (x: number, y: number) => {
      const send = () => {
        const point = pendingHit.current;
        pendingHit.current = null;
        if (!point) return;
        lastHitAt.current = performance.now();
        sendHit(point.x, point.y);
      };
      pendingHit.current = { x, y };
      if (performance.now() - lastHitAt.current >= HIT_INTERVAL_MS) {
        clearTimeout(hitTimer.current);
        hitTimer.current = undefined;
        send();
        return;
      }
      if (hitTimer.current) return;
      hitTimer.current = setTimeout(() => {
        hitTimer.current = undefined;
        send();
      }, HIT_INTERVAL_MS);
    },
    [sendHit],
  );

  /** 不等节流、马上问一次（按下和点选时用）：排队的旧请求也一并作废。 */
  const flushHit = useCallback(
    (x: number, y: number) => {
      clearTimeout(hitTimer.current);
      hitTimer.current = undefined;
      pendingHit.current = null;
      lastHitAt.current = performance.now();
      return sendHit(x, y);
    },
    [sendHit],
  );

  const selectAtPoint = useCallback(
    (point: Point) => {
      const settled = candidatesPoint.current;
      if (candidates.length > 0 && settled && Math.hypot(settled.x - point.x, settled.y - point.y) <= CLICK_TOLERANCE) {
        const target = candidates[level]?.rect ?? candidates[0]?.rect;
        if (target) {
          lockSelection(target);
          return;
        }
      }
      // 候选还没跟上（鼠标刚停下就点了，或者压根没动过）：重新问一次，答案回来再定住。
      clearPendingClick();
      const id = flushHit(point.x, point.y);
      const timer = setTimeout(() => {
        pendingClick.current = null;
        setNotice('没识别出这一块，直接拖拽框选吧');
      }, CLICK_TIMEOUT_MS);
      pendingClick.current = { seq: id, timer };
    },
    [candidates, level, flushHit, lockSelection, clearPendingClick],
  );

  const run = useCallback(
    async (action: CaptureAction) => {
      if (!selection || busy) return;
      setBusy(action);
      setNotice('');
      try {
        const result = await bridge.commit(action, selection, shapes);
        if (!result.ok) {
          setBusy(null);
          setNotice(result.message ?? '没成功');
          return;
        }
        // OCR 的结果从 onOcr 回来；其它动作主进程会直接把这个浮层关掉。
        if (action !== 'ocr') setBusy(null);
      } catch (error) {
        setBusy(null);
        setNotice(error instanceof Error ? error.message : String(error));
      }
    },
    [selection, busy, shapes],
  );

  const undo = useCallback(() => setShapes((current) => current.slice(0, -1)), []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        bridge.cancel();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        undo();
        return;
      }
      if (event.key === 'Tab' && !selection && candidates.length > 1) {
        event.preventDefault();
        setLevel((current) => (current + (event.shiftKey ? -1 : 1) + candidates.length) % candidates.length);
        return;
      }
      if (!selection || busy) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        void run('copy');
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void run('save');
        return;
      }
      const arrow = ARROWS[event.key];
      if (arrow && frame) {
        event.preventDefault();
        const step = event.shiftKey ? 10 : 1;
        setSelection((current) =>
          current ? clampRect({ ...current, x: current.x + arrow[0] * step, y: current.y + arrow[1] * step }, frame) : current,
        );
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selection, busy, frame, candidates.length, run, undo]);

  // 工具栏和 OCR 卡片按真实尺寸摆位置：按钮加图标之后宽度变了，硬编码会摆出屏幕外。
  useLayoutEffect(() => {
    const next = measure(toolbarRef.current);
    setToolbarSize((current) => (sameSize(current, next) ? current : next));
  }, [selection, tool, shapes.length, busy]);

  useLayoutEffect(() => {
    const next = measure(cardRef.current);
    setCardSize((current) => (sameSize(current, next) ? current : next));
  }, [ocr, selection]);

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    const point = localPoint(event);
    // 抓住指针：拖到屏幕外再松手也能收到抬起事件，不会把拖拽状态卡住。
    capturePointer(event.currentTarget, event.pointerId);
    clearPendingClick();
    if (selection && inside(selection, point)) {
      drag.current =
        tool === 'rect'
          ? { kind: 'draw', x: point.x, y: point.y, moved: false }
          : { kind: 'move', x: point.x, y: point.y, rect: selection };
      return;
    }
    drag.current = { kind: 'new', x: point.x, y: point.y, moved: false };
    // 顺手问一次：按下到抬起之间候选就跟上来了，点选不用等。
    if (!selection) flushHit(point.x, point.y);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const point = localPoint(event);
    const current = drag.current;
    if (!current) {
      // 选好之后框就定住了，不再跟着鼠标跑。
      if (!selection && !draft && !pendingClick.current) requestHit(point.x, point.y);
      return;
    }
    if (current.kind === 'new') {
      if (!current.moved && Math.hypot(point.x - current.x, point.y - current.y) >= DRAG_THRESHOLD) current.moved = true;
      if (current.moved) setDraft(clampRect(rectFrom(current, point), frame));
      return;
    }
    if (current.kind === 'draw') {
      if (!current.moved && Math.hypot(point.x - current.x, point.y - current.y) >= DRAG_THRESHOLD) current.moved = true;
      if (current.moved && selection) setDrawing(localShape(rectFrom(current, point), selection));
      return;
    }
    if (current.kind === 'move') {
      setSelection(
        clampRect(
          { ...current.rect, x: current.rect.x + point.x - current.x, y: current.rect.y + point.y - current.y },
          frame,
        ),
      );
      return;
    }
    setSelection(resizeRect(current.rect, current.handle, point, frame));
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const current = drag.current;
    drag.current = null;
    if (!current) return;
    const point = localPoint(event);
    if (current.kind === 'new') {
      if (!current.moved) {
        // 没拖动：点选这一点下面最小的那一块。
        selectAtPoint(point);
        return;
      }
      const rect = clampRect(rectFrom(current, point), frame);
      setDraft(null);
      if (rect.width >= MIN_SELECTION && rect.height >= MIN_SELECTION) lockSelection(rect);
      return;
    }
    if (current.kind === 'draw') {
      const rect = rectFrom(current, point);
      setDrawing(null);
      if (current.moved && selection && rect.width >= 2 && rect.height >= 2) {
        const shape = localShape(rect, selection);
        setShapes((list) => [...list, shape]);
      }
      return;
    }
    // 挪动和改大小都是实时跟手的，松手不用再动。
  }

  function onPointerCancel() {
    drag.current = null;
    clearPendingClick();
    setDraft(null);
    setDrawing(null);
  }

  function startResize(event: ReactPointerEvent<HTMLSpanElement>, handle: Handle) {
    if (event.button !== 0 || !selection) return;
    event.stopPropagation();
    capturePointer(rootRef.current, event.pointerId);
    drag.current = { kind: 'resize', handle, rect: selection };
  }

  function onWheel(event: ReactWheelEvent<HTMLDivElement>) {
    if (selection || draft || candidates.length < 2) return;
    const step = event.deltaY > 0 ? 1 : -1;
    setLevel((current) => (current + step + candidates.length) % candidates.length);
  }

  const active = selection ?? draft ?? candidates[level]?.rect ?? null;
  const scale = frame?.scaleFactor ?? 1;
  const ocrText = ocr && 'text' in ocr ? ocr.text : '';
  const toolbarStyle = useMemo(
    () => (selection && frame && toolbarSize ? toolbarPosition(selection, frame, toolbarSize) : undefined),
    [selection, frame, toolbarSize],
  );
  const cardStyle = useMemo(
    () => (selection && frame && cardSize ? cardPosition(selection, frame, toolbarSize, cardSize) : undefined),
    [selection, frame, toolbarSize, cardSize],
  );
  // 徽标默认挂在选区上面；选区贴着屏幕顶边就收进框里。
  const badgeStyle: CSSProperties =
    active && active.y < 26
      ? { left: `${6 - FRAME_PX}px`, top: `${6 - FRAME_PX}px` }
      : { left: `${-FRAME_PX}px`, top: '-24px' };

  return (
    <div
      ref={rootRef}
      className="capture-root"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onWheel={onWheel}
    >
      {imageUrl ? (
        <img
          className="capture-frame"
          src={imageUrl}
          alt=""
          draggable={false}
          onLoad={(event) => {
            // 按物理像素一比一铺：窗口比屏幕多出来的一两个 CSS 像素留空，不拉伸。
            // 这样选区框的 CSS 坐标乘以缩放倍数，正好就是截图里的物理像素。
            const img = event.currentTarget;
            const ratio = window.devicePixelRatio || 1;
            img.style.width = `${img.naturalWidth / ratio}px`;
            img.style.height = `${img.naturalHeight / ratio}px`;
          }}
        />
      ) : null}
      {!active ? <div className="capture-dim" /> : null}

      {/* 其它候选区域的虚线分割线：一眼看出「整屏 / 窗口 / 面板」各在哪一层。选好之后就收掉。 */}
      {!selection && !draft
        ? candidates.map((item, index) =>
            index === level ? null : (
              <div
                key={`${index}:${Math.round(item.rect.x)}:${Math.round(item.rect.y)}:${Math.round(item.rect.width)}:${Math.round(item.rect.height)}`}
                className="capture-guide"
                style={{ left: item.rect.x, top: item.rect.y, width: item.rect.width, height: item.rect.height }}
              />
            ),
          )
        : null}

      {active ? (
        <div
          className={[
            'capture-selection',
            selection ? 'is-locked' : '',
            draft ? 'is-draft' : '',
            selection && tool === 'rect' ? 'is-drawing' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={{ left: active.x, top: active.y, width: active.width, height: active.height }}
        >
          {selection ? (
            <svg
              className="capture-marks"
              style={{ left: -FRAME_PX, top: -FRAME_PX }}
              width={selection.width}
              height={selection.height}
              strokeWidth={CAPTURE_MARK_STROKE}
            >
              {shapes.map((shape, index) => (
                <rect key={index} x={shape.x} y={shape.y} width={shape.width} height={shape.height} />
              ))}
              {drawing ? <rect x={drawing.x} y={drawing.y} width={drawing.width} height={drawing.height} /> : null}
            </svg>
          ) : null}
          <span className="capture-badge" style={badgeStyle}>
            {selection || draft ? '' : `${KIND_LABEL[candidates[level]?.kind ?? 'screen']} · `}
            {Math.round(active.width * scale)} × {Math.round(active.height * scale)}
            {!selection && !draft && candidates.length > 1 ? ` · ${level + 1}/${candidates.length}（滚轮换一层）` : ''}
          </span>
          {selection && !busy
            ? HANDLES.map((handle) => (
                <span
                  key={handle.id}
                  className="capture-handle"
                  style={{
                    left: `calc(${handle.x * 100}% + ${(handle.x - 0.5) * 2 * FRAME_PX}px)`,
                    top: `calc(${handle.y * 100}% + ${(handle.y - 0.5) * 2 * FRAME_PX}px)`,
                    cursor: handle.cursor,
                  }}
                  onPointerDown={(event) => startResize(event, handle.id)}
                />
              ))
            : null}
        </div>
      ) : null}

      {/* 位置要等量过真实尺寸才有的给：先渲染出来，useLayoutEffect 量完在同一次绘制前补上位置。 */}
      {selection ? (
        <div className="capture-toolbar" ref={toolbarRef} style={toolbarStyle} onPointerDown={stopPointer}>
          <button
            type="button"
            className={tool === 'rect' ? 'is-mark is-active' : 'is-mark'}
            title="在图上画红框"
            onClick={() => setTool((current) => (current === 'rect' ? 'none' : 'rect'))}
          >
            <Square />
          </button>
          <button type="button" title="撤销上一个红框（Ctrl+Z）" disabled={shapes.length === 0} onClick={undo}>
            <Undo2 />
          </button>
          <button type="button" title="清空红框" disabled={shapes.length === 0} onClick={() => setShapes([])}>
            <Trash2 />
          </button>
          <i className="capture-divider" />
          {TOOLBAR_ACTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
              title={item.hint ? `${item.label}（${item.hint}）` : item.label}
              disabled={Boolean(busy)}
              onClick={() => void run(item.id)}
            >
              {busy === item.id ? <LoaderCircle className="is-spin" /> : <item.icon />}
            </button>
          ))}
          <i className="capture-divider" />
          <button type="button" title="取消（Esc）" onClick={() => bridge.cancel()}>
            <X />
          </button>
          <button
            type="button"
            className="is-primary"
            title="复制（Enter）"
            disabled={Boolean(busy)}
            onClick={() => void run('copy')}
          >
            {busy === 'copy' ? <LoaderCircle className="is-spin" /> : <Copy />}
          </button>
        </div>
      ) : null}

      {ocr ? (
        <div className="capture-card" ref={cardRef} style={cardStyle} onPointerDown={stopPointer}>
          <div className="capture-card-head">
            <strong>
              {'text' in ocr ? `识别结果（${ocr.engine === 'paddle' ? 'PP-OCR' : '系统 OCR'}，${ocr.ms}ms）` : '识别失败'}
            </strong>
            <button type="button" className="is-icon" title="关闭" onClick={() => setOcr(null)}>
              <X />
            </button>
          </div>
          {'text' in ocr ? (
            <textarea readOnly value={ocrText} onPointerDown={(event) => event.stopPropagation()} />
          ) : (
            <p className="capture-error">{ocr.error}</p>
          )}
          {'text' in ocr ? (
            <div className="capture-card-actions">
              <button type="button" onClick={() => { bridge.copy(ocrText); setNotice('文字已复制'); }}>
                复制
              </button>
              <button type="button" onClick={() => bridge.pinText(ocrText)}>
                贴成便签
              </button>
              <button type="button" onClick={() => bridge.sendText(ocrText)}>
                发给小黑
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {notice ? <div className="capture-notice">{notice}</div> : null}
    </div>
  );
}

function stopPointer(event: ReactPointerEvent<HTMLElement>) {
  event.stopPropagation();
}

/** 抓住指针。抓不住（指针已经不在了）也不影响拖拽，只是松手事件可能丢。 */
function capturePointer(element: HTMLElement | null, pointerId: number): void {
  try {
    element?.setPointerCapture(pointerId);
  } catch {
    // 指针已经抬起或不是真实输入：接着走，拖拽照常。
  }
}

function localPoint(event: ReactPointerEvent<HTMLDivElement>): Point {
  const rect = event.currentTarget.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

function rectFrom(start: Point, end: Point): CaptureRect {
  const left = Math.min(start.x, end.x);
  const top = Math.min(start.y, end.y);
  return { x: left, y: top, width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) };
}

function inside(rect: CaptureRect, point: Point): boolean {
  return point.x >= rect.x && point.x < rect.x + rect.width && point.y >= rect.y && point.y < rect.y + rect.height;
}

/** 把框收进屏幕里：拖出边界的部分不算数。 */
function clampRect(rect: CaptureRect, frame: CaptureFrame | null): CaptureRect {
  if (!frame) return rect;
  const width = Math.min(rect.width, frame.width);
  const height = Math.min(rect.height, frame.height);
  return { x: clamp(rect.x, 0, frame.width - width), y: clamp(rect.y, 0, frame.height - height), width, height };
}

/** 拖手柄改选区：被拖的那几条边跟着指针走，对面不动。 */
function resizeRect(rect: CaptureRect, handle: Handle, point: Point, frame: CaptureFrame | null): CaptureRect {
  const maxWidth = frame?.width ?? Number.POSITIVE_INFINITY;
  const maxHeight = frame?.height ?? Number.POSITIVE_INFINITY;
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.width;
  let bottom = rect.y + rect.height;
  if (handle.includes('w')) left = Math.min(point.x, right - MIN_RESIZE);
  if (handle.includes('e')) right = Math.max(point.x, left + MIN_RESIZE);
  if (handle.includes('n')) top = Math.min(point.y, bottom - MIN_RESIZE);
  if (handle.includes('s')) bottom = Math.max(point.y, top + MIN_RESIZE);
  left = clamp(left, 0, Math.max(0, maxWidth - MIN_RESIZE));
  right = clamp(right, left + MIN_RESIZE, maxWidth);
  top = clamp(top, 0, Math.max(0, maxHeight - MIN_RESIZE));
  bottom = clamp(bottom, top + MIN_RESIZE, maxHeight);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** 屏幕坐标的框 → 相对选区左上角的框。 */
function localShape(rect: CaptureRect, selection: CaptureRect): CaptureShape {
  return { x: rect.x - selection.x, y: rect.y - selection.y, width: rect.width, height: rect.height };
}

function measure(element: HTMLElement | null): Size | null {
  if (!element) return null;
  // 用布局尺寸而不是 getBoundingClientRect：工具栏入场动画带缩放，量出来会偏小。
  return { width: element.offsetWidth, height: element.offsetHeight };
}

function sameSize(a: Size | null, b: Size | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.width === b.width && a.height === b.height;
}

/**
 * 工具栏默认贴在选区右下角外面；下面放不下就翻到选区上面（仍然右对齐），
 * 上下都放不下才收进选区里靠右下。左右永远夹在屏幕内。
 */
function toolbarPosition(selection: CaptureRect, frame: CaptureFrame, size: Size): CSSProperties {
  const gap = 10;
  const margin = 8;
  const below = selection.y + selection.height + gap;
  const above = selection.y - gap - size.height;
  const top =
    below + size.height <= frame.height - margin
      ? below
      : above >= margin
        ? above
        : clamp(selection.y + selection.height - size.height - gap, margin, Math.max(margin, frame.height - size.height - margin));
  const left = clamp(
    selection.x + selection.width - size.width,
    margin,
    Math.max(margin, frame.width - size.width - margin),
  );
  return { top, left };
}

/** OCR 卡片跟在工具栏后面：工具栏在下面就接着往下放，在上面就放到选区下面；放不下再翻面。 */
function cardPosition(selection: CaptureRect, frame: CaptureFrame, toolbar: Size | null, size: Size): CSSProperties {
  const gap = 10;
  const margin = 8;
  const toolbarTop = toolbar ? Number(toolbarPosition(selection, frame, toolbar).top) : selection.y + selection.height + gap;
  const toolbarBelow = toolbarTop >= selection.y + selection.height;
  const options = toolbarBelow
    ? [toolbarTop + (toolbar?.height ?? 0) + gap, selection.y - gap - size.height]
    : [selection.y + selection.height + gap, toolbarTop - gap - size.height];
  const fits = options.find((top) => top >= margin && top + size.height <= frame.height - margin);
  const top = fits ?? clamp(options[0], margin, Math.max(margin, frame.height - size.height - margin));
  const left = clamp(selection.x, margin, Math.max(margin, frame.width - size.width - margin));
  return { top, left };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
