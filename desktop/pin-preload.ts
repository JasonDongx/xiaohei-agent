// 贴图 / 便签窗口的 preload：只暴露窗口自己的那几个动作。
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { PinBridge, PinInit } from '../src/desktop/protocol.ts';

type OcrPayload = { ok: boolean; text?: string; error?: string };

const bridge: PinBridge = {
  init: (): Promise<PinInit> => ipcRenderer.invoke('pin:init'),
  moveBy: (dx: number, dy: number) => ipcRenderer.send('pin:move-by', { dx, dy }),
  resizeBy: (dx: number, dy: number) => ipcRenderer.send('pin:resize-by', { dx, dy }),
  zoom: (factor: number) => ipcRenderer.send('pin:zoom', { factor }),
  setOnTop: (onTop: boolean) => ipcRenderer.send('pin:set-top', { onTop }),
  setOpacity: (opacity: number) => ipcRenderer.send('pin:set-opacity', { opacity }),
  copy: (): Promise<boolean> => ipcRenderer.invoke('pin:copy'),
  save: (): Promise<string | null> => ipcRenderer.invoke('pin:save'),
  ocr: () => ipcRenderer.send('pin:ocr'),
  onOcr: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: OcrPayload) => listener(payload);
    ipcRenderer.on('pin:ocr-result', handler);
    return () => ipcRenderer.off('pin:ocr-result', handler);
  },
  setText: (text: string) => ipcRenderer.send('pin:set-text', text),
  close: () => ipcRenderer.send('pin:close'),
};

contextBridge.exposeInMainWorld('xiaoheiPin', bridge);
