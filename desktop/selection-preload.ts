import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { SelectionBridge, SelectionContext, SelectionPayload } from '../src/desktop/protocol.ts';

const bridge: SelectionBridge = {
  onShow: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: SelectionPayload) => listener(payload);
    ipcRenderer.on('selection:show', handler);
    return () => ipcRenderer.off('selection:show', handler);
  },
  onContext: (listener) => {
    const handler = (_event: IpcRendererEvent, context: SelectionContext) => listener(context);
    ipcRenderer.on('selection:context', handler);
    return () => ipcRenderer.off('selection:context', handler);
  },
  onHidden: (listener) => {
    const handler = () => listener();
    ipcRenderer.on('selection:hidden', handler);
    return () => ipcRenderer.off('selection:hidden', handler);
  },
  resize: (width, height) => ipcRenderer.send('selection:resize', width, height),
  setInteractive: (interactive) => ipcRenderer.send('selection:interactive', interactive),
  hide: () => ipcRenderer.send('selection:hide'),
  copy: (text) => ipcRenderer.send('selection:copy', text),
  openInMain: (draft) => ipcRenderer.send('selection:open-in-main', draft),
  log: (message) => ipcRenderer.send('selection:log', message),
};

contextBridge.exposeInMainWorld('xiaoheiSelection', bridge);
