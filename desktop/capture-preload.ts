// 截图浮层的 preload：只暴露选区、识别结果和几个动作，别的什么都不给。
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  CaptureAction,
  CaptureBridge,
  CaptureCandidate,
  CaptureCommitResult,
  CaptureFrame,
  CaptureOcrResult,
  CaptureRect,
  CaptureShape,
} from '../src/desktop/protocol.ts';

type CandidatesPayload = { seq: number; list: CaptureCandidate[] };
type OcrPayload = { ok: boolean; result?: CaptureOcrResult; error?: string };

const bridge: CaptureBridge = {
  frame: (): Promise<CaptureFrame> => ipcRenderer.invoke('capture:frame'),
  hit: (x: number, y: number, seq: number) => ipcRenderer.send('capture:hit', { x, y, seq }),
  onCandidates: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: CandidatesPayload) => listener(payload);
    ipcRenderer.on('capture:candidates', handler);
    return () => ipcRenderer.off('capture:candidates', handler);
  },
  commit: (action: CaptureAction, rect: CaptureRect, shapes: CaptureShape[]): Promise<CaptureCommitResult> =>
    ipcRenderer.invoke('capture:commit', { action, rect, shapes }),
  onOcr: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: OcrPayload) => listener(payload);
    ipcRenderer.on('capture:ocr', handler);
    return () => ipcRenderer.off('capture:ocr', handler);
  },
  copy: (text: string) => ipcRenderer.send('capture:copy', text),
  pinText: (text: string) => ipcRenderer.send('capture:pin-text', text),
  sendText: (text: string) => ipcRenderer.send('capture:send-text', text),
  cancel: () => ipcRenderer.send('capture:cancel'),
};

contextBridge.exposeInMainWorld('xiaoheiCapture', bridge);
