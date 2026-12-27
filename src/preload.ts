import { ipcRenderer, contextBridge } from 'electron'
import type { Bridge } from './model'
const api: Bridge = {
  load: () => ipcRenderer.invoke('load'),
  save: (lib) => ipcRenderer.invoke('save', lib),
  search: (q) => ipcRenderer.invoke('search', q),
  add: (name, bytes) => ipcRenderer.invoke('add', name, bytes),
  download: (a) => ipcRenderer.invoke('download', a),
  open: (url) => ipcRenderer.invoke('url', url),
  folder: () => ipcRenderer.invoke('folder'),
  onClosing: (cb) => ipcRenderer.on('flush', () => cb()),
  close: () => ipcRenderer.send('ready-to-close'),
}
contextBridge.exposeInMainWorld('home', api)
