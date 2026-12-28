import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, rmSync } from 'node:fs'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { join } from 'node:path'
import { LibraryStore } from './library.ts'
import {
  BULK_THRESHOLD,
  addFiles,
  replacedFile,
  ROLE_TEMPLATES,
  USER_ACTOR,
  below,
  block,
  blockRuns,
  canMove,
  change,
  entry,
  groupEnd,
  normalize,
  reorder,
  runsToHtml,
  runsToText,
  safeFileName,
  sorted,
  toggle,
  trash,
  uid,
  type Actor,
  type AgentConfig,
  type AgentSummary,
  type Asset,
  type AuditEntry,
  type AuditOutcome,
  type BacklinkItem,
  type BatchItemChange,
  type BatchMode,
  type BatchOperation,
  type BatchRecord,
  type Block,
  type CompoundSearchFilter,
  type CreateAgentInput,
  type Entry,
  type ExportFormat,
  type ExternalIssue,
  type Hit,
  type ImageMeta,
  type ImportConflictPolicy,
  type ImportPreview,
  type ImportResult,
  type Kind,
  type Library,
  type LocationMeta,
  type NotificationItem,
  type NotificationKind,
  type QuickNoteDraft,
  type RecoveryPoint,
  type RevisionRecord,
  type Run,
  type SavedSearch,
  type GDriveAuthSummary,
  type SyncConfig,
  type SyncConfigSummary,
  type SyncConflict,
  type SyncConflictResolution,
  type SyncDownloadMode,
  type SyncInitialMode,
  type SyncPreview,
  type SyncStatus,
  type TableMeta,
  type TemplateItem,
  type TemplateEdit,
} from './model.ts'
import {
  computeBacklinks,
  expandTemplateTokens,
  matchesHierarchyTag,
  runCompoundSearch,
  toUserHits,
} from './search.ts'
import {
  CoreError,
  canAgentSeeAsset,
  canAgentSeeEntry,
  canAgentUseAsset,
  projectBlockForAgent,
  projectNoteForAgent,
  projectRevisionForAgent,
  reassembleBlockTextWithPlaceholders,
  renderProjectedNote,
  replaceBlockTextForAgent,
  wouldRestoreDropPrivacy,
  type NoteFormat,
  type ProjectedBlock,
} from './privacy.ts'
import {
  applyImport,
  buildExport,
  exportToFile,
  parseImportPayload,
  previewImport,
  selectEntriesForExport,
  withImportFile,
  type ExportOutput,
  type ExportSummary,
  type ParsedImportData,
} from './exchange.ts'
import {
  EXTERNAL_ACTOR,
  ExternalNoteWatcher,
  scanExternalNoteFiles,
} from './external-watch.ts'
import { SyncEngine } from './sync.ts'
import { SyncProviderError } from './sync-provider.ts'
import type { GoogleTokens } from './google-oauth.ts'

export { CoreError }

/** 以 JSON base64 回應時可放入的原檔總量，更大的匯出請用 raw 模式。 */
const MAX_INLINE_EXPORT_BYTES = 25 * 1024 * 1024

export type AgentImportOptions = {
  format: ExportFormat
  policy?: ImportConflictPolicy
  targetFolderId?: string
  dryRun?: boolean
  filename?: string
}
export type AgentImportResult =
  | { dryRun: true; preview: ImportPreview }
  | { dryRun: false; preview: ImportPreview; result: ImportResult }

const importSummary = (r: ImportResult) =>
  `匯入 ${r.importedNotes} 篇筆記、${r.importedFiles} 個檔案、${r.importedAssets} 個原檔`

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function hashPayload(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex')
}

function summarizeAgent(a: AgentConfig): AgentSummary {
  const { tokenHash: _omit, ...rest } = a
  return rest
}

function actorOf(a: AgentConfig): Actor {
  return { type: 'agent', id: a.id, name: a.name }
}

type InputRun = { text: string; private?: boolean; privateId?: string; marks?: Run['marks'] }

type InputBlock = {
  type?: Kind
  text?: string
  runs?: InputRun[]
  depth?: number
  checked?: boolean
  cells?: string[][]
  privateCells?: Record<string, string>
  tableMeta?: TableMeta
  private?: boolean
  assetId?: string
  assetName?: string
  imageMeta?: ImageMeta
  ocrText?: string
  transcript?: string
  dateValue?: string
  location?: LocationMeta
  target?: string
  targetBlockId?: string
  columns?: InputBlock[][]
}

export class CoreService {
  store: LibraryStore
  syncEngine: SyncEngine
  private lib: Library
  private agents: AgentConfig[]
  private batches: BatchRecord[]
  private notifications: NotificationItem[]
  private idempotency: Record<string, { requestHash: string; status: number; body: unknown; at: number }>
  private externalIssues: ExternalIssue[]
  private externalWatcher: ExternalNoteWatcher
  private autoSyncTimer: NodeJS.Timeout | null = null
  private uploadTimer: NodeJS.Timeout | null = null
  private libraryVersion = 1

  constructor(dir: string, opts?: { watchExternal?: boolean }) {
    this.store = new LibraryStore(dir)
    this.lib = this.store.load()
    this.agents = this.store.loadAgents()
    this.batches = this.store.loadBatches()
    this.notifications = this.store.loadNotifications()
    this.idempotency = this.store.loadIdempotency()
    this.externalIssues = this.store.loadExternalIssues()
    this.syncEngine = new SyncEngine(this.store)
    this.syncEngine.onUploaded = () => this.publishUploads()
    this.externalWatcher = new ExternalNoteWatcher(join(dir, 'notes'), () => {
      try {
        this.userCheckExternalChanges()
      } catch {}
    })
    if (opts?.watchExternal !== false) {
      this.externalWatcher.start()
    }
  }

  close() {
    if (this.autoSyncTimer) {
      clearTimeout(this.autoSyncTimer)
      this.autoSyncTimer = null
    }
    this.syncEngine.close()
    if (this.uploadTimer) clearTimeout(this.uploadTimer)
    this.externalWatcher.close()
    this.store.close()
  }

  private bumpVersion() {
    this.libraryVersion++
  }

  /** 大型原檔上傳完成後補同步一次。不受自動同步設定影響，因為上傳本身由先前的同步啟動。 */
  private publishUploads() {
    if (this.uploadTimer) clearTimeout(this.uploadTimer)
    this.uploadTimer = setTimeout(() => {
      this.uploadTimer = null
      if (this.syncEngine.isSyncing) return this.publishUploads()
      void this.userSyncRun().catch(() => {})
    }, 300)
  }

  private scheduleAutoSync() {
    const cfg = this.syncEngine.getConfig()
    if (cfg.provider === 'none' || !cfg.autoSync || cfg.paused) return
    if (this.autoSyncTimer) clearTimeout(this.autoSyncTimer)
    this.autoSyncTimer = setTimeout(() => {
      this.autoSyncTimer = null
      // 同步進行中的編輯要等這次結束後再送出，不可略過
      if (this.syncEngine.isSyncing) return this.scheduleAutoSync()
      void this.userSyncRun().catch(() => {})
    }, 800)
  }

  // =========================================================================
  // User (Desktop IPC) Operations
  // =========================================================================

  userLoad(): Library {
    return structuredClone(this.lib)
  }

  userSave(next: Library): void {
    const kept = new Set(next.items.map((n) => n.id))
    const known = new Set(this.lib.items.map((n) => n.id))
    // 從垃圾桶移除才是永久刪除。其他缺漏可能來自內容較舊的視窗
    for (const n of this.lib.items) {
      if (kept.has(n.id) || !n.deletedAt) continue
      this.store.tombstones[n.id] = {
        id: n.id,
        deletedAt: n.deletedAt,
        purgedAt: Date.now(),
        revision: n.revision,
      }
    }
    next = {
      ...next,
      items: next.items.filter((n) => known.has(n.id) || !(n.updated <= this.store.tombstones[n.id]?.purgedAt)),
    }
    this.store.save(next, { actor: USER_ACTOR, summary: '桌面編輯' })
    this.lib = structuredClone(next)
    this.bumpVersion()
    this.scheduleAutoSync()
  }

  userSearch(query: string): Hit[] {
    const hits = this.store.search(query)
    const byId = new Map(this.lib.items.map((n) => [n.id, n]))
    return hits.map((h) => {
      const note = byId.get(h.id)
      const blk = h.block ? note?.blocks.find((b) => b.id === h.block) : undefined
      const hasPrivate = Boolean(
        note?.private ||
          blk?.private ||
          blk?.runs?.some((r) => r.privateId) ||
          (blk?.privateCells && Object.keys(blk.privateCells).length > 0),
      )
      return { ...h, hasPrivate }
    })
  }

  userAddAsset(name: string, data: Uint8Array): Asset {
    return this.store.add(name, data)
  }

  userAddAssetStream(name: string, source: Readable, size?: number): Promise<Asset> {
    return this.storeAsset(() => this.store.addStream(name, source, size))
  }

  userAddAssetPath(path: string, name: string): Promise<Asset> {
    return this.storeAsset(() => this.store.addPath(path, name))
  }

  private async storeAsset(write: () => Promise<Asset>): Promise<Asset> {
    try {
      return await write()
    } catch (err) {
      throw new CoreError(422, 'FILE_UNREADABLE', err instanceof Error ? err.message : String(err))
    }
  }

  userAssetPath(hash: string): string {
    return this.store.asset(hash)
  }

  userRevisions(noteId: string): RevisionRecord[] {
    return this.store.loadRevisions(noteId).reverse()
  }

  userRestoreRevision(noteId: string, revision: string): Library {
    const note = this.lib.items.find((n) => n.id === noteId)
    if (!note) throw new CoreError(404, 'NOT_FOUND', '找不到筆記')
    const rev = this.store.loadRevisions(noteId).find((r) => r.revision === revision)
    if (!rev) throw new CoreError(404, 'NOT_FOUND', '找不到指定版本')
    this.assertRestorable(note, rev)
    if (note.file && note.locked) throw new CoreError(403, 'NOTE_LOCKED', '檔案已鎖定，請先解除鎖定')
    const restored: Entry = {
      ...structuredClone(rev.snapshot),
      id: note.id,
      ...(note.purgedContent ? { purgedContent: note.purgedContent } : {}),
      // 原位置可能已不存在
      parent: canMove(this.lib.items, note, rev.snapshot.parent) ? rev.snapshot.parent : note.parent,
      updated: Date.now(),
      updatedBy: USER_ACTOR.name,
      revision: uid(),
      // Keep any post-added lock/private flags intact unless user explicitly changes them later
      private: Boolean(note.private || rev.snapshot.private),
    }
    const nextLib: Library = {
      ...this.lib,
      items: this.lib.items.map((x) => (x.id === noteId ? restored : x)),
    }
    this.store.save(nextLib, { actor: USER_ACTOR, summary: `還原至版本 ${revision.slice(0, 8)}` })
    this.lib = structuredClone(nextLib)
    this.bumpVersion()
    this.scheduleAutoSync()
    return this.userLoad()
  }

  private assertRestorable(note: Entry, rev: RevisionRecord) {
    if (Boolean(note.file) !== Boolean(rev.snapshot.file)) {
      throw new CoreError(409, 'CONFLICT', '此版本的項目類型不同，無法還原')
    }
    if (rev.snapshot.file && note.purgedContent?.includes(rev.snapshot.file.hash)) {
      throw new CoreError(410, 'CONTENT_PURGED', '此版本的原檔已刪除，無法還原')
    }
  }

  // --- Agent Management (User Only) ---
  userListAgents(): AgentSummary[] {
    return this.agents.map(summarizeAgent)
  }

  userCreateAgent(input: CreateAgentInput): { agent: AgentSummary; token: string } {
    if (!input.name?.trim()) throw new CoreError(422, 'INVALID_ARGUMENT', 'Agent 名稱不可為空')
    const base = ROLE_TEMPLATES[input.role]
    if (!base) throw new CoreError(422, 'INVALID_ARGUMENT', '無效的角色範本')
    const rawToken = 'ehome_' + randomBytes(24).toString('base64url')
    const cfg: AgentConfig = {
      id: uid(),
      name: input.name.trim(),
      role: input.role,
      tokenHash: hashToken(rawToken),
      tokenPrefix: rawToken.slice(0, 12) + '…',
      permissions: { ...base, ...(input.permissions || {}) },
      allowedFolders: input.allowedFolders || [],
      deniedFolders: input.deniedFolders || [],
      deniedNotes: input.deniedNotes || [],
      createdAt: Date.now(),
      expiresAt: input.expiresAt ?? null,
      revokedAt: null,
    }
    this.agents = [...this.agents, cfg]
    this.store.saveAgents(this.agents)
    this.audit(USER_ACTOR, 'agent.create', 'system', cfg.id, 'ok', undefined, `建立 Agent ${cfg.name}`)
    return { agent: summarizeAgent(cfg), token: rawToken }
  }

  userUpdateAgent(
    id: string,
    patch: Partial<Omit<CreateAgentInput, 'role'> & { role?: AgentConfig['role'] }>,
  ): AgentSummary {
    const existing = this.agents.find((a) => a.id === id)
    if (!existing) throw new CoreError(404, 'NOT_FOUND', '找不到指定的 Agent')
    const role = patch.role ?? existing.role
    const basePerms = patch.role ? ROLE_TEMPLATES[patch.role] : existing.permissions
    const updated: AgentConfig = {
      ...existing,
      name: patch.name?.trim() || existing.name,
      role,
      permissions: { ...basePerms, ...(patch.permissions || {}) },
      allowedFolders: patch.allowedFolders ?? existing.allowedFolders,
      deniedFolders: patch.deniedFolders ?? existing.deniedFolders,
      deniedNotes: patch.deniedNotes ?? existing.deniedNotes,
      expiresAt: patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt,
    }
    this.agents = this.agents.map((a) => (a.id === id ? updated : a))
    this.store.saveAgents(this.agents)
    this.audit(USER_ACTOR, 'agent.update', 'system', id, 'ok', undefined, `更新 Agent ${updated.name} 權限`)
    return summarizeAgent(updated)
  }

  userRevokeAgent(id: string): AgentSummary {
    const existing = this.agents.find((a) => a.id === id)
    if (!existing) throw new CoreError(404, 'NOT_FOUND', '找不到指定的 Agent')
    const updated: AgentConfig = { ...existing, revokedAt: Date.now() }
    this.agents = this.agents.map((a) => (a.id === id ? updated : a))
    this.store.saveAgents(this.agents)
    this.audit(USER_ACTOR, 'agent.revoke', 'system', id, 'ok', undefined, `撤銷 Agent ${updated.name} 憑證`)
    return summarizeAgent(updated)
  }

  userListAudit(limit = 200): AuditEntry[] {
    return this.store.loadAudit(limit)
  }

  userListNotifications(): NotificationItem[] {
    return structuredClone(this.notifications)
  }

  userMarkNotificationsRead(): void {
    this.notifications = this.notifications.map((n) => ({ ...n, read: true }))
    this.store.saveNotifications(this.notifications)
  }

  userListBatches(): BatchRecord[] {
    return structuredClone(this.batches).reverse()
  }

  userApproveBatch(batchId: string): { batch: BatchRecord; library: Library } {
    const rec = this.batches.find((b) => b.id === batchId)
    if (!rec) throw new CoreError(404, 'NOT_FOUND', '找不到操作群組')
    if (rec.status !== 'pending_approval') {
      throw new CoreError(409, 'CONFLICT', '此操作群組不處於待確認狀態')
    }
    const agent = this.agents.find((a) => a.id === rec.actor.id)
    if (!agent || agent.revokedAt || (agent.expiresAt && Date.now() > agent.expiresAt)) {
      throw new CoreError(403, 'FORBIDDEN', '發起此批次的 Agent 憑證已失效')
    }
    // Verify snapshot revisions haven't changed since preview/submission!
    for (const [noteId, expectedRev] of Object.entries(rec.snapshotRevisions)) {
      const current = this.lib.items.find((n) => n.id === noteId)
      const actualRev = current?.revision ?? null
      if (actualRev !== expectedRev) {
        this.notify(
          'conflict',
          '批次確認失敗',
          `操作群組 ${rec.id.slice(0, 8)} 目標內容已變更，請重新預覽。`,
          rec.actor.name,
          rec.id,
        )
        throw new CoreError(
          412,
          'PRECONDITION_FAILED',
          '目標筆記版本已變更，請重新預覽後再執行',
          true,
        )
      }
    }
    const executed = this.executeBatchInternal(
      agent,
      rec.operations,
      rec.mode === 'best_effort' ? 'best_effort' : 'atomic',
      true,
      rec.id,
    )
    this.notify(
      'bulk_applied',
      '已核准批次操作',
      `已套用 ${rec.actor.name} 的 ${rec.operations.length} 項操作。`,
      rec.actor.name,
      executed.id,
    )
    return { batch: executed, library: this.userLoad() }
  }

  userRejectBatch(batchId: string): BatchRecord {
    const rec = this.batches.find((b) => b.id === batchId)
    if (!rec) throw new CoreError(404, 'NOT_FOUND', '找不到操作群組')
    if (rec.status !== 'pending_approval') {
      throw new CoreError(409, 'CONFLICT', '此操作群組不處於待確認狀態')
    }
    const updated: BatchRecord = { ...rec, status: 'rejected', resolvedAt: Date.now() }
    this.batches = this.batches.map((b) => (b.id === batchId ? updated : b))
    this.store.saveBatches(this.batches)
    this.audit(USER_ACTOR, 'batch.reject', 'batch', batchId, 'ok', batchId, '使用者拒絕待確認批次')
    return updated
  }

  userUndoBatch(batchId: string): { batch: BatchRecord; library: Library } {
    const batch = this.undoBatchInternal(USER_ACTOR, batchId, null)
    this.bumpVersion()
    return { batch, library: this.userLoad() }
  }

  // =========================================================================
  // Phase 3: Sync, External JSON Watcher, Index Rebuild, Export & Import
  // =========================================================================

  private mapSyncError(err: unknown): never {
    if (err instanceof CoreError) throw err
    if (err instanceof SyncProviderError) {
      const status =
        err.code === 'AUTH_FAILED'
          ? 401
          : err.code === 'INVALID_CONFIG' || err.code === 'PLAINTEXT_ACK_REQUIRED' || err.code === 'INVALID_RESOLUTION'
            ? 422
            : err.code === 'CONFLICT_NOT_FOUND' || err.code === 'ASSET_NOT_FOUND'
              ? 404
              : err.code === 'RECOVERY_POINT_FAILED'
                ? 500
                : 503
      throw new CoreError(status, err.code, err.message, err.retryable)
    }
    throw new CoreError(500, 'SYNC_ERROR', err instanceof Error ? err.message : String(err), true)
  }

  userSyncGetConfig(): SyncConfigSummary {
    return this.syncEngine.getConfigSummary()
  }

  userSyncStatus(): SyncStatus {
    return this.syncEngine.getStatus(this.lib.items, this.libraryVersion)
  }

  async userSyncPreview(cfg: SyncConfig): Promise<SyncPreview> {
    try {
      return await this.syncEngine.previewConnection(cfg, this.lib)
    } catch (err) {
      this.mapSyncError(err)
    }
  }

  async userSyncConnect(
    cfg: SyncConfig,
    mode: SyncInitialMode,
  ): Promise<{ status: SyncStatus; library: Library; recoveryPointId?: string }> {
    try {
      const prevConflicts = this.syncEngine.getConflicts().length
      const res = await this.syncEngine.connect(cfg, mode, this.lib, (next, summary) => {
        this.store.save(next, { actor: USER_ACTOR, summary })
        this.lib = structuredClone(next)
        this.bumpVersion()
      }, () => this.lib)
      const curConflicts = this.syncEngine.getConflicts().length
      if (curConflicts > prevConflicts) {
        this.notify('sync_conflict', '偵測到同步衝突', `有 ${curConflicts} 篇筆記需要手動選擇合併版本。`)
      }
      this.audit(USER_ACTOR, 'sync.connect', 'sync', cfg.provider, 'ok', undefined, `啟用同步 (${cfg.provider}, ${mode})`)
      return {
        status: this.userSyncStatus(),
        library: this.userLoad(),
        ...(res.recoveryPointId ? { recoveryPointId: res.recoveryPointId } : {}),
      }
    } catch (err) {
      this.notify('sync_error', '同步連接失敗', err instanceof Error ? err.message : String(err))
      this.mapSyncError(err)
    }
  }

  async userSyncSetGDriveAuth(
    tokens: GoogleTokens,
  ): Promise<{ auth: GDriveAuthSummary; accountChanged: boolean }> {
    try {
      const res = await this.syncEngine.setGDriveAuth(tokens)
      this.audit(USER_ACTOR, 'sync.gdrive_login', 'sync', 'gdrive', 'ok', undefined, '已登入 Google Drive')
      return res
    } catch (err) {
      this.mapSyncError(err)
    }
  }

  userSyncDisconnect(): SyncStatus {
    this.syncEngine.disconnect()
    this.audit(USER_ACTOR, 'sync.disconnect', 'sync', 'none', 'ok', undefined, '已關閉同步')
    return this.userSyncStatus()
  }

  async userSyncRun(): Promise<{ status: SyncStatus; library: Library }> {
    try {
      const prevConflicts = this.syncEngine.getConflicts().length
      await this.syncEngine.runSync(this.lib, (next, summary) => {
        this.store.save(next, { actor: USER_ACTOR, summary })
        this.lib = structuredClone(next)
        this.bumpVersion()
      }, false, () => this.lib)
      const status = this.userSyncStatus()
      if (status.conflictCount > prevConflicts) {
        this.notify('sync_conflict', '偵測到同步衝突', `共有 ${status.conflictCount} 篇筆記待解決衝突。`)
      }
      if (status.failedItems.length > 0) {
        this.notify('sync_error', '部分項目同步失敗', status.lastError || '部分附件或筆記未能同步，請重試。')
      }
      return { status, library: this.userLoad() }
    } catch (err) {
      this.notify('sync_error', '同步失敗', err instanceof Error ? err.message : String(err))
      this.mapSyncError(err)
    }
  }

  userSyncPause(): SyncStatus {
    this.syncEngine.pause()
    return this.userSyncStatus()
  }

  async userSyncResume(): Promise<{ status: SyncStatus; library: Library }> {
    this.syncEngine.resume()
    return this.userSyncRun()
  }

  userSyncUpdateOptions(patch: {
    autoSync?: boolean
    downloadMode?: SyncDownloadMode
    pinnedOfflineIds?: string[]
  }): SyncConfigSummary {
    return this.syncEngine.updateOptions(patch)
  }

  userSyncConflicts(): SyncConflict[] {
    return this.syncEngine.getConflicts()
  }

  userSyncResolveConflict(
    conflictId: string,
    resolution: SyncConflictResolution,
  ): { status: SyncStatus; library: Library } {
    try {
      this.syncEngine.resolveConflict(conflictId, resolution, this.lib, (next, summary) => {
        this.store.save(next, { actor: USER_ACTOR, summary })
        this.lib = structuredClone(next)
        this.bumpVersion()
      })
      this.audit(USER_ACTOR, 'sync.resolve_conflict', 'sync', conflictId, 'ok', undefined, `已解決同步衝突 (${resolution.action})`)
      this.scheduleAutoSync()
      return { status: this.userSyncStatus(), library: this.userLoad() }
    } catch (err) {
      this.mapSyncError(err)
    }
  }

  userSyncRecoveryPoints(): RecoveryPoint[] {
    return this.store.listRecoveryPoints()
  }

  userSyncRestoreRecoveryPoint(id: string): { library: Library } {
    try {
      const snap = this.store.loadRecoverySnapshot(id)
      this.store.tombstones = { ...snap.tombstones }
      this.store.assetsMeta = { ...this.store.assetsMeta, ...snap.assetsMeta }
      const nextLib: Library = {
        items: structuredClone(snap.library.items),
        prefs: {
          ...this.lib.prefs,
          retention: snap.library.prefs.retention,
          current: snap.library.items.some((x) => x.id === this.lib.prefs.current && !x.deletedAt)
            ? this.lib.prefs.current
            : snap.library.items.find((x) => !x.folder && !x.deletedAt)?.id || '',
        },
      }
      this.store.save(nextLib, { actor: USER_ACTOR, summary: `從復原點 ${id} 還原` })
      this.lib = structuredClone(nextLib)
      this.bumpVersion()
      this.audit(USER_ACTOR, 'sync.restore_recovery', 'sync', id, 'ok', undefined, `從復原點 ${id} 還原`)
      return { library: this.userLoad() }
    } catch (err) {
      throw new CoreError(404, 'RECOVERY_POINT_ERROR', err instanceof Error ? err.message : String(err))
    }
  }

  async userSyncDownloadAsset(hash: string): Promise<{ ok: boolean; hash: string; queued?: boolean }> {
    try {
      return await this.syncEngine.downloadAsset(hash)
    } catch (err) {
      this.mapSyncError(err)
    }
  }

  userAssetLocalStatus(hashes: string[]): Record<string, boolean> {
    const out: Record<string, boolean> = {}
    for (const h of hashes) {
      out[h] = this.store.hasAssetFile(h)
    }
    return out
  }

  /**
   * Scans `notes/*.json` for external edits (A16).
   * Valid JSON updates memory, SQLite index, and history; invalid/corrupt JSON keeps last valid version.
   */
  userCheckExternalChanges(): { updatedCount: number; newIssues: ExternalIssue[]; library: Library } {
    const res = scanExternalNoteFiles(this.store, this.lib, this.externalIssues)
    if (res.newIssues.length > 0) {
      this.externalIssues = [...res.newIssues, ...this.externalIssues].slice(0, 100)
      this.store.saveExternalIssues(this.externalIssues)
      for (const issue of res.newIssues) {
        this.notify('external_corrupt', '外部 JSON 檔案格式異常', issue.reason)
      }
    }
    if (res.updatedEntries.length > 0) {
      const nextLib: Library = { ...this.lib, items: res.nextItems }
      this.store.save(nextLib, { actor: EXTERNAL_ACTOR, summary: '外部 JSON 檔案自動更新' })
      this.lib = structuredClone(nextLib)
      this.bumpVersion()
      this.scheduleAutoSync()
    }
    return { updatedCount: res.updatedEntries.length, newIssues: res.newIssues, library: this.userLoad() }
  }

  userListExternalIssues(): ExternalIssue[] {
    return this.externalIssues.filter((x) => !x.resolved)
  }

  userDismissExternalIssue(id: string): void {
    this.externalIssues = this.externalIssues.map((x) => (x.id === id ? { ...x, resolved: true } : x))
    this.store.saveExternalIssues(this.externalIssues)
  }

  userRebuildIndex(): { indexedNotes: number } {
    const indexedNotes = this.store.rebuildIndex(this.lib.items)
    this.audit(USER_ACTOR, 'system.rebuild_index', 'system', 'index.sqlite', 'ok', undefined, `重建 SQLite 索引 (${indexedNotes} 篇)`)
    return { indexedNotes }
  }

  userExport(format: ExportFormat, noteIds?: string[]): ExportOutput {
    const entries = selectEntriesForExport(this.lib.items, {
      secret: this.store.secret,
      agent: null,
      noteIds,
    })
    return buildExport(this.store, entries, format)
  }

  /** 直接寫入使用者選擇的位置，回傳摘要與缺漏的原檔。 */
  userExportFile(format: ExportFormat, path: string): Promise<ExportSummary> {
    const entries = selectEntriesForExport(this.lib.items, { secret: this.store.secret, agent: null })
    return exportToFile(this.store, entries, format, path)
  }

  userPreviewImportFile(format: ExportFormat, path: string, filenameHint?: string): Promise<ImportPreview> {
    return withImportFile(this.store, format, path, filenameHint, (parsed) =>
      previewImport(this.store, this.lib.items, parsed),
    )
  }

  userApplyImportFile(
    format: ExportFormat,
    path: string,
    policy: ImportConflictPolicy = 'keep_both',
    filenameHint?: string,
  ): Promise<{ result: ImportResult; library: Library }> {
    return withImportFile(this.store, format, path, filenameHint, async (parsed, stage) => {
      await stage()
      return this.commitUserImport(format, parsed, policy)
    })
  }

  userPreviewImport(format: ExportFormat, rawData: Buffer | string, filenameHint?: string): ImportPreview {
    const parsed = parseImportPayload(format, rawData, filenameHint)
    return previewImport(this.store, this.lib.items, parsed)
  }

  userApplyImport(
    format: ExportFormat,
    rawData: Buffer | string,
    policy: ImportConflictPolicy = 'keep_both',
    filenameHint?: string,
  ): { result: ImportResult; library: Library } {
    return this.commitUserImport(format, parseImportPayload(format, rawData, filenameHint), policy)
  }

  private commitUserImport(
    format: ExportFormat,
    parsed: ParsedImportData,
    policy: ImportConflictPolicy,
  ): { result: ImportResult; library: Library } {
    let recoveryPointId: string | undefined
    if (policy === 'overwrite') {
      const rp = this.store.createRecoveryPoint(this.lib, `匯入覆蓋前復原點 (${format})`, this.syncEngine.getConfig().provider)
      recoveryPointId = rp.id
    }
    const { nextItems, result } = applyImport(this.store, this.lib.items, parsed, policy, USER_ACTOR)
    const nextLib: Library = { ...this.lib, items: nextItems }
    this.store.save(nextLib, { actor: USER_ACTOR, summary: `匯入 ${format.toUpperCase()} (${result.importedNotes} 篇)` })
    this.lib = structuredClone(nextLib)
    this.bumpVersion()
    this.scheduleAutoSync()
    this.audit(USER_ACTOR, 'exchange.import', 'exchange', format, 'ok', undefined, importSummary(result))
    return {
      result: { ...result, ...(recoveryPointId ? { recoveryPointId } : {}) },
      library: this.userLoad(),
    }
  }

  // =========================================================================
  // Phase 4: Compound Search, Saved Searches, Templates, Backlinks, Tags, Quick Note
  // =========================================================================

  userCompoundSearch(query: string, filter: CompoundSearchFilter = {}): Hit[] {
    const res = runCompoundSearch(this.lib.items, query, filter, {
      secret: this.store.secret,
      agent: null,
    })
    return toUserHits(res)
  }

  userSavedSearchesList(): SavedSearch[] {
    return structuredClone(this.store.savedSearches)
  }

  userSavedSearchesSave(input: {
    name: string
    query: string
    filter: CompoundSearchFilter
  }): SavedSearch {
    const name = input.name?.trim()
    if (!name) throw new CoreError(422, 'INVALID_ARGUMENT', '已儲存搜尋名稱不可為空')
    const item: SavedSearch = {
      id: uid(),
      name,
      query: input.query || '',
      filter: structuredClone(input.filter || {}),
      createdAt: Date.now(),
    }
    this.store.savedSearches = [...this.store.savedSearches, item]
    this.store.save(this.lib, { actor: USER_ACTOR, summary: `儲存搜尋「${name}」`, recordHistory: false })
    this.scheduleAutoSync()
    return structuredClone(item)
  }

  userSavedSearchesDelete(id: string): void {
    this.store.savedSearches = this.store.savedSearches.filter((s) => s.id !== id)
    this.store.save(this.lib, { actor: USER_ACTOR, summary: '刪除已儲存搜尋', recordHistory: false })
    this.scheduleAutoSync()
  }

  userTemplatesList(): TemplateItem[] {
    return structuredClone(this.store.templates)
  }

  userTemplatesCreate(input: {
    name: string
    description?: string
    scope: 'note' | 'blocks'
    noteId?: string
    blockIds?: string[]
    titleTemplate?: string
    tags?: string[]
    blocks?: Block[]
    typedProperties?: TemplateItem['typedProperties']
  }): TemplateItem {
    const name = input.name?.trim()
    if (!name) throw new CoreError(422, 'INVALID_ARGUMENT', '範本名稱不可為空')
    let sourceBlocks: Block[] = []
    let titleTemplate = input.titleTemplate || ''
    let tags = input.tags ? [...input.tags] : []
    let typedProperties = structuredClone(input.typedProperties)

    if (input.noteId) {
      const src = this.lib.items.find((x) => x.id === input.noteId)
      if (!src || src.file) throw new CoreError(404, 'NOT_FOUND', '找不到來源筆記')
      if (input.scope === 'blocks' && input.blockIds?.length) {
        const idSet = new Set(input.blockIds)
        sourceBlocks = src.blocks.filter((b) => idSet.has(b.id)).map((b) => structuredClone(b))
      } else {
        sourceBlocks = src.blocks.map((b) => structuredClone(b))
        titleTemplate = titleTemplate || src.title
        tags = tags.length ? tags : [...src.tags]
        if (src.typedProperties) typedProperties = structuredClone(src.typedProperties)
      }
    } else if (input.blocks?.length) {
      sourceBlocks = input.blocks.map((b) => structuredClone(b))
    }

    const now = Date.now()
    const tpl: TemplateItem = {
      id: uid(),
      name,
      ...(input.description ? { description: input.description } : {}),
      scope: input.scope,
      ...(titleTemplate ? { titleTemplate } : {}),
      ...(tags.length ? { tags } : {}),
      ...(typedProperties ? { typedProperties } : {}),
      blocks: sourceBlocks.length ? sourceBlocks : [block('p', '')],
      createdAt: now,
      updatedAt: now,
    }
    this.store.templates = [...this.store.templates, tpl]
    this.store.save(this.lib, { actor: USER_ACTOR, summary: `建立範本「${name}」`, recordHistory: false })
    this.scheduleAutoSync()
    return structuredClone(tpl)
  }

  userTemplatesUpdate(id: string, input: TemplateEdit): TemplateItem {
    const previous = this.store.templates
    const template = previous.find((t) => t.id === id)
    if (!template) throw new CoreError(404, 'NOT_FOUND', '找不到指定範本')
    if (template.updatedAt !== input.updatedAt)
      throw new CoreError(409, 'CONFLICT', '範本已在其他視窗或裝置修改，請重新開啟後再編輯。')
    const name = input.name?.trim()
    if (!name || !Array.isArray(input.blocks))
      throw new CoreError(422, 'INVALID_ARGUMENT', '請確認範本名稱與內容')
    const next: TemplateItem = {
      ...template,
      name,
      titleTemplate: input.titleTemplate?.trim() || undefined,
      blocks: input.blocks.length ? normalize(structuredClone(input.blocks)) : [block()],
      updatedAt: Math.max(Date.now(), template.updatedAt + 1),
    }
    this.store.templates = previous.map((t) => t.id === id ? next : t)
    try {
      this.store.save(this.lib, { actor: USER_ACTOR, summary: `更新範本「${name}」`, recordHistory: false })
    } catch (error) {
      this.store.templates = previous
      throw error
    }
    this.scheduleAutoSync()
    return structuredClone(next)
  }

  userTemplatesDelete(id: string): void {
    this.store.templates = this.store.templates.filter((t) => t.id !== id)
    this.store.save(this.lib, { actor: USER_ACTOR, summary: '刪除範本', recordHistory: false })
    this.scheduleAutoSync()
  }

  private instantiateTemplateBlocks(blocks: Block[], now: Date, actor: Actor): Block[] {
    const cloneBlk = (b: Block): Block => {
      const cloned = structuredClone(b)
      cloned.id = uid()
      cloned.revision = uid()
      cloned.text = expandTemplateTokens(cloned.text || '', now)
      if (cloned.runs?.length) {
        cloned.runs = cloned.runs.map((r) => ({ ...r, text: expandTemplateTokens(r.text, now) }))
        cloned.text = runsToText(cloned.runs)
        cloned.html = runsToHtml(cloned.runs)
      } else if (cloned.html) {
        cloned.html = expandTemplateTokens(cloned.html, now)
      }
      if (cloned.type === 'date' && (!cloned.dateValue || cloned.dateValue.includes('{{'))) {
        cloned.dateValue = expandTemplateTokens(cloned.dateValue || '{{date}}', now)
      }
      if (cloned.columns) {
        cloned.columns = cloned.columns.map((col) => col.map((sub) => cloneBlk(sub)))
      }
      cloned.updatedBy = actor.name
      cloned.updatedAt = now.getTime()
      return cloned
    }
    return normalize(blocks.map(cloneBlk))
  }

  userTemplatesApply(
    id: string,
    opts: { parent?: string; targetNoteId?: string } = {},
  ): { entry: Entry; library: Library } {
    const tpl = this.store.templates.find((t) => t.id === id)
    if (!tpl) throw new CoreError(404, 'NOT_FOUND', '找不到指定範本')
    const now = new Date()
    const expandedBlocks = this.instantiateTemplateBlocks(tpl.blocks, now, USER_ACTOR)

    if (opts.targetNoteId) {
      const target = this.lib.items.find((x) => x.id === opts.targetNoteId && !x.deletedAt && !x.file)
      if (!target) throw new CoreError(404, 'NOT_FOUND', '找不到目標筆記')
      const nextBlocks = normalize([...target.blocks, ...expandedBlocks])
      const nextItems = change(this.lib.items, target.id, { blocks: nextBlocks }, USER_ACTOR)
      const nextLib: Library = { ...this.lib, items: nextItems }
      this.store.save(nextLib, { actor: USER_ACTOR, summary: `套用範本「${tpl.name}」` })
      this.lib = structuredClone(nextLib)
      this.bumpVersion()
      this.scheduleAutoSync()
      return { entry: this.lib.items.find((x) => x.id === target.id)!, library: this.userLoad() }
    }

    const title = expandTemplateTokens(tpl.titleTemplate || tpl.name, now)
    const created = entry(opts.parent || '', false, title, USER_ACTOR)
    created.tags = [...(tpl.tags || [])]
    if (tpl.typedProperties) created.typedProperties = structuredClone(tpl.typedProperties)
    created.blocks = expandedBlocks
    const nextLib: Library = {
      items: [...this.lib.items, created],
      prefs: { ...this.lib.prefs, current: created.id },
    }
    this.store.save(nextLib, { actor: USER_ACTOR, summary: `由範本「${tpl.name}」建立筆記` })
    this.lib = structuredClone(nextLib)
    this.bumpVersion()
    this.scheduleAutoSync()
    return { entry: structuredClone(created), library: this.userLoad() }
  }

  userBacklinks(noteId: string): BacklinkItem[] {
    return computeBacklinks(this.lib.items, noteId, { secret: this.store.secret, agent: null })
  }

  userMergeTags(fromTag: string, toTag: string): Library {
    const from = fromTag.trim()
    const to = toTag.trim()
    if (!from || !to) throw new CoreError(422, 'INVALID_ARGUMENT', '標籤名稱不可為空')
    const nextItems = this.lib.items.map((n) => {
      if (n.deletedAt || !n.tags.some((t) => t === from || t.startsWith(from + '/'))) return n
      const nextTags = [
        ...new Set(
          n.tags.map((t) =>
            t === from ? to : t.startsWith(from + '/') ? to + t.slice(from.length) : t,
          ),
        ),
      ]
      return { ...n, tags: nextTags, updated: Date.now(), updatedBy: USER_ACTOR.name, revision: uid() }
    })
    const nextLib: Library = { ...this.lib, items: nextItems }
    this.store.save(nextLib, { actor: USER_ACTOR, summary: `合併標籤 ${from} → ${to}` })
    this.lib = structuredClone(nextLib)
    this.bumpVersion()
    this.scheduleAutoSync()
    return this.userLoad()
  }

  userRenameTag(fromTag: string, toTag: string): Library {
    return this.userMergeTags(fromTag, toTag)
  }

  userQuickDraftLoad(): QuickNoteDraft | null {
    const draft = this.store.loadQuickDraft()
    if (draft) return { ...draft, folderId: this.liveFolderId(draft.folderId) }
    const folderId = this.liveFolderId(this.store.loadQuickFolder())
    if (!folderId) return null
    return { text: '', title: '', folderId, tags: [], mode: 'new', targetNoteId: '', assets: [], updatedAt: 0 }
  }

  /** 資料夾已刪除或不存在時退回根目錄 */
  private liveFolderId(id: string): string {
    return this.lib.items.some((x) => x.id === id && x.folder && !x.deletedAt) ? id : ''
  }

  userQuickDraftSave(draft: QuickNoteDraft): void {
    this.store.saveQuickDraft({ ...draft, updatedAt: Date.now() })
  }

  userQuickDraftClear(): void {
    this.store.clearQuickDraft()
  }

  userQuickCommit(draft: QuickNoteDraft): { entry: Entry; library: Library } {
    const newBlocks: Block[] = []
    const textLines = (draft.text || '').replace(/\r\n/g, '\n').split('\n').filter((l) => l.length > 0)
    for (const line of textLines) newBlocks.push(block('p', line))
    for (const item of draft.assets || []) {
      const b = block(item.kind, '')
      b.asset = item.asset
      newBlocks.push(b)
    }
    if (!newBlocks.length) throw new CoreError(422, 'INVALID_ARGUMENT', '快速記事內容不可為空')

    let targetEntry: Entry
    let nextItems: Entry[]
    if (draft.mode === 'append' && draft.targetNoteId) {
      const target = this.lib.items.find((x) => x.id === draft.targetNoteId && !x.deletedAt && !x.file)
      if (!target) throw new CoreError(404, 'NOT_FOUND', '找不到要追加的目標筆記')
      const mergedTags = [...new Set([...target.tags, ...(draft.tags || [])])]
      nextItems = change(
        this.lib.items,
        target.id,
        { blocks: normalize([...target.blocks, ...newBlocks]), tags: mergedTags },
        USER_ACTOR,
      )
      targetEntry = nextItems.find((x) => x.id === target.id)!
    } else {
      const created = entry(draft.folderId || '', false, (draft.title || '').trim(), USER_ACTOR)
      created.tags = [...new Set((draft.tags || []).map((t) => t.trim()).filter(Boolean))]
      created.blocks = normalize(newBlocks)
      nextItems = [...this.lib.items, created]
      targetEntry = created
    }

    const nextLib: Library = {
      items: nextItems,
      prefs: { ...this.lib.prefs, current: targetEntry.id },
    }
    this.store.save(nextLib, { actor: USER_ACTOR, summary: '快速記事儲存' })
    if (draft.mode !== 'append') this.store.saveQuickFolder(draft.folderId || '')
    this.store.clearQuickDraft()
    this.lib = structuredClone(nextLib)
    this.bumpVersion()
    this.scheduleAutoSync()
    return { entry: structuredClone(targetEntry), library: this.userLoad() }
  }

  // =========================================================================
  // Agent Authentication & Audit Helpers
  // =========================================================================

  authenticate(bearerToken: string | undefined): AgentConfig {
    if (!bearerToken) {
      this.notify('unauthorized', '未授權存取嘗試', '收到缺少憑證的 API 請求。')
      throw new CoreError(401, 'UNAUTHORIZED', '缺少有效的 Bearer 憑證', false)
    }
    const hashed = hashToken(bearerToken)
    const agent = this.agents.find((a) => a.tokenHash === hashed)
    if (!agent) {
      this.notify('unauthorized', '無效憑證嘗試', '收到無效的 Agent 憑證請求。')
      throw new CoreError(401, 'UNAUTHORIZED', '無效的 Agent 憑證', false)
    }
    if (agent.revokedAt) {
      this.audit(actorOf(agent), 'auth', 'system', agent.id, 'denied', undefined, '已撤銷憑證嘗試存取', 'REVOKED')
      this.notify('unauthorized', '已撤銷憑證嘗試存取', `${agent.name} 使用已撤銷的憑證。`, agent.name)
      throw new CoreError(401, 'TOKEN_REVOKED', '此 Agent 憑證已被撤銷', false)
    }
    if (agent.expiresAt && Date.now() > agent.expiresAt) {
      this.audit(actorOf(agent), 'auth', 'system', agent.id, 'denied', undefined, '已過期憑證嘗試存取', 'EXPIRED')
      throw new CoreError(401, 'TOKEN_EXPIRED', '此 Agent 憑證已過期', false)
    }
    return agent
  }

  private audit(
    actor: Actor,
    action: string,
    resourceType: AuditEntry['resourceType'],
    resourceId: string,
    outcome: AuditOutcome,
    batchId?: string,
    summary = action,
    code?: string,
  ) {
    const rec: AuditEntry = {
      id: uid(),
      at: Date.now(),
      actor,
      action,
      resourceType,
      resourceId,
      outcome,
      ...(batchId ? { batchId } : {}),
      ...(code ? { code } : {}),
      summary,
    }
    this.store.appendAudit(rec)
  }

  private notify(
    kind: NotificationKind,
    title: string,
    message: string,
    actorName?: string,
    batchId?: string,
  ) {
    const item: NotificationItem = {
      id: uid(),
      at: Date.now(),
      kind,
      title,
      message,
      ...(actorName ? { actorName } : {}),
      ...(batchId ? { batchId } : {}),
      read: false,
    }
    this.notifications = [item, ...this.notifications].slice(0, 200)
    this.store.saveNotifications(this.notifications)
  }

  private deny(
    agent: AgentConfig,
    action: string,
    resourceType: AuditEntry['resourceType'],
    resourceId: string,
    status: number,
    code: string,
    message: string,
    hint?: string,
  ): never {
    this.audit(actorOf(agent), action, resourceType, resourceId, 'denied', undefined, message, code)
    if (status === 403) {
      this.notify('unauthorized', '未授權操作遭拒', `${agent.name} 嘗試執行 ${action} 遭拒絕。`, agent.name)
    }
    throw new CoreError(status, code, message, false, hint)
  }

  private checkIdempotency(
    agent: AgentConfig,
    key: string | undefined,
    payload: unknown,
  ): { status: number; body: unknown } | null {
    if (!key) return null
    const k = `${agent.id}|${key}`
    const hit = this.idempotency[k]
    if (!hit) return null
    const reqHash = hashPayload(payload)
    if (hit.requestHash !== reqHash) {
      throw new CoreError(
        409,
        'IDEMPOTENCY_CONFLICT',
        '相同的 Idempotency-Key 搭配了不同的請求內容',
        false,
      )
    }
    return { status: hit.status, body: hit.body }
  }

  private recordIdempotency(
    agent: AgentConfig,
    key: string | undefined,
    payload: unknown,
    status: number,
    body: unknown,
  ) {
    if (!key) return
    const k = `${agent.id}|${key}`
    this.idempotency[k] = {
      requestHash: hashPayload(payload),
      status,
      body,
      at: Date.now(),
    }
    this.store.saveIdempotency(this.idempotency)
  }

  private requireVisibleNote(
    agent: AgentConfig,
    noteId: string,
    action: string,
    opts: { allowFolder?: boolean; allowTrash?: boolean } = {},
  ): Entry {
    const n = this.lib.items.find((x) => x.id === noteId)
    if (!n || (!opts.allowFolder && n.folder) || !canAgentSeeEntry(agent, this.lib.items, n, opts)) {
      this.audit(actorOf(agent), action, opts.allowFolder ? 'folder' : 'note', noteId, 'denied', undefined, '目標不存在或無權存取', 'NOT_FOUND')
      throw new CoreError(404, 'NOT_FOUND', '找不到指定的資源', false)
    }
    return n
  }

  /** 區塊操作只適用於筆記。 */
  private assertIsNote(n: Entry) {
    if (n.file) throw new CoreError(422, 'NOT_A_NOTE', '此項目是檔案，沒有區塊內容')
  }

  private requireNoteParent(agent: AgentConfig, parentId: string, action: string) {
    if (this.requireVisibleNote(agent, parentId, action, { allowFolder: true }).file) {
      throw new CoreError(422, 'INVALID_ARGUMENT', '檔案不能容納其他項目')
    }
  }

  private requireUsableAsset(agent: AgentConfig, assetId: string): Asset {
    if (!canAgentUseAsset(agent, this.lib.items, assetId) || !this.store.hasAssetFile(assetId)) {
      this.audit(actorOf(agent), 'asset.use', 'asset', assetId, 'denied', undefined, '附件不存在或無權使用', 'NOT_FOUND')
      throw new CoreError(404, 'NOT_FOUND', '找不到指定的附件，請先上傳')
    }
    const { hash, name, mime, size } = this.store.getAssetMeta(assetId)!
    return { hash, name, mime, size }
  }

  private assertCanEditNote(agent: AgentConfig, note: Entry, action: string) {
    if (this.syncEngine.getConflicts().some((c) => c.noteId === note.id)) {
      this.deny(agent, action, 'note', note.id, 409, 'SYNC_CONFLICT', '筆記目前有未解決的同步衝突，請先於桌面端解決衝突')
    }
    if (note.locked) {
      this.deny(agent, action, 'note', note.id, 403, 'NOTE_LOCKED', '筆記已鎖定，Agent 無法修改或解鎖')
    }
    if (note.deletedAt) {
      this.deny(agent, action, 'note', note.id, 403, 'NOTE_IN_TRASH', '無法編輯垃圾桶中的筆記')
    }
    const isOwn = note.createdBy === agent.name
    if (!agent.permissions.editAny && !(agent.permissions.editOwn && isOwn)) {
      this.deny(agent, action, 'note', note.id, 403, 'FORBIDDEN', '無權修改此筆記')
    }
    if (note.private && !agent.permissions.editPrivate) {
      this.deny(agent, action, 'note', note.id, 403, 'FORBIDDEN', '無權修改私密筆記')
    }
  }

  // =========================================================================
  // Agent Read Operations
  // =========================================================================

  agentCapabilities(agent: AgentConfig) {
    const p = agent.permissions
    const actions: string[] = []
    if (p.read) actions.push('capabilities', 'search', 'read_note', 'read_block', 'list_folders', 'list_tags', 'read_asset', 'export')
    if (p.createNote) actions.push('create_note', 'create_file', 'upload_asset', 'import')
    if (p.editOwn || p.editAny) actions.push('replace_file', 'edit_block', 'update_note', 'apply_operations', 'batch')
    if (p.manageTags) actions.push('manage_tags')
    if (p.manageFolders) actions.push('manage_folders')
    if (p.trash) actions.push('delete_note', 'delete_folder')
    if (p.readHistory) actions.push('read_history')
    if (p.createPrivate) actions.push('create_private')
    if (p.markPrivate) actions.push('mark_private')
    if (p.readPrivate) actions.push('read_private')
    if (p.editPrivate) actions.push('edit_private')
    if (p.unsetPrivate) actions.push('unset_private')
    if (p.deletePrivate) actions.push('delete_private')

    return {
      version: '0.5.0',
      apiVersion: 'v1',
      formats: ['json', 'markdown', 'text', 'outline'],
      exchangeFormats: ['markdown', 'json', 'zip'],
      blockTypes: [
        'p', 'h1', 'h2', 'h3', 'bullet', 'number', 'check', 'quote', 'line', 'code',
        'url', 'table', 'link', 'embed', 'image', 'audio', 'video', 'pdf', 'file',
        'date', 'location', 'columns',
      ],
      bulkConfirmationThreshold: BULK_THRESHOLD,
      actions,
      agent: {
        id: agent.id,
        name: agent.name,
        role: agent.role,
        permissions: agent.permissions,
        allowedFolders: agent.allowedFolders,
        deniedFoldersCount: agent.deniedFolders.length,
        expiresAt: agent.expiresAt,
      },
    }
  }

  agentListFolders(agent: AgentConfig) {
    if (!agent.permissions.read) this.deny(agent, 'folder.list', 'folder', '', 403, 'FORBIDDEN', '無讀取權限')
    const visible = sorted(
      this.lib.items.filter((x) => x.folder && canAgentSeeEntry(agent, this.lib.items, x, { allowTrash: false })),
    )
    return visible.map((f) => ({
      id: f.id,
      title: f.title,
      parent: f.parent,
      pinned: f.pinned,
      private: Boolean(f.private),
      revision: f.revision,
      noteCount: this.lib.items.filter(
        (n) => !n.folder && n.parent === f.id && canAgentSeeEntry(agent, this.lib.items, n, { allowTrash: false }),
      ).length,
    }))
  }

  agentListTags(agent: AgentConfig) {
    if (!agent.permissions.read) this.deny(agent, 'tag.list', 'tag', '', 403, 'FORBIDDEN', '無讀取權限')
    const counts = new Map<string, number>()
    for (const n of this.lib.items) {
      if (n.folder || !canAgentSeeEntry(agent, this.lib.items, n, { allowTrash: false })) continue
      for (const t of n.tags) counts.set(t, (counts.get(t) || 0) + 1)
    }
    return [...counts.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, count]) => ({ id: name, name, count }))
  }

  agentListNotes(
    agent: AgentConfig,
    opts: { folderId?: string; tag?: string; archived?: boolean; includeTrash?: boolean; limit?: number; cursor?: string } = {},
  ) {
    if (!agent.permissions.read) this.deny(agent, 'note.list', 'note', '', 403, 'FORBIDDEN', '無讀取權限')
    const allowTrash = Boolean(opts.includeTrash && agent.permissions.readTrash)
    let visible = sorted(
      this.lib.items.filter((n) => {
        if (n.folder) return false
        if (!canAgentSeeEntry(agent, this.lib.items, n, { allowTrash })) return false
        if (opts.folderId !== undefined && n.parent !== opts.folderId) return false
        if (opts.tag && !n.tags.includes(opts.tag)) return false
        if (opts.archived !== undefined && Boolean(n.archived) !== opts.archived) return false
        return true
      }),
    )
    const offset = opts.cursor ? Math.max(0, parseInt(opts.cursor, 10) || 0) : 0
    const limit = Math.min(100, Math.max(1, opts.limit ?? 50))
    const slice = visible.slice(offset, offset + limit)
    const nextCursor = offset + limit < visible.length ? String(offset + limit) : null
    return {
      total: visible.length,
      nextCursor,
      items: slice.map((n) => projectNoteForAgent(this.store.secret, agent, this.lib.items, n)),
    }
  }

  agentSearch(
    agent: AgentConfig,
    input: {
      query?: string
      filter?: CompoundSearchFilter
      fields?: string[]
      sort?: 'updated' | 'created' | 'title'
      limit?: number
      cursor?: string
    },
  ) {
    if (!agent.permissions.read) this.deny(agent, 'search', 'search', '', 403, 'FORBIDDEN', '無讀取權限')
    const filter: CompoundSearchFilter = {
      ...(input.filter || {}),
      includeTrash: Boolean(input.filter?.includeTrash && agent.permissions.readTrash),
    }

    // CRITICAL (A05 & A18): runCompoundSearch projects FIRST for Agent so private text,
    // private table cells, and private image OCR/audio transcripts can NEVER match!
    const rawHits = runCompoundSearch(this.lib.items, input.query || '', filter, {
      secret: this.store.secret,
      agent,
    })

    const byId = new Map(this.lib.items.map((x) => [x.id, x]))
    const matched = rawHits.map((r) => {
      const note = byId.get(r.noteId)!
      return {
        noteId: r.noteId,
        title: r.title,
        revision: note.revision,
        parent: note.parent,
        tags: r.tags,
        archived: Boolean(note.archived),
        locked: Boolean(note.locked),
        updated: note.updated,
        created: note.created,
        matchSource: r.matchSource,
        matches: [{ blockId: r.blockId, snippet: r.snippet }],
      }
    })

    if (input.sort === 'created') matched.sort((a, b) => b.created - a.created)
    else if (input.sort === 'title') matched.sort((a, b) => a.title.localeCompare(b.title))
    else matched.sort((a, b) => b.updated - a.updated)

    const offset = input.cursor ? Math.max(0, parseInt(input.cursor, 10) || 0) : 0
    const limit = Math.min(100, Math.max(1, input.limit ?? 20))
    const slice = matched.slice(offset, offset + limit)
    const nextCursor = offset + limit < matched.length ? String(offset + limit) : null
    return { total: matched.length, nextCursor, items: slice }
  }

  agentReadNote(agent: AgentConfig, noteId: string, format: NoteFormat = 'json') {
    const n = this.requireVisibleNote(agent, noteId, 'note.read', { allowTrash: agent.permissions.readTrash })
    const projected = projectNoteForAgent(this.store.secret, agent, this.lib.items, n)
    return {
      format,
      revision: projected.revision,
      content: renderProjectedNote(projected, format),
    }
  }

  agentListBlocks(agent: AgentConfig, noteId: string): { noteId: string; revision: string; blocks: ProjectedBlock[] } {
    const n = this.requireVisibleNote(agent, noteId, 'block.list', { allowTrash: agent.permissions.readTrash })
    const projected = projectNoteForAgent(this.store.secret, agent, this.lib.items, n)
    return { noteId: n.id, revision: n.revision, blocks: projected.blocks }
  }

  agentReadBlock(agent: AgentConfig, noteId: string, blockId: string): ProjectedBlock {
    const n = this.requireVisibleNote(agent, noteId, 'block.read', { allowTrash: agent.permissions.readTrash })
    const b = n.blocks.find((x) => x.id === blockId)
    if (!b) throw new CoreError(404, 'NOT_FOUND', '找不到指定的區塊')
    return projectBlockForAgent(this.store.secret, agent, this.lib.items, n, b)
  }

  agentReadAssetMeta(agent: AgentConfig, assetId: string) {
    if (!canAgentSeeAsset(agent, this.lib.items, assetId)) {
      this.audit(actorOf(agent), 'asset.read', 'asset', assetId, 'denied', undefined, '附件不可見或為私密', 'NOT_FOUND')
      throw new CoreError(404, 'NOT_FOUND', '找不到指定的附件')
    }
    for (const n of this.lib.items) {
      if (n.folder || !canAgentSeeEntry(agent, this.lib.items, n)) continue
      if (n.file?.hash === assetId) {
        return { id: assetId, name: n.file.name, mime: n.file.mime, size: n.file.size }
      }
      for (const b of n.blocks) {
        if (b.asset?.hash === assetId && (!b.private || agent.permissions.readPrivate)) {
          return { id: b.asset.hash, name: b.asset.name, mime: b.asset.mime }
        }
      }
    }
    throw new CoreError(404, 'NOT_FOUND', '找不到指定的附件')
  }

  /** 回傳原檔路徑，由 HTTP 層串流送出。 */
  agentReadAssetContent(agent: AgentConfig, assetId: string): { mime: string; name: string; path: string } {
    const meta = this.agentReadAssetMeta(agent, assetId)
    if (!this.store.hasAssetFile(assetId)) {
      const holder = this.store.assetsMeta[assetId]?.holder
      throw new CoreError(
        409,
        'ASSET_NOT_LOCAL',
        holder ? `原檔僅在「${holder.name}」` : '原檔不在這台裝置，請先在桌面版下載',
      )
    }
    return { mime: meta.mime, name: meta.name, path: this.store.asset(assetId) }
  }

  agentListRevisions(agent: AgentConfig, noteId: string) {
    if (!agent.permissions.readHistory) {
      this.deny(agent, 'revision.list', 'note', noteId, 403, 'FORBIDDEN', '無權讀取版本歷史')
    }
    const n = this.requireVisibleNote(agent, noteId, 'revision.list')
    const revs = this.store.loadRevisions(noteId).reverse()
    return revs.map((r) => {
      const p = projectRevisionForAgent(this.store.secret, agent, this.lib.items, n, r)
      return {
        revision: p.revision,
        parentRevision: p.parentRevision,
        at: p.at,
        actor: p.actor,
        batchId: p.batchId,
        summary: p.summary,
      }
    })
  }

  agentReadRevision(agent: AgentConfig, noteId: string, revision: string) {
    if (!agent.permissions.readHistory) {
      this.deny(agent, 'revision.read', 'note', noteId, 403, 'FORBIDDEN', '無權讀取版本歷史')
    }
    const n = this.requireVisibleNote(agent, noteId, 'revision.read')
    const rev = this.store.loadRevisions(noteId).find((r) => r.revision === revision)
    if (!rev) throw new CoreError(404, 'NOT_FOUND', '找不到指定版本')
    return projectRevisionForAgent(this.store.secret, agent, this.lib.items, n, rev)
  }

  // =========================================================================
  // Agent Write Operations
  // =========================================================================

  private buildBlocksFromInput(agent: AgentConfig, inputs: InputBlock[]): Block[] {
    const out: Block[] = []
    for (const item of inputs) {
      const kind: Kind = item.type || 'p'
      const wantsPrivateBlock = Boolean(item.private)
      const wantsPrivateRun = Boolean(item.runs?.some((r) => r.private || r.privateId))
      if ((wantsPrivateBlock || wantsPrivateRun) && !agent.permissions.createPrivate) {
        this.deny(agent, 'block.create_private', 'block', '', 403, 'FORBIDDEN', '無權建立私密內容')
      }
      const b = block(kind)
      b.depth = item.depth ?? 0
      if (kind === 'check') b.checked = Boolean(item.checked)
      if (wantsPrivateBlock) b.private = true
      if (item.cells) b.cells = item.cells
      if (item.privateCells) {
        if (!agent.permissions.createPrivate) {
          this.deny(agent, 'block.create_private', 'block', '', 403, 'FORBIDDEN', '無權建立私密表格儲存格')
        }
        b.privateCells = { ...item.privateCells }
      }
      if (item.tableMeta) b.tableMeta = structuredClone(item.tableMeta)
      if (item.imageMeta) b.imageMeta = structuredClone(item.imageMeta)
      if (item.ocrText !== undefined) b.ocrText = String(item.ocrText)
      if (item.transcript !== undefined) b.transcript = String(item.transcript)
      if (item.dateValue !== undefined) b.dateValue = String(item.dateValue)
      if (item.location) b.location = structuredClone(item.location)
      if (item.target) b.target = item.target
      if (item.targetBlockId) b.targetBlockId = item.targetBlockId
      if (kind === 'embed') {
        const source = this.lib.items.find((x) => x.id === item.target)
        if (source?.file && canAgentSeeEntry(agent, this.lib.items, source)) b.targetFile = true
      }
      if (kind === 'columns' && Array.isArray(item.columns)) {
        b.columns = item.columns.map((col) => this.buildBlocksFromInput(agent, col))
      }
      if (item.assetId) {
        this.store.asset(item.assetId)
        if (!canAgentUseAsset(agent, this.lib.items, item.assetId)) {
          throw new CoreError(404, 'NOT_FOUND', '找不到指定的附件')
        }
        const storedMeta = this.store.getAssetMeta(item.assetId)
        b.asset = {
          hash: item.assetId,
          name: item.assetName || storedMeta?.name || item.assetId.slice(0, 12),
          mime:
            storedMeta?.mime ||
            (kind === 'image'
              ? 'image/png'
              : kind === 'audio'
                ? 'audio/webm'
                : kind === 'video'
                  ? 'video/mp4'
                  : kind === 'pdf'
                    ? 'application/pdf'
                    : 'application/octet-stream'),
        }
      }
      if (item.runs && item.runs.length > 0) {
        const runs: Run[] = item.runs.map((r) => ({
          text: String(r.text ?? ''),
          ...(r.private || r.privateId ? { privateId: r.privateId || 's_' + uid().slice(0, 8) } : {}),
          ...(r.marks?.length ? { marks: r.marks } : {}),
        }))
        b.runs = runs
        b.text = runsToText(runs)
        b.html = runsToHtml(runs)
      } else if (item.text !== undefined) {
        b.text = String(item.text)
        b.runs = b.text ? [{ text: b.text }] : []
      }
      b.updatedBy = agent.name
      b.updatedAt = Date.now()
      out.push(b)
    }
    return normalize(out)
  }

  agentCreateFolder(
    agent: AgentConfig,
    input: { title: string; parent?: string; private?: boolean },
    idempotencyKey?: string,
  ) {
    const cached = this.checkIdempotency(agent, idempotencyKey, { op: 'create_folder', input })
    if (cached) return cached.body
    if (!agent.permissions.manageFolders) {
      this.deny(agent, 'folder.create', 'folder', '', 403, 'FORBIDDEN', '無權管理資料夾')
    }
    if (!input.title?.trim()) throw new CoreError(422, 'INVALID_ARGUMENT', '資料夾名稱不可為空')
    if (input.private && !agent.permissions.createPrivate) {
      this.deny(agent, 'folder.create_private', 'folder', '', 403, 'FORBIDDEN', '無權建立私密資料夾')
    }
    const parentId = input.parent || ''
    if (parentId) {
      const parent = this.requireVisibleNote(agent, parentId, 'folder.create', { allowFolder: true })
      if (!parent.folder) throw new CoreError(422, 'INVALID_ARGUMENT', '資料夾父項必須是資料夾')
    } else if (agent.allowedFolders.length > 0) {
      this.deny(agent, 'folder.create', 'folder', '', 403, 'FORBIDDEN', '無權在根目錄建立資料夾')
    }
    const f = entry(parentId, true, input.title.trim(), actorOf(agent))
    f.private = Boolean(input.private)
    const nextLib: Library = { ...this.lib, items: [...this.lib.items, f] }
    this.store.save(nextLib, { actor: actorOf(agent), summary: '建立資料夾' })
    this.lib = nextLib
    this.audit(actorOf(agent), 'folder.create', 'folder', f.id, 'ok', undefined, '建立資料夾')
    const result = {
      id: f.id,
      title: f.private && !agent.permissions.readPrivate ? '[PRIVATE]' : f.title,
      parent: f.parent,
      private: Boolean(f.private),
      revision: f.revision,
    }
    this.recordIdempotency(agent, idempotencyKey, { op: 'create_folder', input }, 201, result)
    return result
  }

  agentUpdateFolder(
    agent: AgentConfig,
    folderId: string,
    input: { title?: string; parent?: string; pinned?: boolean },
    ifMatch?: string,
  ) {
    if (!agent.permissions.manageFolders) {
      this.deny(agent, 'folder.update', 'folder', folderId, 403, 'FORBIDDEN', '無權管理資料夾')
    }
    const f = this.requireVisibleNote(agent, folderId, 'folder.update', { allowFolder: true })
    if (!f.folder) throw new CoreError(404, 'NOT_FOUND', '找不到資料夾')
    if (ifMatch && ifMatch !== f.revision) {
      throw new CoreError(412, 'PRECONDITION_FAILED', '資料夾版本已過期，請重新讀取', true)
    }
    if (input.parent !== undefined && !canMove(this.lib.items, f, input.parent)) {
      throw new CoreError(409, 'CONFLICT', '無法移動資料夾至指定位置（可能造成循環）')
    }
    const nextItems = change(
      this.lib.items,
      f.id,
      {
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        ...(input.parent !== undefined ? { parent: input.parent } : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      },
      actorOf(agent),
    )
    const nextLib = { ...this.lib, items: nextItems }
    this.store.save(nextLib, { actor: actorOf(agent), summary: '更新資料夾' })
    this.lib = nextLib
    const updated = this.lib.items.find((x) => x.id === f.id)!
    this.audit(actorOf(agent), 'folder.update', 'folder', f.id, 'ok', undefined, '更新資料夾')
    return { id: updated.id, title: updated.title, parent: updated.parent, revision: updated.revision }
  }

  agentDeleteFolder(agent: AgentConfig, folderId: string) {
    if (!agent.permissions.manageFolders || !agent.permissions.trash) {
      this.deny(agent, 'folder.delete', 'folder', folderId, 403, 'FORBIDDEN', '無權刪除資料夾')
    }
    const f = this.requireVisibleNote(agent, folderId, 'folder.delete', { allowFolder: true })
    if (!f.folder) throw new CoreError(404, 'NOT_FOUND', '找不到資料夾')
    // Ensure no locked or invisible private descendants would be destroyed!
    const descendants = below(this.lib.items, f.id)
    for (const item of this.lib.items) {
      if (!descendants.has(item.id) || item.deletedAt) continue
      if (item.locked) {
        this.deny(agent, 'folder.delete', 'folder', folderId, 403, 'NOTE_LOCKED', '資料夾內含已鎖定筆記，無法刪除')
      }
      if ((item.private || item.blocks.some((b) => b.private || b.runs?.some((r) => r.privateId))) && !agent.permissions.deletePrivate) {
        this.deny(agent, 'folder.delete', 'folder', folderId, 403, 'FORBIDDEN', '資料夾內含受保護的私密內容，無權刪除')
      }
    }
    const nextItems = trash(this.lib.items, f.id, Date.now(), actorOf(agent))
    const nextLib = { ...this.lib, items: nextItems }
    this.store.save(nextLib, { actor: actorOf(agent), summary: '移資料夾至垃圾桶' })
    this.lib = nextLib
    this.audit(actorOf(agent), 'folder.delete', 'folder', f.id, 'ok', undefined, '移資料夾至垃圾桶')
    return { id: f.id, deleted: true }
  }

  agentManageTag(
    agent: AgentConfig,
    action: 'rename' | 'delete',
    tagName: string,
    newName?: string,
  ) {
    if (!agent.permissions.manageTags) {
      this.deny(agent, `tag.${action}`, 'tag', tagName, 403, 'FORBIDDEN', '無權管理標籤')
    }
    let affected = 0
    const nextItems = this.lib.items.map((n) => {
      if (n.folder || n.deletedAt || !n.tags.includes(tagName)) return n
      if (!canAgentSeeEntry(agent, this.lib.items, n) || n.locked) return n
      affected++
      const nextTags =
        action === 'delete'
          ? n.tags.filter((t) => t !== tagName)
          : [...new Set(n.tags.map((t) => (t === tagName ? newName!.trim() : t)))]
      return { ...n, tags: nextTags, updated: Date.now(), updatedBy: agent.name, revision: uid() }
    })
    const nextLib = { ...this.lib, items: nextItems }
    this.store.save(nextLib, { actor: actorOf(agent), summary: `標籤操作 ${action}` })
    this.lib = nextLib
    this.audit(actorOf(agent), `tag.${action}`, 'tag', tagName, 'ok', undefined, `影響 ${affected} 篇筆記`)
    return { tag: tagName, affected }
  }

  private assertCanUpload(agent: AgentConfig) {
    if (!agent.permissions.createNote && !agent.permissions.editAny && !agent.permissions.editOwn) {
      this.deny(agent, 'asset.upload', 'asset', '', 403, 'FORBIDDEN', '無權上傳附件')
    }
  }

  agentUploadAsset(agent: AgentConfig, name: string, data: Uint8Array) {
    this.assertCanUpload(agent)
    return this.uploaded(agent, this.store.add(name, data))
  }

  async agentUploadAssetStream(agent: AgentConfig, name: string, source: Readable, size?: number) {
    this.assertCanUpload(agent)
    return this.uploaded(agent, await this.userAddAssetStream(name, source, size))
  }

  private uploaded(agent: AgentConfig, a: Asset) {
    this.audit(actorOf(agent), 'asset.upload', 'asset', a.hash, 'ok', undefined, '上傳附件')
    return { id: a.hash, name: a.name, mime: a.mime }
  }

  /** 將已上傳的內容放成獨立檔案。權限與建立筆記相同。 */
  agentCreateFile(
    agent: AgentConfig,
    input: {
      assetId?: string
      name?: string
      title?: string
      description?: string
      parent?: string
      tags?: string[]
      private?: boolean
    },
    idempotencyKey?: string,
  ) {
    const payload = { op: 'create_file', input }
    const cached = this.checkIdempotency(agent, idempotencyKey, payload)
    if (cached) return cached.body
    if (!agent.permissions.createNote) this.deny(agent, 'file.create', 'note', '', 403, 'FORBIDDEN', '無權放入檔案')
    if (input.private && !agent.permissions.createPrivate) {
      this.deny(agent, 'file.create_private', 'note', '', 403, 'FORBIDDEN', '無權建立私密檔案')
    }
    const parent = input.parent || ''
    if (parent) {
      const folder = this.requireVisibleNote(agent, parent, 'file.create', { allowFolder: true })
      if (!folder.folder) throw new CoreError(422, 'INVALID_ARGUMENT', '檔案只能放在資料夾或根目錄')
    } else if (agent.allowedFolders.length > 0) {
      this.deny(agent, 'file.create', 'note', '', 403, 'FORBIDDEN', '此 Agent 只能在授權資料夾內放入檔案')
    }
    const asset = this.requireUsableAsset(agent, String(input.assetId || ''))
    if (input.name) asset.name = safeFileName(String(input.name))
    const { items, added } = addFiles(this.lib.items, parent, [asset], actorOf(agent))
    const n = added[0]
    if (!n) throw new CoreError(409, 'DUPLICATE_FILE', '此位置已有內容相同的檔案')
    if (input.title?.trim()) n.title = input.title.trim()
    if (input.description) n.description = String(input.description)
    if (Array.isArray(input.tags)) n.tags = [...new Set(input.tags.map((t) => String(t).trim()).filter(Boolean))]
    n.private = Boolean(input.private)
    return this.commitFile(agent, items, 'create_note', null, n, '放入檔案', 201, idempotencyKey, payload)
  }

  agentReplaceFile(
    agent: AgentConfig,
    fileId: string,
    input: { assetId?: string; name?: string },
    ifMatch?: string,
    idempotencyKey?: string,
  ) {
    const payload = { op: 'replace_file', fileId, input, ifMatch }
    const cached = this.checkIdempotency(agent, idempotencyKey, payload)
    if (cached) return cached.body
    const n = this.requireVisibleNote(agent, fileId, 'file.replace')
    if (!n.file) throw new CoreError(422, 'NOT_A_FILE', '此項目不是檔案')
    this.assertCanEditNote(agent, n, 'file.replace')
    if (ifMatch && ifMatch !== n.revision) {
      throw new CoreError(412, 'PRECONDITION_FAILED', '檔案修訂版本已過期，請重新讀取後再修改', true)
    }
    const asset = this.requireUsableAsset(agent, String(input.assetId || ''))
    if (input.name) asset.name = safeFileName(String(input.name))
    const items = change(this.lib.items, n.id, replacedFile(n, asset), actorOf(agent))
    const after = items.find((x) => x.id === n.id)!
    return this.commitFile(agent, items, 'update_note', n, after, '取代檔案內容', 200, idempotencyKey, payload)
  }

  private commitFile(
    agent: AgentConfig,
    items: Entry[],
    op: 'create_note' | 'update_note',
    before: Entry | null,
    after: Entry,
    summary: string,
    status: number,
    idempotencyKey: string | undefined,
    payload: unknown,
  ) {
    const batchId = uid()
    const nextLib = { ...this.lib, items }
    this.store.save(nextLib, { actor: actorOf(agent), summary, batchId })
    this.lib = nextLib
    this.bumpVersion()
    this.scheduleAutoSync()
    this.recordSingleBatch(agent, batchId, op, after.id, before && structuredClone(before), after)
    this.audit(actorOf(agent), before ? 'file.replace' : 'file.create', 'note', after.id, 'ok', batchId, summary)
    const result = {
      batchId,
      revision: after.revision,
      file:
        after.private && !agent.permissions.readPrivate
          ? { id: after.id, revision: after.revision, private: true }
          : projectNoteForAgent(this.store.secret, agent, this.lib.items, after),
    }
    this.recordIdempotency(agent, idempotencyKey, payload, status, result)
    return result
  }

  agentCreateNote(
    agent: AgentConfig,
    input: {
      title?: string
      parent?: string
      tags?: string[]
      blocks?: InputBlock[]
      private?: boolean
      properties?: Record<string, string>
    },
    idempotencyKey?: string,
  ) {
    const cached = this.checkIdempotency(agent, idempotencyKey, { op: 'create_note', input })
    if (cached) return cached.body

    if (!agent.permissions.createNote) {
      this.deny(agent, 'note.create', 'note', '', 403, 'FORBIDDEN', '無權建立筆記')
    }
    if (input.private && !agent.permissions.createPrivate) {
      this.deny(agent, 'note.create_private', 'note', '', 403, 'FORBIDDEN', '無權建立私密筆記')
    }
    const parentId = input.parent || ''
    if (parentId) {
      this.requireNoteParent(agent, parentId, 'note.create')
    } else if (agent.allowedFolders.length > 0) {
      this.deny(agent, 'note.create', 'note', '', 403, 'FORBIDDEN', '此 Agent 只能在授權資料夾內建立筆記')
    }

    const n = entry(parentId, false, input.title ?? '', actorOf(agent))
    n.private = Boolean(input.private)
    n.tags = Array.isArray(input.tags) ? [...new Set(input.tags.map((t) => String(t).trim()).filter(Boolean))] : []
    if (input.properties) n.properties = { ...input.properties }
    if (input.blocks && input.blocks.length > 0) {
      n.blocks = this.buildBlocksFromInput(agent, input.blocks)
    }

    const batchId = uid()
    const nextLib: Library = { ...this.lib, items: [...this.lib.items, n] }
    this.store.save(nextLib, { actor: actorOf(agent), summary: '建立筆記', batchId })
    this.lib = nextLib

    const batch: BatchRecord = {
      id: batchId,
      at: Date.now(),
      actor: actorOf(agent),
      mode: 'single',
      status: 'committed',
      operations: [{ op: 'create_note', noteId: n.id, payload: {} }],
      items: [
        {
          index: 0,
          op: 'create_note',
          noteId: n.id,
          ok: true,
          before: null,
          after: structuredClone(n),
          beforeRevision: null,
          afterRevision: n.revision,
        },
      ],
      snapshotRevisions: { [n.id]: null },
      requiresConfirmation: false,
    }
    this.recordBatch(batch)
    this.audit(actorOf(agent), 'note.create', 'note', n.id, 'ok', batchId, '建立筆記')

    // CRITICAL (A08): If agent lacks readPrivate, NEVER echo private plaintext back!
    const responseNote =
      n.private && !agent.permissions.readPrivate
        ? {
            id: n.id,
            revision: n.revision,
            private: true,
            created: n.created,
            message: '私密筆記已建立（無讀取權限，不回顯原文）',
          }
        : projectNoteForAgent(this.store.secret, agent, this.lib.items, n)

    const result = { batchId, revision: n.revision, note: responseNote }
    this.recordIdempotency(agent, idempotencyKey, { op: 'create_note', input }, 201, result)
    return result
  }

  agentUpdateNote(
    agent: AgentConfig,
    noteId: string,
    input: {
      title?: string
      description?: string
      parent?: string
      tags?: string[]
      fav?: boolean
      pinned?: boolean
      archived?: boolean
      private?: boolean
      locked?: boolean
      properties?: Record<string, string>
    },
    ifMatch?: string,
    idempotencyKey?: string,
  ) {
    const cached = this.checkIdempotency(agent, idempotencyKey, { op: 'update_note', noteId, input, ifMatch })
    if (cached) return cached.body

    const n = this.requireVisibleNote(agent, noteId, 'note.update')
    // Agent can NEVER unlock a locked note!
    if (input.locked !== undefined) {
      this.deny(agent, 'note.lock', 'note', noteId, 403, 'FORBIDDEN', 'Agent 無權鎖定或解鎖筆記')
    }
    this.assertCanEditNote(agent, n, 'note.update')
    if (ifMatch && ifMatch !== n.revision) {
      throw new CoreError(412, 'PRECONDITION_FAILED', '筆記修訂版本已過期，請重新讀取後再修改', true)
    }
    if (input.tags !== undefined && !agent.permissions.manageTags && !agent.permissions.editAny && n.createdBy !== agent.name) {
      this.deny(agent, 'note.tags', 'note', noteId, 403, 'FORBIDDEN', '無權修改標籤')
    }
    if (input.private === true && !n.private && !agent.permissions.markPrivate) {
      this.deny(agent, 'note.mark_private', 'note', noteId, 403, 'FORBIDDEN', '無權將筆記設為私密')
    }
    if (input.private === false && n.private && !agent.permissions.unsetPrivate) {
      this.deny(agent, 'note.unset_private', 'note', noteId, 403, 'FORBIDDEN', '無權解除筆記私密標記')
    }
    if (input.parent !== undefined) {
      if (input.parent) this.requireVisibleNote(agent, input.parent, 'note.move', { allowFolder: true })
      if (!canMove(this.lib.items, n, input.parent)) {
        throw new CoreError(409, 'CONFLICT', '無法移動至指定位置')
      }
      if (n.file && !input.parent && agent.allowedFolders.length > 0) {
        this.deny(agent, 'note.move', 'note', noteId, 403, 'FORBIDDEN', '此 Agent 只能在授權資料夾內移動檔案')
      }
    }

    const before = structuredClone(n)
    const patchData: Partial<Entry> = {}
    if (input.title !== undefined) patchData.title = input.title
    if (input.description !== undefined) {
      if (!n.file) throw new CoreError(422, 'INVALID_ARGUMENT', '只有檔案可以設定說明')
      patchData.description = String(input.description)
    }
    if (input.parent !== undefined) patchData.parent = input.parent
    if (input.tags !== undefined) patchData.tags = [...new Set(input.tags.map((t) => String(t).trim()).filter(Boolean))]
    if (input.fav !== undefined) patchData.fav = input.fav
    if (input.pinned !== undefined) patchData.pinned = input.pinned
    if (input.archived !== undefined) patchData.archived = input.archived
    if (input.private !== undefined) patchData.private = input.private
    if (input.properties !== undefined) patchData.properties = { ...(n.properties || {}), ...input.properties }

    const batchId = uid()
    const nextItems = change(this.lib.items, n.id, patchData, actorOf(agent))
    const nextLib = { ...this.lib, items: nextItems }
    this.store.save(nextLib, { actor: actorOf(agent), summary: '更新筆記屬性', batchId })
    this.lib = nextLib
    const updated = this.lib.items.find((x) => x.id === n.id)!

    this.recordSingleBatch(agent, batchId, 'update_note', n.id, before, updated)
    this.audit(actorOf(agent), 'note.update', 'note', n.id, 'ok', batchId, '更新筆記')

    const noteView =
      updated.private && !agent.permissions.readPrivate
        ? { id: updated.id, revision: updated.revision, private: true }
        : projectNoteForAgent(this.store.secret, agent, this.lib.items, updated)
    const result = { batchId, revision: updated.revision, note: noteView }
    this.recordIdempotency(agent, idempotencyKey, { op: 'update_note', noteId, input, ifMatch }, 200, result)
    return result
  }

  agentDeleteNote(agent: AgentConfig, noteId: string, idempotencyKey?: string) {
    const cached = this.checkIdempotency(agent, idempotencyKey, { op: 'delete_note', noteId })
    if (cached) return cached.body

    const n = this.requireVisibleNote(agent, noteId, 'note.delete')
    if (n.locked) {
      this.deny(agent, 'note.delete', 'note', noteId, 403, 'NOTE_LOCKED', '筆記已鎖定，無法移至垃圾桶')
    }
    if (!agent.permissions.trash) {
      this.deny(agent, 'note.delete', 'note', noteId, 403, 'FORBIDDEN', '無權將筆記移至垃圾桶')
    }
    const descendants = below(this.lib.items, n.id)
    for (const item of this.lib.items) {
      if (!descendants.has(item.id) || item.deletedAt) continue
      if (item.locked) {
        this.deny(agent, 'note.delete', 'note', noteId, 403, 'NOTE_LOCKED', '子頁面已鎖定，無法刪除')
      }
      const hasPriv =
        item.private || item.blocks.some((b) => b.private || b.runs?.some((r) => r.privateId))
      if (hasPriv && !agent.permissions.deletePrivate) {
        this.deny(agent, 'note.delete', 'note', noteId, 403, 'FORBIDDEN', '筆記含受保護的私密內容，無權刪除')
      }
    }

    const before = structuredClone(n)
    const batchId = uid()
    const nextItems = trash(this.lib.items, n.id, Date.now(), actorOf(agent))
    const nextLib = { ...this.lib, items: nextItems }
    this.store.save(nextLib, { actor: actorOf(agent), summary: '移至垃圾桶', batchId })
    this.lib = nextLib
    const after = this.lib.items.find((x) => x.id === n.id)!
    this.recordSingleBatch(agent, batchId, 'delete_note', n.id, before, after)
    this.audit(actorOf(agent), 'note.delete', 'note', n.id, 'ok', batchId, '移至垃圾桶')
    const result = { batchId, id: n.id, deleted: true, revision: after.revision }
    this.recordIdempotency(agent, idempotencyKey, { op: 'delete_note', noteId }, 200, result)
    return result
  }

  agentEditBlock(
    agent: AgentConfig,
    noteId: string,
    blockId: string,
    input: {
      action: 'replace_text' | 'replace_block' | 'move_block' | 'set_private' | 'unset_private' | 'toggle_check'
      match?: string
      replacement?: string
      text?: string
      runs?: InputRun[]
      checked?: boolean
      type?: Kind
      cells?: string[][]
      targetBlockId?: string
      position?: 'before' | 'after'
      revision?: string
    },
    ifMatch?: string,
    idempotencyKey?: string,
  ) {
    const reqKeyPayload = { op: 'edit_block', noteId, blockId, input, ifMatch }
    const cached = this.checkIdempotency(agent, idempotencyKey, reqKeyPayload)
    if (cached) return cached.body

    const n = this.requireVisibleNote(agent, noteId, 'block.edit')
    this.assertIsNote(n)
    this.assertCanEditNote(agent, n, 'block.edit')

    const idx = n.blocks.findIndex((b) => b.id === blockId)
    if (idx < 0) throw new CoreError(404, 'NOT_FOUND', '找不到指定的區塊')
    const blk = n.blocks[idx]

    const expectedRev = ifMatch || input.revision
    // Spec: replace_text, replace_block, move_block require expected revision
    if (['replace_text', 'replace_block', 'move_block'].includes(input.action)) {
      if (!expectedRev) {
        throw new CoreError(422, 'REVISION_REQUIRED', '此操作必須提供 If-Match 或 revision 修訂版本', false)
      }
      if (expectedRev !== blk.revision && expectedRev !== n.revision) {
        this.audit(actorOf(agent), 'block.edit', 'block', blockId, 'conflict', undefined, '修訂版本過期', 'PRECONDITION_FAILED')
        this.notify('conflict', '區塊編輯修訂衝突', `${agent.name} 以過期版本嘗試編輯區塊。`, agent.name)
        throw new CoreError(
          412,
          'PRECONDITION_FAILED',
          '區塊修訂版本已過期，請重新讀取後再修改',
          true,
          '請先呼叫 read_block 取得最新 revision。',
        )
      }
    }

    const before = structuredClone(n)
    let nextBlocks = n.blocks.map((x) => ({ ...x }))

    if (input.action === 'replace_text') {
      const updatedBlock = replaceBlockTextForAgent(
        this.store.secret,
        agent,
        this.lib.items,
        n,
        blk,
        input.match || '',
        input.replacement ?? '',
      )
      nextBlocks[idx] = updatedBlock
    } else if (input.action === 'replace_block') {
      if (blk.private && !agent.permissions.editPrivate) {
        this.deny(agent, 'block.edit_private', 'block', blockId, 403, 'FORBIDDEN', '無權修改私密區塊')
      }
      if (input.runs) {
        const hasNewPriv = input.runs.some((r) => r.private || r.privateId)
        if (hasNewPriv && !agent.permissions.createPrivate && !agent.permissions.editPrivate) {
          this.deny(agent, 'block.create_private', 'block', blockId, 403, 'FORBIDDEN', '無權寫入私密內容')
        }
        // If existing block has private runs and agent lacks editPrivate, forbid replacing via raw runs without preserving them
        if (blk.runs?.some((r) => r.privateId) && !agent.permissions.editPrivate) {
          throw new CoreError(422, 'PLACEHOLDER_MISMATCH', '修改含私密區段的區塊時請使用保留佔位符的 text 或 replace_text')
        }
        const runs: Run[] = input.runs.map((r) => ({
          text: r.text,
          ...(r.private || r.privateId ? { privateId: r.privateId || 's_' + uid().slice(0, 8) } : {}),
          ...(r.marks?.length ? { marks: r.marks } : {}),
        }))
        nextBlocks[idx] = {
          ...blk,
          type: input.type ?? blk.type,
          runs,
          text: runsToText(runs),
          html: runsToHtml(runs),
          updatedBy: agent.name,
          updatedAt: Date.now(),
          revision: uid(),
        }
      } else if (input.text !== undefined) {
        const nextRuns =
          agent.permissions.readPrivate && agent.permissions.editPrivate && !blk.runs?.some((r) => r.privateId)
            ? [{ text: input.text }]
            : reassembleBlockTextWithPlaceholders(this.store.secret, agent, n, blk, input.text)
        nextBlocks[idx] = {
          ...blk,
          type: input.type ?? blk.type,
          runs: nextRuns,
          text: runsToText(nextRuns),
          html: runsToHtml(nextRuns),
          updatedBy: agent.name,
          updatedAt: Date.now(),
          revision: uid(),
        }
      } else if (input.cells !== undefined) {
        if (blk.privateCells && Object.keys(blk.privateCells).length > 0 && !agent.permissions.editPrivate) {
          this.deny(agent, 'block.edit_private', 'block', blockId, 403, 'FORBIDDEN', '無權修改含私密儲存格的表格')
        }
        nextBlocks[idx] = {
          ...blk,
          cells: input.cells,
          updatedBy: agent.name,
          updatedAt: Date.now(),
          revision: uid(),
        }
      } else {
        throw new CoreError(422, 'INVALID_ARGUMENT', 'replace_block 必須提供 text、runs 或 cells')
      }
    } else if (input.action === 'move_block') {
      const targetIdx = input.targetBlockId ? n.blocks.findIndex((x) => x.id === input.targetBlockId) : -1
      if (targetIdx < 0) throw new CoreError(404, 'NOT_FOUND', '找不到目標定位區塊')
      const dest = input.position === 'after' ? groupEnd(n.blocks, targetIdx) : targetIdx
      nextBlocks = reorder(nextBlocks, idx, dest)
    } else if (input.action === 'toggle_check') {
      if (blk.type !== 'check') throw new CoreError(422, 'INVALID_ARGUMENT', '目標區塊不是勾選框')
      nextBlocks = toggle(nextBlocks, idx)
    } else if (input.action === 'set_private') {
      if (!agent.permissions.markPrivate) {
        this.deny(agent, 'block.mark_private', 'block', blockId, 403, 'FORBIDDEN', '無權將區塊設為私密')
      }
      nextBlocks[idx] = { ...blk, private: true, updatedBy: agent.name, updatedAt: Date.now(), revision: uid() }
    } else if (input.action === 'unset_private') {
      if (!agent.permissions.unsetPrivate) {
        this.deny(agent, 'block.unset_private', 'block', blockId, 403, 'FORBIDDEN', '無權解除私密標記')
      }
      nextBlocks[idx] = {
        ...blk,
        private: false,
        runs: blockRuns(blk).map(({ privateId: _p, ...r }) => r),
        updatedBy: agent.name,
        updatedAt: Date.now(),
        revision: uid(),
      }
    } else {
      throw new CoreError(422, 'INVALID_ARGUMENT', '不支援的區塊動作')
    }

    const batchId = uid()
    const nextItems = change(this.lib.items, n.id, { blocks: normalize(nextBlocks) }, actorOf(agent))
    const nextLib = { ...this.lib, items: nextItems }
    this.store.save(nextLib, { actor: actorOf(agent), summary: `區塊操作 ${input.action}`, batchId })
    this.lib = nextLib

    const updatedNote = this.lib.items.find((x) => x.id === n.id)!
    const updatedBlock = updatedNote.blocks.find((x) => x.id === blockId) || updatedNote.blocks[0]
    this.recordSingleBatch(agent, batchId, 'edit_block', n.id, before, updatedNote)
    this.audit(actorOf(agent), `block.${input.action}`, 'block', blockId, 'ok', batchId, `編輯區塊 ${input.action}`)

    const result = {
      batchId,
      noteRevision: updatedNote.revision,
      revision: updatedBlock.revision,
      block: projectBlockForAgent(this.store.secret, agent, this.lib.items, updatedNote, updatedBlock),
    }
    this.recordIdempotency(agent, idempotencyKey, reqKeyPayload, 200, result)
    return result
  }

  agentApplyNoteOperations(
    agent: AgentConfig,
    noteId: string,
    operations: Array<Record<string, unknown>>,
    ifMatch?: string,
    idempotencyKey?: string,
  ) {
    const reqPayload = { op: 'note_operations', noteId, operations, ifMatch }
    const cached = this.checkIdempotency(agent, idempotencyKey, reqPayload)
    if (cached) return cached.body

    const n = this.requireVisibleNote(agent, noteId, 'note.operations')
    if (operations.some((o) => !['add_tags', 'remove_tags', 'set_property'].includes(String(o.op || o.action || '')))) {
      this.assertIsNote(n)
    }
    this.assertCanEditNote(agent, n, 'note.operations')
    if (ifMatch && ifMatch !== n.revision) {
      throw new CoreError(412, 'PRECONDITION_FAILED', '筆記修訂版本已過期', true)
    }

    const before = structuredClone(n)
    let blocks = n.blocks.map((b) => structuredClone(b))
    let tags = [...n.tags]
    let properties = { ...(n.properties || {}) }
    const createdBlockIds: string[] = []
    const extraNotes: Entry[] = []

    for (const rawOp of operations) {
      const kind = String(rawOp.op || rawOp.action || '')
      if (kind === 'append') {
        const added = this.buildBlocksFromInput(agent, (rawOp.blocks as InputBlock[]) || [rawOp.block as InputBlock])
        blocks.push(...added)
        createdBlockIds.push(...added.map((b) => b.id))
      } else if (kind === 'prepend') {
        const added = this.buildBlocksFromInput(agent, (rawOp.blocks as InputBlock[]) || [rawOp.block as InputBlock])
        blocks.unshift(...added)
        createdBlockIds.push(...added.map((b) => b.id))
      } else if (kind === 'insert_after' || kind === 'insert_before') {
        const anchorId = String(rawOp.blockId || rawOp.afterBlockId || rawOp.beforeBlockId || '')
        const idx = blocks.findIndex((b) => b.id === anchorId)
        if (idx < 0) throw new CoreError(404, 'NOT_FOUND', '找不到定位區塊')
        const added = this.buildBlocksFromInput(agent, (rawOp.blocks as InputBlock[]) || [rawOp.block as InputBlock])
        blocks.splice(kind === 'insert_after' ? idx + 1 : idx, 0, ...added)
        createdBlockIds.push(...added.map((b) => b.id))
      } else if (kind === 'delete_block') {
        const bid = String(rawOp.blockId || '')
        const idx = blocks.findIndex((b) => b.id === bid)
        if (idx < 0) throw new CoreError(404, 'NOT_FOUND', '找不到要刪除的區塊')
        const target = blocks[idx]
        const hasPriv = target.private || target.runs?.some((r) => r.privateId)
        if (hasPriv && !agent.permissions.deletePrivate) {
          this.deny(agent, 'block.delete_private', 'block', bid, 403, 'FORBIDDEN', '區塊含私密內容，無權刪除')
        }
        blocks.splice(idx, groupEnd(blocks, idx) - idx)
      } else if (kind === 'add_tags') {
        const add = Array.isArray(rawOp.tags) ? rawOp.tags.map((t) => String(t).trim()).filter(Boolean) : []
        tags = [...new Set([...tags, ...add])]
      } else if (kind === 'remove_tags') {
        const rem = new Set(Array.isArray(rawOp.tags) ? rawOp.tags.map(String) : [])
        tags = tags.filter((t) => !rem.has(t))
      } else if (kind === 'set_property') {
        const key = String(rawOp.key || '').trim()
        if (!key) throw new CoreError(422, 'INVALID_ARGUMENT', '屬性名稱不可為空')
        properties[key] = String(rawOp.value ?? '')
      } else if (kind === 'link_notes') {
        const targetId = String(rawOp.targetId || '')
        this.requireVisibleNote(agent, targetId, 'note.link')
        const linkBlk: Block = { ...block('link'), target: targetId, updatedBy: agent.name, updatedAt: Date.now() }
        blocks.push(linkBlk)
        createdBlockIds.push(linkBlk.id)
      } else if (kind === 'duplicate') {
        if (!agent.permissions.createNote) this.deny(agent, 'note.duplicate', 'note', noteId, 403, 'FORBIDDEN', '無權建立筆記')
        const hasPriv = n.private || n.blocks.some((b) => b.private || b.runs?.some((r) => r.privateId))
        if (hasPriv && !agent.permissions.readPrivate) {
          this.deny(agent, 'note.duplicate', 'note', noteId, 403, 'FORBIDDEN', '筆記含未授權私密內容，無法複製')
        }
        const copy = entry(n.parent, false, (n.title || '未命名筆記') + ' 副本', actorOf(agent))
        copy.tags = [...n.tags]
        copy.blocks = n.blocks.map((b) => ({ ...structuredClone(b), id: uid(), revision: uid() }))
        extraNotes.push(copy)
      } else if (kind === 'merge_notes') {
        const sourceId = String(rawOp.sourceId || '')
        const src = this.requireVisibleNote(agent, sourceId, 'note.merge')
        this.assertIsNote(src)
        this.assertCanEditNote(agent, src, 'note.merge')
        const srcPriv = src.private || src.blocks.some((b) => b.private || b.runs?.some((r) => r.privateId))
        if (srcPriv && !agent.permissions.readPrivate) {
          this.deny(agent, 'note.merge', 'note', sourceId, 403, 'FORBIDDEN', '來源筆記含未授權私密內容，無法合併')
        }
        const cloned = src.blocks.map((b) => ({ ...structuredClone(b), id: uid(), revision: uid() }))
        blocks.push(...cloned)
        createdBlockIds.push(...cloned.map((b) => b.id))
      } else if (kind === 'split_note') {
        if (!agent.permissions.createNote) this.deny(agent, 'note.split', 'note', noteId, 403, 'FORBIDDEN', '無權建立筆記')
        const fromBlockId = String(rawOp.blockId || '')
        const splitIdx = blocks.findIndex((b) => b.id === fromBlockId)
        if (splitIdx < 0) throw new CoreError(404, 'NOT_FOUND', '找不到拆分起點區塊')
        const moved = blocks.slice(splitIdx)
        if (moved.some((b) => b.private || b.runs?.some((r) => r.privateId)) && !agent.permissions.deletePrivate) {
          this.deny(agent, 'note.split', 'note', noteId, 403, 'FORBIDDEN', '拆分區段含私密內容，無權搬移')
        }
        blocks = blocks.slice(0, splitIdx)
        const child = entry(n.parent, false, String(rawOp.title || '拆分筆記'), actorOf(agent))
        child.blocks = normalize(moved)
        extraNotes.push(child)
      } else {
        throw new CoreError(422, 'INVALID_ARGUMENT', `不支援的操作類型: ${kind}`)
      }
    }

    const batchId = uid()
    let nextItems = change(
      this.lib.items,
      n.id,
      { blocks: n.file ? [] : normalize(blocks), tags, properties },
      actorOf(agent),
    )
    if (extraNotes.length) nextItems = [...nextItems, ...extraNotes]
    const nextLib = { ...this.lib, items: nextItems }
    this.store.save(nextLib, { actor: actorOf(agent), summary: '筆記複合操作', batchId })
    this.lib = nextLib

    const updated = this.lib.items.find((x) => x.id === n.id)!
    this.recordSingleBatch(agent, batchId, 'note_operations', n.id, before, updated)
    this.audit(actorOf(agent), 'note.operations', 'note', n.id, 'ok', batchId, `執行 ${operations.length} 項筆記操作`)

    const result = {
      batchId,
      revision: updated.revision,
      createdBlockIds,
      createdNoteIds: extraNotes.map((e) => e.id),
      note: projectNoteForAgent(this.store.secret, agent, this.lib.items, updated),
    }
    this.recordIdempotency(agent, idempotencyKey, reqPayload, 200, result)
    return result
  }

  agentRestoreRevision(agent: AgentConfig, noteId: string, revision: string) {
    if (!agent.permissions.readHistory) {
      this.deny(agent, 'revision.restore', 'note', noteId, 403, 'FORBIDDEN', '無權操作版本歷史')
    }
    const n = this.requireVisibleNote(agent, noteId, 'revision.restore')
    this.assertCanEditNote(agent, n, 'revision.restore')
    const rev = this.store.loadRevisions(noteId).find((r) => r.revision === revision)
    if (!rev) throw new CoreError(404, 'NOT_FOUND', '找不到指定版本')

    this.assertRestorable(n, rev)

    // CRITICAL (A07): Restoring an older pre-private revision MUST NOT strip post-added privacy!
    if (wouldRestoreDropPrivacy(n, rev.snapshot) && !agent.permissions.unsetPrivate) {
      this.deny(
        agent,
        'revision.restore',
        'note',
        noteId,
        403,
        'PRIVACY_DOWNGRADE_FORBIDDEN',
        '目標版本會移除後來新增的私密保護，已拒絕還原',
      )
    }

    const before = structuredClone(n)
    const restored: Entry = {
      ...structuredClone(rev.snapshot),
      id: n.id,
      ...(n.purgedContent ? { purgedContent: n.purgedContent } : {}),
      parent: canMove(this.lib.items, n, rev.snapshot.parent) ? rev.snapshot.parent : n.parent,
      locked: Boolean(n.locked),
      updated: Date.now(),
      updatedBy: agent.name,
      revision: uid(),
    }
    const batchId = uid()
    const nextLib = { ...this.lib, items: this.lib.items.map((x) => (x.id === n.id ? restored : x)) }
    this.store.save(nextLib, { actor: actorOf(agent), summary: `還原至版本 ${revision.slice(0, 8)}`, batchId })
    this.lib = nextLib
    this.recordSingleBatch(agent, batchId, 'update_note', n.id, before, restored)
    this.audit(actorOf(agent), 'revision.restore', 'note', n.id, 'ok', batchId, '還原筆記版本')
    return {
      batchId,
      revision: restored.revision,
      note: projectNoteForAgent(this.store.secret, agent, this.lib.items, restored),
    }
  }

  // =========================================================================
  // Batch Operations & Group Undo (A10)
  // =========================================================================

  agentSubmitBatch(
    agent: AgentConfig,
    input: {
      mode: BatchMode
      operations?: BatchOperation[]
      previewId?: string
      idempotencyKey?: string
    },
  ): { status: number; body: unknown } {
    const cached = this.checkIdempotency(agent, input.idempotencyKey, { op: 'batch', input })
    if (cached) return cached

    let ops = input.operations
    let previewRecord: BatchRecord | undefined
    if (input.previewId) {
      previewRecord = this.batches.find(
        (b) => b.id === input.previewId && b.status === 'preview' && b.actor.id === agent.id,
      )
      if (!previewRecord) throw new CoreError(404, 'NOT_FOUND', '找不到對應的批次預覽紀錄')
      ops = previewRecord.operations
      // Verify snapshot revisions still match!
      for (const [nid, expectedRev] of Object.entries(previewRecord.snapshotRevisions)) {
        const cur = this.lib.items.find((x) => x.id === nid)?.revision ?? null
        if (cur !== expectedRev) {
          throw new CoreError(412, 'PRECONDITION_FAILED', '預覽後筆記內容已變更，請重新預覽', true)
        }
      }
    }
    if (!ops || !Array.isArray(ops) || ops.length === 0) {
      throw new CoreError(422, 'INVALID_ARGUMENT', 'operations 不可為空')
    }

    const snapshotRevisions: Record<string, string | null> = {}
    for (const op of ops) {
      if (op.noteId) {
        const existing = this.lib.items.find((x) => x.id === op.noteId)
        snapshotRevisions[op.noteId] = existing?.revision ?? null
      }
    }
    const requiresConfirmation = ops.length >= BULK_THRESHOLD

    if (input.mode === 'dry_run') {
      // Zero writes to notes! Validate each op on a cloned sandbox state
      const sim = this.simulateBatch(agent, ops)
      const previewId = uid()
      const rec: BatchRecord = {
        id: previewId,
        at: Date.now(),
        actor: actorOf(agent),
        mode: 'dry_run',
        status: 'preview',
        operations: ops,
        items: sim.items,
        snapshotRevisions,
        requiresConfirmation,
      }
      this.recordBatch(rec)
      const body = {
        previewId,
        mode: 'dry_run',
        requiresConfirmation,
        threshold: BULK_THRESHOLD,
        affectedCount: sim.items.filter((i) => i.ok).length,
        failedCount: sim.items.filter((i) => !i.ok).length,
        items: sim.items.map((i) => ({
          index: i.index,
          op: i.op,
          noteId: i.noteId,
          ok: i.ok,
          code: i.code,
          message: i.message,
        })),
      }
      return { status: 200, body }
    }

    if (requiresConfirmation) {
      const batchId = uid()
      const pending: BatchRecord = {
        id: batchId,
        at: Date.now(),
        actor: actorOf(agent),
        mode: input.mode,
        status: 'pending_approval',
        operations: ops,
        items: [],
        snapshotRevisions,
        requiresConfirmation: true,
        ...(previewRecord ? { previewId: previewRecord.id } : {}),
      }
      this.recordBatch(pending)
      this.audit(actorOf(agent), 'batch.pending', 'batch', batchId, 'pending', batchId, `大量操作 (${ops.length} 項) 等待本人確認`)
      this.notify(
        'bulk_pending',
        '批次操作待確認',
        `${agent.name} 提出 ${ops.length} 項大量修改，請於設定中審核。`,
        agent.name,
        batchId,
      )
      const res = {
        status: 202,
        body: {
          batchId,
          status: 'pending_approval',
          requiresConfirmation: true,
          operationCount: ops.length,
          message: '操作數量達到大量修改門檻，需由使用者於桌面端確認。Agent 無法自行核准。',
        },
      }
      this.recordIdempotency(agent, input.idempotencyKey, { op: 'batch', input }, res.status, res.body)
      return res
    }

    const executed = this.executeBatchInternal(agent, ops, input.mode, false)
    const status = executed.status === 'partial' ? 207 : 200
    const body = {
      batchId: executed.id,
      status: executed.status,
      mode: executed.mode,
      items: executed.items.map((i) => ({
        index: i.index,
        op: i.op,
        noteId: i.noteId,
        ok: i.ok,
        code: i.code,
        message: i.message,
        revision: i.afterRevision,
      })),
    }
    this.recordIdempotency(agent, input.idempotencyKey, { op: 'batch', input }, status, body)
    return { status, body }
  }

  private simulateBatch(agent: AgentConfig, ops: BatchOperation[]): { items: BatchItemChange[]; nextLib: Library } {
    let working: Library = structuredClone(this.lib)
    const results: BatchItemChange[] = []
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]
      try {
        const res = this.applyOneOpOnWorking(agent, working, op)
        working = res.nextLib
        results.push({
          index: i,
          op: op.op,
          noteId: res.noteId,
          ok: true,
          before: res.before,
          after: res.after,
          beforeRevision: res.before?.revision ?? null,
          afterRevision: res.after?.revision ?? null,
        })
      } catch (err) {
        const ce = err instanceof CoreError ? err : new CoreError(422, 'ERROR', String(err))
        results.push({
          index: i,
          op: op.op,
          noteId: op.noteId || '',
          ok: false,
          code: ce.code,
          message: ce.message,
        })
      }
    }
    return { items: results, nextLib: working }
  }

  private applyOneOpOnWorking(
    agent: AgentConfig,
    working: Library,
    op: BatchOperation,
  ): { nextLib: Library; noteId: string; before: Entry | null; after: Entry } {
    if (op.op === 'create_note') {
      if (!agent.permissions.createNote) throw new CoreError(403, 'FORBIDDEN', '無權建立筆記')
      const parent = String(op.payload.parent || '')
      if (parent) {
        const p = working.items.find((x) => x.id === parent)
        if (!p || p.file || !canAgentSeeEntry(agent, working.items, p)) throw new CoreError(404, 'NOT_FOUND', '找不到目標父層')
      } else if (agent.allowedFolders.length > 0) {
        throw new CoreError(403, 'FORBIDDEN', '無權在根目錄建立筆記')
      }
      if (op.payload.private && !agent.permissions.createPrivate) {
        throw new CoreError(403, 'FORBIDDEN', '無權建立私密筆記')
      }
      const n = entry(parent, false, String(op.payload.title || ''), actorOf(agent))
      n.private = Boolean(op.payload.private)
      if (Array.isArray(op.payload.tags)) n.tags = op.payload.tags.map(String)
      if (Array.isArray(op.payload.blocks)) {
        n.blocks = this.buildBlocksFromInput(agent, op.payload.blocks as InputBlock[])
      }
      return { nextLib: { ...working, items: [...working.items, n] }, noteId: n.id, before: null, after: structuredClone(n) }
    }

    const noteId = op.noteId || String(op.payload.noteId || '')
    const n = working.items.find((x) => x.id === noteId && !x.folder)
    if (!n || !canAgentSeeEntry(agent, working.items, n)) {
      throw new CoreError(404, 'NOT_FOUND', '找不到指定的筆記')
    }
    if (n.locked) throw new CoreError(403, 'NOTE_LOCKED', '筆記已鎖定')
    if (op.revision && op.revision !== n.revision && !n.blocks.some((b) => b.revision === op.revision)) {
      throw new CoreError(412, 'PRECONDITION_FAILED', '修訂版本已過期', true)
    }

    const before = structuredClone(n)
    if (op.op === 'delete_note') {
      if (!agent.permissions.trash) throw new CoreError(403, 'FORBIDDEN', '無權移至垃圾桶')
      const hasPriv = n.private || n.blocks.some((b) => b.private || b.runs?.some((r) => r.privateId))
      if (hasPriv && !agent.permissions.deletePrivate) {
        throw new CoreError(403, 'FORBIDDEN', '含私密內容，無權刪除')
      }
      const nextItems = trash(working.items, n.id, Date.now(), actorOf(agent))
      const after = nextItems.find((x) => x.id === n.id)!
      return { nextLib: { ...working, items: nextItems }, noteId: n.id, before, after: structuredClone(after) }
    }

    const isOwn = n.createdBy === agent.name
    if (!agent.permissions.editAny && !(agent.permissions.editOwn && isOwn)) {
      throw new CoreError(403, 'FORBIDDEN', '無權修改此筆記')
    }
    if (n.private && !agent.permissions.editPrivate) {
      throw new CoreError(403, 'FORBIDDEN', '無權修改私密筆記')
    }

    if (op.op === 'update_note') {
      const p: Partial<Entry> = {}
      if (op.payload.title !== undefined) p.title = String(op.payload.title)
      if (Array.isArray(op.payload.tags)) p.tags = op.payload.tags.map(String)
      if (op.payload.archived !== undefined) p.archived = Boolean(op.payload.archived)
      const nextItems = change(working.items, n.id, p, actorOf(agent))
      const after = nextItems.find((x) => x.id === n.id)!
      return { nextLib: { ...working, items: nextItems }, noteId: n.id, before, after: structuredClone(after) }
    }

    if (op.op === 'add_tags' || op.op === 'remove_tags') {
      const list = Array.isArray(op.payload.tags) ? op.payload.tags.map(String) : []
      const nextTags =
        op.op === 'add_tags' ? [...new Set([...n.tags, ...list])] : n.tags.filter((t) => !list.includes(t))
      const nextItems = change(working.items, n.id, { tags: nextTags }, actorOf(agent))
      const after = nextItems.find((x) => x.id === n.id)!
      return { nextLib: { ...working, items: nextItems }, noteId: n.id, before, after: structuredClone(after) }
    }

    if (op.op === 'edit_block') {
      const bid = op.blockId || String(op.payload.blockId || '')
      const idx = n.blocks.findIndex((b) => b.id === bid)
      if (idx < 0) throw new CoreError(404, 'NOT_FOUND', '找不到區塊')
      const blk = n.blocks[idx]
      const action = String(op.payload.action || 'replace_text')
      let nextBlock: Block
      if (action === 'replace_text') {
        nextBlock = replaceBlockTextForAgent(
          this.store.secret,
          agent,
          working.items,
          n,
          blk,
          String(op.payload.match || ''),
          String(op.payload.replacement ?? ''),
        )
      } else if (action === 'replace_block') {
        const text = String(op.payload.text ?? '')
        const runs = reassembleBlockTextWithPlaceholders(this.store.secret, agent, n, blk, text)
        nextBlock = {
          ...blk,
          runs,
          text: runsToText(runs),
          html: runsToHtml(runs),
          updatedBy: agent.name,
          updatedAt: Date.now(),
          revision: uid(),
        }
      } else {
        throw new CoreError(422, 'INVALID_ARGUMENT', `不支援的批次區塊動作: ${action}`)
      }
      const nextBlocks = n.blocks.slice()
      nextBlocks[idx] = nextBlock
      const nextItems = change(working.items, n.id, { blocks: normalize(nextBlocks) }, actorOf(agent))
      const after = nextItems.find((x) => x.id === n.id)!
      return { nextLib: { ...working, items: nextItems }, noteId: n.id, before, after: structuredClone(after) }
    }

    throw new CoreError(422, 'INVALID_ARGUMENT', `不支援的批次操作: ${op.op}`)
  }

  private executeBatchInternal(
    agent: AgentConfig,
    ops: BatchOperation[],
    mode: 'atomic' | 'best_effort',
    approved: boolean,
    existingId?: string,
  ): BatchRecord {
    const batchId = existingId || uid()
    const snapshotRevisions: Record<string, string | null> = {}
    for (const op of ops) {
      if (op.noteId) snapshotRevisions[op.noteId] = this.lib.items.find((x) => x.id === op.noteId)?.revision ?? null
    }

    const sim = this.simulateBatch(agent, ops)
    const anyFailed = sim.items.some((i) => !i.ok)
    const anySucceeded = sim.items.some((i) => i.ok)

    if (mode === 'atomic' && anyFailed) {
      const firstFail = sim.items.find((i) => !i.ok)!
      this.audit(actorOf(agent), 'batch.atomic_failed', 'batch', batchId, 'error', batchId, firstFail.message || '原子批次失敗', firstFail.code)
      throw new CoreError(
        firstFail.code === 'FORBIDDEN' || firstFail.code === 'NOTE_LOCKED'
          ? 403
          : firstFail.code === 'NOT_FOUND'
            ? 404
            : firstFail.code === 'PRECONDITION_FAILED'
              ? 412
              : 422,
        firstFail.code || 'BATCH_ATOMIC_FAILED',
        `原子批次失敗（第 ${firstFail.index + 1} 項）: ${firstFail.message}`,
      )
    }

    if (anySucceeded) {
      this.store.save(sim.nextLib, {
        actor: actorOf(agent),
        summary: approved ? '已核准批次操作' : `批次操作 (${mode})`,
        batchId,
      })
      this.lib = sim.nextLib
    }

    const rec: BatchRecord = {
      id: batchId,
      at: Date.now(),
      actor: actorOf(agent),
      mode,
      status: anyFailed ? 'partial' : 'committed',
      operations: ops,
      items: sim.items,
      snapshotRevisions,
      requiresConfirmation: approved,
      ...(approved ? { resolvedAt: Date.now() } : {}),
    }
    if (existingId) {
      this.batches = this.batches.map((b) => (b.id === existingId ? rec : b))
      this.store.saveBatches(this.batches)
    } else {
      this.recordBatch(rec)
    }
    this.audit(
      actorOf(agent),
      `batch.${mode}`,
      'batch',
      batchId,
      anyFailed ? 'error' : 'ok',
      batchId,
      `批次完成: 成功 ${sim.items.filter((i) => i.ok).length}、失敗 ${sim.items.filter((i) => !i.ok).length}`,
    )
    return rec
  }

  agentGetBatch(agent: AgentConfig, batchId: string) {
    // Agent can ONLY inspect its own batches (never other Agents'!)
    const rec = this.batches.find((b) => b.id === batchId && b.actor.id === agent.id)
    if (!rec) throw new CoreError(404, 'NOT_FOUND', '找不到指定的批次操作')
    return {
      id: rec.id,
      at: rec.at,
      mode: rec.mode,
      status: rec.status,
      requiresConfirmation: rec.requiresConfirmation,
      undoneAt: rec.undoneAt,
      items: rec.items.map((i) => ({
        index: i.index,
        op: i.op,
        noteId: i.noteId,
        ok: i.ok,
        code: i.code,
        message: i.message,
        beforeRevision: i.beforeRevision,
        afterRevision: i.afterRevision,
      })),
    }
  }

  agentUndoBatch(agent: AgentConfig, batchId: string) {
    const rec = this.batches.find((b) => b.id === batchId && b.actor.id === agent.id)
    if (!rec) throw new CoreError(404, 'NOT_FOUND', '找不到指定的批次操作')
    const undone = this.undoBatchInternal(actorOf(agent), batchId, agent)
    return { batchId: undone.id, status: undone.status, undoneAt: undone.undoneAt }
  }

  /**
   * Undoes a committed/partial batch while PRESERVING subsequent modifications on untouched blocks/fields (A10)!
   */
  private undoBatchInternal(actor: Actor, batchId: string, agent: AgentConfig | null): BatchRecord {
    const rec = this.batches.find((b) => b.id === batchId)
    if (!rec) throw new CoreError(404, 'NOT_FOUND', '找不到操作群組')
    if (rec.status !== 'committed' && rec.status !== 'partial') {
      throw new CoreError(409, 'CONFLICT', '此操作群組無法復原')
    }

    let nextItems = this.lib.items.map((x) => structuredClone(x))

    // Undo in reverse order
    for (const item of [...rec.items].reverse()) {
      if (!item.ok) continue
      const curIdx = nextItems.findIndex((x) => x.id === item.noteId)
      if (item.before === null && item.after) {
        // Was a create_note -> only trash/remove if untouched since creation (or user forced)
        if (curIdx >= 0) {
          const cur = nextItems[curIdx]
          if (cur.locked && agent) {
            throw new CoreError(403, 'NOTE_LOCKED', '筆記已鎖定，無法復原建立')
          }
          if (cur.revision === item.after.revision) {
            nextItems.splice(curIdx, 1)
            if (cur.file) {
              const now = Date.now()
              this.store.tombstones[cur.id] = { id: cur.id, deletedAt: now, purgedAt: now, revision: cur.revision }
            }
          } else {
            // Subsequent edits exist -> keep the note with subsequent edits!
          }
        }
        continue
      }
      if (!item.before || !item.after || curIdx < 0) continue
      const cur = nextItems[curIdx]
      if (cur.locked && agent) {
        throw new CoreError(403, 'NOTE_LOCKED', '筆記已鎖定，無法復原')
      }

      // A07 check: agent undo must not strip privacy added after this batch
      if (agent && wouldRestoreDropPrivacy(cur, item.before) && !agent.permissions.unsetPrivate) {
        throw new CoreError(403, 'PRIVACY_DOWNGRADE_FORBIDDEN', '復原會移除後加的私密保護，已拒絕')
      }

      if (cur.revision === item.after.revision) {
        // No subsequent edits -> full clean revert (with new revision!)
        nextItems[curIdx] = {
          ...structuredClone(item.before),
          updated: Date.now(),
          updatedBy: actor.name,
          revision: uid(),
        }
      } else {
        // Subsequent edits occurred! Merge-undo: only revert fields/blocks that STILL match item.after!
        const merged = structuredClone(cur)
        if (cur.title === item.after.title && item.before.title !== item.after.title) {
          merged.title = item.before.title
        }
        if (JSON.stringify(cur.tags) === JSON.stringify(item.after.tags) && JSON.stringify(item.before.tags) !== JSON.stringify(item.after.tags)) {
          merged.tags = [...item.before.tags]
        }
        if (cur.deletedAt === item.after.deletedAt && item.before.deletedAt !== item.after.deletedAt) {
          merged.deletedAt = item.before.deletedAt
        }
        if (
          cur.file &&
          item.before.file &&
          cur.file.hash === item.after.file?.hash &&
          item.before.file.hash !== item.after.file.hash
        ) {
          merged.file = { ...item.before.file }
        }
        if (cur.description === item.after.description) merged.description = item.before.description
        // Block-level merge-undo: revert blocks modified by this batch ONLY if untouched subsequently
        const beforeMap = new Map(item.before.blocks.map((b) => [b.id, b]))
        const afterMap = new Map(item.after.blocks.map((b) => [b.id, b]))
        merged.blocks = cur.blocks
          .map((cb) => {
            const ab = afterMap.get(cb.id)
            const bb = beforeMap.get(cb.id)
            if (ab && !bb) {
              // Added by batch -> remove only if still identical to after
              return cb.revision === ab.revision ? null : cb
            }
            if (ab && bb && ab.revision !== bb.revision) {
              // Modified by batch -> revert only if still at after.revision!
              return cb.revision === ab.revision ? { ...structuredClone(bb), revision: uid() } : cb
            }
            return cb
          })
          .filter((b): b is Block => b !== null)
        // Re-insert any block deleted by this batch if not re-added
        for (const bb of item.before.blocks) {
          if (!afterMap.has(bb.id) && !merged.blocks.some((x) => x.id === bb.id)) {
            merged.blocks.push({ ...structuredClone(bb), revision: uid() })
          }
        }
        merged.blocks = cur.file ? [] : normalize(merged.blocks)
        merged.updated = Date.now()
        merged.updatedBy = actor.name
        merged.revision = uid()
        nextItems[curIdx] = merged
      }
    }

    const nextLib = { ...this.lib, items: nextItems }
    this.store.save(nextLib, { actor, summary: `復原批次 ${batchId.slice(0, 8)}` })
    this.lib = nextLib

    const updated: BatchRecord = { ...rec, status: 'undone', undoneAt: Date.now() }
    this.batches = this.batches.map((b) => (b.id === batchId ? updated : b))
    this.store.saveBatches(this.batches)
    this.audit(actor, 'batch.undo', 'batch', batchId, 'ok', batchId, '復原操作群組')
    return updated
  }

  private recordSingleBatch(
    agent: AgentConfig,
    batchId: string,
    op: BatchOperation['op'],
    noteId: string,
    before: Entry | null,
    after: Entry,
  ) {
    this.recordBatch({
      id: batchId,
      at: Date.now(),
      actor: actorOf(agent),
      mode: 'single',
      status: 'committed',
      operations: [{ op, noteId, payload: {} }],
      items: [
        {
          index: 0,
          op,
          noteId,
          ok: true,
          before,
          after: structuredClone(after),
          beforeRevision: before?.revision ?? null,
          afterRevision: after.revision,
        },
      ],
      snapshotRevisions: { [noteId]: before?.revision ?? null },
      requiresConfirmation: false,
    })
  }

  private recordBatch(rec: BatchRecord) {
    this.batches = [...this.batches.slice(-199), rec]
    this.store.saveBatches(this.batches)
  }

  // =========================================================================
  // Phase 3: Agent Exchange (Export / Import with strict privacy projection)
  // =========================================================================

  private agentExportEntries(
    agent: AgentConfig,
    opts: { format: ExportFormat; noteIds?: string[]; includeTrash?: boolean },
  ): Entry[] {
    if (!agent.permissions.read) {
      this.deny(agent, 'export', 'exchange', opts.format, 403, 'FORBIDDEN', '無權匯出筆記')
    }
    if (!['markdown', 'json', 'zip'].includes(opts.format)) {
      throw new CoreError(422, 'INVALID_FORMAT', '不支援的匯出格式，請使用 markdown、json 或 zip')
    }
    const includeTrash = Boolean(opts.includeTrash && agent.permissions.readTrash)
    return selectEntriesForExport(this.lib.items, {
      secret: this.store.secret,
      agent,
      noteIds: opts.noteIds,
      includeTrash,
    })
  }

  private auditExport(agent: AgentConfig, out: ExportSummary) {
    this.audit(
      actorOf(agent),
      'exchange.export',
      'exchange',
      out.format,
      'ok',
      undefined,
      `匯出 ${out.format} (${out.noteCount} 篇筆記、${out.fileCount} 個檔案、${out.assetCount} 個原檔)`,
    )
  }

  agentExport(
    agent: AgentConfig,
    opts: { format: ExportFormat; noteIds?: string[]; includeTrash?: boolean },
  ): ExportOutput {
    const out = buildExport(this.store, this.agentExportEntries(agent, opts), opts.format, MAX_INLINE_EXPORT_BYTES)
    this.auditExport(agent, out)
    return out
  }

  /** 先寫成暫存檔再交給 send 串流送出，結束後刪除。 */
  async agentExportStream(
    agent: AgentConfig,
    opts: { format: ExportFormat; noteIds?: string[]; includeTrash?: boolean },
    send: (path: string, out: ExportSummary) => Promise<void>,
  ): Promise<void> {
    const entries = this.agentExportEntries(agent, opts)
    const tmp = this.store.incomingPath()
    try {
      const out = await exportToFile(this.store, entries, opts.format, tmp)
      this.auditExport(agent, out)
      await send(tmp, out)
    } finally {
      rmSync(tmp, { force: true })
    }
  }

  agentImport(agent: AgentConfig, opts: AgentImportOptions & { data: Buffer | string }): AgentImportResult {
    this.checkAgentImport(agent, opts)
    return this.finishAgentImport(agent, opts, parseImportPayload(opts.format, opts.data, opts.filename))
  }

  /** 先檢查權限再接收內容，原檔以串流寫入並校驗。 */
  async agentImportStream(
    agent: AgentConfig,
    opts: AgentImportOptions,
    source: Readable,
  ): Promise<AgentImportResult> {
    this.checkAgentImport(agent, opts)
    const tmp = this.store.incomingPath()
    try {
      await pipeline(source, createWriteStream(tmp))
      return await withImportFile(this.store, opts.format, tmp, opts.filename, async (parsed, stage) => {
        if (!opts.dryRun) await stage()
        return this.finishAgentImport(agent, opts, parsed)
      })
    } finally {
      rmSync(tmp, { force: true })
    }
  }

  /** 回傳匯入的目標資料夾。 */
  private checkAgentImport(agent: AgentConfig, opts: AgentImportOptions): string | undefined {
    if (!agent.permissions.createNote) {
      this.deny(agent, 'import', 'exchange', opts.format, 403, 'FORBIDDEN', '無權匯入筆記')
    }
    if (!['markdown', 'json', 'zip'].includes(opts.format)) {
      throw new CoreError(422, 'INVALID_FORMAT', '不支援的匯入格式，請使用 markdown、json 或 zip')
    }
    if (opts.policy === 'overwrite' && !agent.permissions.editAny) {
      this.deny(agent, 'import', 'exchange', opts.format, 403, 'FORBIDDEN', '覆蓋既有筆記需要 editAny 權限')
    }
    if (opts.targetFolderId) {
      const folder = this.requireVisibleNote(agent, opts.targetFolderId, 'import', { allowFolder: true })
      if (!folder.folder) throw new CoreError(422, 'INVALID_ARGUMENT', 'targetFolderId 必須為資料夾')
      return opts.targetFolderId
    }
    // Auto-scope into first allowed folder when restricted
    return agent.allowedFolders[0]
  }

  private finishAgentImport(
    agent: AgentConfig,
    opts: AgentImportOptions,
    parsed: ParsedImportData,
  ): AgentImportResult {
    // 串流期間資料夾或權限可能已改變，寫入前再檢查一次
    const targetFolderId = this.checkAgentImport(agent, opts)
    const policy: ImportConflictPolicy = opts.policy || 'keep_both'
    // 不在本機與無權使用的原檔都回報為遺失，避免透露私密原檔是否存在
    const usable = (hash: string) =>
      canAgentSeeAsset(agent, this.lib.items, hash) ||
      (this.store.hasAssetFile(hash) && canAgentUseAsset(agent, this.lib.items, hash))
    // Preview only checks conflicts against notes visible to this Agent so hidden IDs are never leaked!
    const visibleItems = this.lib.items.filter((x) => canAgentSeeEntry(agent, this.lib.items, x))
    const preview = previewImport(this.store, visibleItems, parsed, usable)

    if (opts.dryRun) {
      return { dryRun: true, preview }
    }

    // Prevent overwriting notes invisible or locked to this Agent
    if (policy === 'overwrite') {
      for (const inc of parsed.items) {
        const existing = this.lib.items.find((x) => x.id === inc.id)
        if (existing) {
          if (!canAgentSeeEntry(agent, this.lib.items, existing) || existing.locked) {
            throw new CoreError(403, 'FORBIDDEN', '匯入包含不可覆蓋或已鎖定的筆記，已拒絕覆蓋')
          }
        }
      }
    }

    const { nextItems, result } = applyImport(this.store, this.lib.items, parsed, policy, actorOf(agent), {
      targetFolderId,
      allowPrivate: agent.permissions.createPrivate,
      usable,
      visible: (n) => canAgentSeeEntry(agent, this.lib.items, n),
    })
    const nextLib: Library = { ...this.lib, items: nextItems }
    this.store.save(nextLib, { actor: actorOf(agent), summary: `Agent 匯入 ${opts.format}` })
    this.lib = structuredClone(nextLib)
    this.bumpVersion()
    this.scheduleAutoSync()
    this.audit(
      actorOf(agent),
      'exchange.import',
      'exchange',
      opts.format,
      'ok',
      undefined,
      importSummary(result),
    )
    return { dryRun: false, preview, result }
  }

  agentBacklinks(agent: AgentConfig, noteId: string) {
    this.requireVisibleNote(agent, noteId, 'note.backlinks')
    return computeBacklinks(this.lib.items, noteId, { secret: this.store.secret, agent })
  }

  agentListTemplates(agent: AgentConfig) {
    if (!agent.permissions.read) this.deny(agent, 'template.list', 'system', '', 403, 'FORBIDDEN', '無權讀取範本')
    return this.store.templates.map((t) => ({
      id: t.id,
      name: t.name,
      description: t.description,
      scope: t.scope,
      tags: t.tags || [],
      blockCount: t.blocks.length,
      createdAt: t.createdAt,
    }))
  }

  agentApplyTemplate(
    agent: AgentConfig,
    templateId: string,
    opts: { parent?: string; targetNoteId?: string } = {},
  ) {
    if (!agent.permissions.createNote) {
      this.deny(agent, 'template.apply', 'note', templateId, 403, 'FORBIDDEN', '無權建立筆記')
    }
    const tpl = this.store.templates.find((t) => t.id === templateId)
    if (!tpl) throw new CoreError(404, 'NOT_FOUND', '找不到指定範本')
    const now = new Date()
    const expanded = this.instantiateTemplateBlocks(tpl.blocks, now, actorOf(agent))
    if (opts.targetNoteId) {
      const target = this.requireVisibleNote(agent, opts.targetNoteId, 'template.apply')
      this.assertIsNote(target)
      this.assertCanEditNote(agent, target, 'template.apply')
      const nextItems = change(
        this.lib.items,
        target.id,
        { blocks: normalize([...target.blocks, ...expanded]) },
        actorOf(agent),
      )
      const nextLib = { ...this.lib, items: nextItems }
      this.store.save(nextLib, { actor: actorOf(agent), summary: `套用範本「${tpl.name}」` })
      this.lib = nextLib
      return projectNoteForAgent(this.store.secret, agent, this.lib.items, this.lib.items.find((x) => x.id === target.id)!)
    }
    const parentId = opts.parent || (agent.allowedFolders[0] || '')
    if (parentId) this.requireNoteParent(agent, parentId, 'template.apply')
    const created = entry(parentId, false, expandTemplateTokens(tpl.titleTemplate || tpl.name, now), actorOf(agent))
    created.tags = [...(tpl.tags || [])]
    created.blocks = expanded
    const nextLib = { ...this.lib, items: [...this.lib.items, created] }
    this.store.save(nextLib, { actor: actorOf(agent), summary: `由範本「${tpl.name}」建立筆記` })
    this.lib = nextLib
    return projectNoteForAgent(this.store.secret, agent, this.lib.items, created)
  }

  agentListSavedSearches(agent: AgentConfig) {
    if (!agent.permissions.read) this.deny(agent, 'saved_search.list', 'search', '', 403, 'FORBIDDEN', '無權讀取已儲存搜尋')
    return structuredClone(this.store.savedSearches)
  }

  agentMergeTags(agent: AgentConfig, fromTag: string, toTag: string) {
    if (!agent.permissions.manageTags) {
      this.deny(agent, 'tag.merge', 'tag', fromTag, 403, 'FORBIDDEN', '無權管理標籤')
    }
    const from = fromTag.trim()
    const to = toTag.trim()
    if (!from || !to) throw new CoreError(422, 'INVALID_ARGUMENT', '標籤名稱不可為空')
    let affected = 0
    const nextItems = this.lib.items.map((n) => {
      if (n.folder || n.deletedAt || !matchesHierarchyTag(n.tags, from)) return n
      if (!canAgentSeeEntry(agent, this.lib.items, n) || n.locked) return n
      affected++
      const nextTags = [
        ...new Set(
          n.tags.map((t) =>
            t === from ? to : t.startsWith(from + '/') ? to + t.slice(from.length) : t,
          ),
        ),
      ]
      return { ...n, tags: nextTags, updated: Date.now(), updatedBy: agent.name, revision: uid() }
    })
    const nextLib = { ...this.lib, items: nextItems }
    this.store.save(nextLib, { actor: actorOf(agent), summary: `合併標籤 ${from} → ${to}` })
    this.lib = nextLib
    return { from, to, affected }
  }

  // =========================================================================
  // OpenAPI 3.1 Specification
  // =========================================================================

  buildOpenApiSpec(baseUrl: string) {
    return {
      openapi: '3.1.0',
      info: {
        title: 'My EHome Local Core API',
        version: '0.5.0',
        description:
          'Local-first, agent-friendly 個人多媒體筆記應用程式本機 REST API。所有端點僅監聽回環位址 (127.0.0.1)，並透過獨立 Bearer Token 執行細粒度隱私與權限投影。',
      },
      servers: [{ url: `${baseUrl}/api/v1` }],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer' },
        },
      },
      security: [{ bearerAuth: [] }],
      paths: {
        '/capabilities': { get: { summary: '探索核心版本、格式、確認門檻與目前 Agent 授權摘要' } },
        '/folders': {
          get: { summary: '列出可見資料夾' },
          post: { summary: '建立資料夾' },
        },
        '/folders/{id}': {
          patch: { summary: '更新資料夾名稱或位置' },
          delete: { summary: '將資料夾移至垃圾桶' },
        },
        '/tags': { get: { summary: '列出可見標籤與筆數' } },
        '/tags/{id}': {
          patch: { summary: '重新命名標籤' },
          delete: { summary: '從可見筆記移除標籤' },
        },
        '/search': { post: { summary: '於授權投影後執行全文與條件搜尋' } },
        '/notes': {
          get: { summary: '列出可見筆記' },
          post: { summary: '建立筆記（支援只寫私密內容）' },
        },
        '/notes/{id}': {
          get: { summary: '讀取筆記（支援 json、markdown、text、outline）' },
          patch: { summary: '更新筆記中繼資料（支援 If-Match、Idempotency-Key）' },
          delete: { summary: '將筆記移至垃圾桶' },
        },
        '/notes/{id}/blocks': { get: { summary: '列出筆記所有可見區塊' } },
        '/notes/{id}/blocks/{bid}': {
          get: { summary: '讀取單一區塊與目前修訂' },
          patch: { summary: '精準編輯區塊（replace_text、replace_block、move_block、set_private、unset_private、toggle_check）' },
        },
        '/notes/{id}/operations': {
          post: { summary: '批次對單篇筆記套用定位操作（append、prepend、insert_before、insert_after、delete_block、add_tags、set_property、link_notes、duplicate、merge_notes、split_note）' },
        },
        '/files': { post: { summary: '將已上傳的 assetId 放成獨立檔案（可指定 parent、title、description、tags、private）' } },
        '/files/{id}/content': { put: { summary: '以已上傳的 assetId 取代檔案內容並保留嵌入（支援 If-Match）' } },
        '/assets': { post: { summary: '上傳附件。大檔案請以原始位元組串流並在 X-Filename 提供檔名，JSON base64 上限 25 MB' } },
        '/assets/{id}': { get: { summary: '讀取可見附件中繼資料' } },
        '/assets/{id}/content': { get: { summary: '下載可見附件原檔（私密附件回傳 404）' } },
        '/notes/{id}/revisions': { get: { summary: '列出筆記歷史版本（需 readHistory 權限）' } },
        '/notes/{id}/revisions/{rev}': { get: { summary: '讀取指定歷史版本投影（套用當前與當時隱私限制）' } },
        '/notes/{id}/restore': { post: { summary: '還原至歷史版本並建立新修訂（不得移除後加私密保護）' } },
        '/batches': { post: { summary: '提交批次操作（dry_run、atomic、best_effort）' } },
        '/batches/{id}': { get: { summary: '查詢本人發起的操作群組狀態' } },
        '/batches/{id}/undo': { post: { summary: '復原操作群組並保留後續未衝突修改' } },
        '/exports': { post: { summary: '依 Agent 授權投影匯出 Markdown、JSON 或 ZIP（不含未授權私密原文與私密原檔，missing 列出不在本機的原檔）。raw 為 true 時直接串流檔案，超過 25 MB 時必須使用' } },
        '/imports': { post: { summary: '預覽或匯入 Markdown、JSON 或 ZIP（支援 dry_run、keep_both、skip、overwrite）。大型 ZIP 請以 application/octet-stream 串流，並將 format、policy、targetFolderId、dryRun 放在查詢參數' } },
        '/notes/{id}/backlinks': { get: { summary: '取得指向此筆記的授權可見反向連結（含連結、嵌入與關聯屬性）' } },
        '/templates': { get: { summary: '列出共用範本' } },
        '/templates/{id}/apply': { post: { summary: '套用範本並展開日期時間標記' } },
        '/saved-searches': { get: { summary: '列出已儲存複合搜尋條件' } },
        '/tags/merge': { post: { summary: '合併階層標籤與後代標籤' } },
      },
    }
  }
}
