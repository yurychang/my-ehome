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
  // Phase 2
  revisions: (noteId) => ipcRenderer.invoke('revisions', noteId),
  restoreRevision: (noteId, revision) => ipcRenderer.invoke('restore-revision', noteId, revision),
  agentsList: () => ipcRenderer.invoke('agents-list'),
  agentsCreate: (input) => ipcRenderer.invoke('agents-create', input),
  agentsUpdate: (id, patch) => ipcRenderer.invoke('agents-update', id, patch),
  agentsRevoke: (id) => ipcRenderer.invoke('agents-revoke', id),
  auditList: (limit) => ipcRenderer.invoke('audit-list', limit),
  notificationsList: () => ipcRenderer.invoke('notifications-list'),
  notificationsReadAll: () => ipcRenderer.invoke('notifications-read-all'),
  batchesList: () => ipcRenderer.invoke('batches-list'),
  batchApprove: (id) => ipcRenderer.invoke('batch-approve', id),
  batchReject: (id) => ipcRenderer.invoke('batch-reject', id),
  batchUndo: (id) => ipcRenderer.invoke('batch-undo', id),
  serviceInfo: () => ipcRenderer.invoke('service-info'),
  serviceStop: () => ipcRenderer.invoke('service-stop'),
  serviceStart: () => ipcRenderer.invoke('service-start'),
}

contextBridge.exposeInMainWorld('home', api)
