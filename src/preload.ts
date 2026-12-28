import { ipcRenderer, contextBridge, webUtils } from 'electron'
import type { Bridge } from './model'

const api: Bridge = {
  load: () => ipcRenderer.invoke('load'),
  save: (lib) => ipcRenderer.invoke('save', lib),
  search: (q) => ipcRenderer.invoke('search', q),
  add: (name, bytes) => ipcRenderer.invoke('add', name, bytes),
  addFile: async (file) => {
    const path = webUtils.getPathForFile(file)
    // 剪貼簿等來源沒有路徑，只能傳送內容
    return path
      ? ipcRenderer.invoke('add-path', path, file.name)
      : ipcRenderer.invoke('add', file.name, new Uint8Array(await file.arrayBuffer()))
  },
  openFile: (a) => ipcRenderer.invoke('open-file', a),
  download: (a) => ipcRenderer.invoke('download', a),
  open: (url) => ipcRenderer.invoke('url', url),
  folder: () => ipcRenderer.invoke('folder'),
  onClosing: (cb) => {
    ipcRenderer.on('flush', () => cb())
    ipcRenderer.send('flush-ready')
  },
  windowAction: (action) => ipcRenderer.invoke('window-action', action),
  onMaximized: (cb) => {
    const listener = (_: Electron.IpcRendererEvent, value: boolean) => cb(value)
    ipcRenderer.on('window-maximized', listener)
    return () => ipcRenderer.removeListener('window-maximized', listener)
  },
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
  // Phase 3
  syncGetConfig: () => ipcRenderer.invoke('sync-get-config'),
  syncStatus: () => ipcRenderer.invoke('sync-status'),
  syncPreview: (cfg) => ipcRenderer.invoke('sync-preview', cfg),
  syncConnect: (cfg, mode) => ipcRenderer.invoke('sync-connect', cfg, mode),
  syncDisconnect: () => ipcRenderer.invoke('sync-disconnect'),
  syncRun: () => ipcRenderer.invoke('sync-run'),
  syncPause: () => ipcRenderer.invoke('sync-pause'),
  syncResume: () => ipcRenderer.invoke('sync-resume'),
  syncUpdateOptions: (patch) => ipcRenderer.invoke('sync-update-options', patch),
  syncConflicts: () => ipcRenderer.invoke('sync-conflicts'),
  syncResolveConflict: (id, resolution) => ipcRenderer.invoke('sync-resolve-conflict', id, resolution),
  syncRecoveryPoints: () => ipcRenderer.invoke('sync-recovery-points'),
  syncRestoreRecoveryPoint: (id) => ipcRenderer.invoke('sync-restore-recovery-point', id),
  syncDownloadAsset: (hash) => ipcRenderer.invoke('sync-download-asset', hash),
  syncPickFolder: () => ipcRenderer.invoke('sync-pick-folder'),
  syncGDriveLogin: () => ipcRenderer.invoke('sync-gdrive-login'),
  syncGDriveCancelLogin: () => ipcRenderer.invoke('sync-gdrive-cancel-login'),
  assetLocalStatus: (hashes) => ipcRenderer.invoke('asset-local-status', hashes),
  externalIssues: () => ipcRenderer.invoke('external-issues'),
  externalDismissIssue: (id) => ipcRenderer.invoke('external-dismiss-issue', id),
  rebuildIndex: () => ipcRenderer.invoke('rebuild-index'),
  exportFile: (format) => ipcRenderer.invoke('export-file', format),
  importPickAndPreview: () => ipcRenderer.invoke('import-pick-preview'),
  importExecute: (filePath, format, policy) =>
    ipcRenderer.invoke('import-execute', filePath, format, policy),
  // Phase 4
  compoundSearch: (query, filter) => ipcRenderer.invoke('compound-search', query, filter),
  savedSearchesList: () => ipcRenderer.invoke('saved-searches-list'),
  savedSearchesSave: (input) => ipcRenderer.invoke('saved-searches-save', input),
  savedSearchesDelete: (id) => ipcRenderer.invoke('saved-searches-delete', id),
  templatesList: () => ipcRenderer.invoke('templates-list'),
  templatesCreate: (input) => ipcRenderer.invoke('templates-create', input),
  templatesUpdate: (id, input) => ipcRenderer.invoke('templates-update', id, input),
  templatesDelete: (id) => ipcRenderer.invoke('templates-delete', id),
  templatesApply: (id, opts) => ipcRenderer.invoke('templates-apply', id, opts),
  backlinks: (noteId) => ipcRenderer.invoke('backlinks', noteId),
  tagsMerge: (from, to) => ipcRenderer.invoke('tags-merge', from, to),
  tagsRename: (from, to) => ipcRenderer.invoke('tags-rename', from, to),
  quickDraftLoad: () => ipcRenderer.invoke('quick-draft-load'),
  quickDraftSave: (draft) => ipcRenderer.invoke('quick-draft-save', draft),
  quickDraftClear: () => ipcRenderer.invoke('quick-draft-clear'),
  quickCommit: (draft) => ipcRenderer.invoke('quick-commit', draft),
  openNoteWindow: (noteId) => ipcRenderer.invoke('open-note-window', noteId),
  openQuickWindow: () => ipcRenderer.invoke('open-quick-window'),
  updateState: () => ipcRenderer.invoke('update-state'),
  updateCheck: () => ipcRenderer.invoke('update-check'),
  updateInstall: () => ipcRenderer.invoke('update-install'),
  onUpdate: (cb) => {
    const listener = (_: Electron.IpcRendererEvent, state: Parameters<typeof cb>[0]) => cb(state)
    ipcRenderer.on('update-state', listener)
    return () => ipcRenderer.removeListener('update-state', listener)
  },
}

contextBridge.exposeInMainWorld('home', api)
