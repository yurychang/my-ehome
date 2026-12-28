import { LibraryStore, type SyncBaseState } from './library.ts'
import {
  USER_ACTOR,
  below,
  entryAssets,
  formatBytes,
  blockRuns,
  validParent,
  label,
  normalize,
  runsToHtml,
  runsToText,
  uid,
  type Actor,
  type Asset,
  type AssetHolder,
  type AssetMeta,
  type AssetState,
  type Block,
  type Entry,
  type Library,
  type GDriveAuth,
  type GDriveAuthSummary,
  type SyncBlockDiff,
  type SyncConfig,
  type SyncConfigSummary,
  type SyncConflict,
  type SyncConflictResolution,
  type SyncFailedItem,
  type SyncInitialMode,
  type SyncPreview,
  type SyncStatus,
  type TombstoneRecord,
} from './model.ts'
import { rmSync } from 'node:fs'
import {
  MANIFEST_VERSION,
  GoogleDriveSyncProvider,
  SyncProviderError,
  createSyncProvider,
  type RemoteManifest,
  type RemoteNoteSummary,
  type SyncProvider,
} from './sync-provider.ts'
import { GoogleOAuthError, googleClient, refreshGoogleToken, type GoogleTokens } from './google-oauth.ts'

export const PLAINTEXT_SYNC_WARNING =
  '同步會將筆記與私密原文及私密標記以明文傳送至您選定的外部儲存來源，不額外加密，且無法保證提供者的歷史版本已清除原文。Agent 憑證、授權與本機外觀設定不會同步。'

/** 超過此大小的原檔改在背景傳輸，且只在需要時下載，避免一個大檔案擋住其他項目。 */
export const LARGE_ASSET_BYTES = 100 * 1024 * 1024

const SYNC_ACTOR: Actor = { type: 'user', id: 'sync', name: '同步合併' }

// ============================================================================
// Three-Way Merge Helpers (A13)
// ============================================================================

function blockSemanticKey(b: Block): string {
  return JSON.stringify({
    type: b.type,
    text: b.text,
    runs: b.runs || null,
    depth: b.depth,
    checked: b.checked ?? null,
    cells: b.cells || null,
    privateCells: b.privateCells || null,
    tableMeta: b.tableMeta || null,
    asset: b.asset ? { hash: b.asset.hash, name: b.asset.name, mime: b.asset.mime } : null,
    imageMeta: b.imageMeta || null,
    ocrText: b.ocrText || null,
    transcript: b.transcript || null,
    dateValue: b.dateValue || null,
    location: b.location || null,
    target: b.target || null,
    targetBlockId: b.targetBlockId || null,
    columns: b.columns ? b.columns.map((col) => col.map((sub) => [sub.id, blockSemanticKey(sub)])) : null,
    private: Boolean(b.private),
  })
}

function entrySemanticKey(e: Entry | null): string {
  if (!e) return 'NULL'
  return JSON.stringify({
    folder: e.folder,
    title: e.title,
    parent: e.parent,
    tags: [...e.tags].sort(),
    fav: e.fav,
    pinned: e.pinned,
    locked: Boolean(e.locked),
    archived: Boolean(e.archived),
    private: Boolean(e.private),
    deletedAt: e.deletedAt,
    properties: e.properties || null,
    typedProperties: e.typedProperties || null,
    pageMeta: e.pageMeta || null,
    file: e.file ? [e.file.hash, e.file.name] : null,
    description: e.description || '',
    purgedContent: [...(e.purgedContent || [])].sort(),
    blocks: e.blocks.map((b) => [b.id, blockSemanticKey(b)]),
  })
}

function isSameTextIgnoringPrivacy(a: Block, b: Block): boolean {
  return (
    a.type === b.type &&
    a.text === b.text &&
    a.depth === b.depth &&
    (a.checked ?? false) === (b.checked ?? false) &&
    JSON.stringify(a.cells || null) === JSON.stringify(b.cells || null) &&
    (a.asset?.hash || '') === (b.asset?.hash || '') &&
    (a.target || '') === (b.target || '')
  )
}

/**
 * When privacy flags compete on otherwise identical content, adopt the stricter privacy boundary (sync.md).
 */
function mergeStricterPrivacyBlock(local: Block, remote: Block): Block {
  const merged: Block = structuredClone(local)
  merged.private = Boolean(local.private || remote.private)
  if (local.runs?.some((r) => r.privateId) || remote.runs?.some((r) => r.privateId)) {
    // Prefer whichever side has more private coverage on the same text
    const lPrivChars = blockRuns(local)
      .filter((r) => r.privateId)
      .reduce((acc, r) => acc + r.text.length, 0)
    const rPrivChars = blockRuns(remote)
      .filter((r) => r.privateId)
      .reduce((acc, r) => acc + r.text.length, 0)
    const chosen = rPrivChars > lPrivChars ? blockRuns(remote) : blockRuns(local)
    merged.runs = structuredClone(chosen)
    merged.text = runsToText(merged.runs)
    merged.html = runsToHtml(merged.runs)
  }
  merged.revision = uid()
  return merged
}

export type ThreeWayMergeResult =
  | { kind: 'merged'; entry: Entry }
  | { kind: 'delete' }
  | { kind: 'conflict'; reason: string; blockDiffs: SyncBlockDiff[] }

export function threeWayMergeEntry(
  base: Entry | null,
  local: Entry | null,
  remote: Entry | null,
): ThreeWayMergeResult {
  // Both deleted or identical
  if (!local && !remote) return { kind: 'delete' }
  if (local && remote && entrySemanticKey(local) === entrySemanticKey(remote)) {
    return { kind: 'merged', entry: structuredClone(local) }
  }

  // Only one side changed relative to base
  if (base) {
    const localUnchanged = entrySemanticKey(local) === entrySemanticKey(base)
    const remoteUnchanged = entrySemanticKey(remote) === entrySemanticKey(base)
    if (localUnchanged && !remoteUnchanged) {
      return remote ? { kind: 'merged', entry: structuredClone(remote) } : { kind: 'delete' }
    }
    if (remoteUnchanged && !localUnchanged) {
      return local ? { kind: 'merged', entry: structuredClone(local) } : { kind: 'delete' }
    }
  } else {
    if (!local && remote) return { kind: 'merged', entry: structuredClone(remote) }
    if (local && !remote) return { kind: 'merged', entry: structuredClone(local) }
  }

  // Delete vs Modify conflict (either hard deletion or one trashed while other edited)
  if (!local || !remote) {
    return {
      kind: 'conflict',
      reason: !local ? '本機已刪除，但遠端有新修改' : '遠端已刪除，但本機有新修改',
      blockDiffs: [
        {
          blockId: 'entry',
          kind: !local ? 'deleted_local' : 'deleted_remote',
          localText: local ? label(local) : '（已刪除）',
          remoteText: remote ? label(remote) : '（已刪除）',
        },
      ],
    }
  }

  const localTrashed = Boolean(local.deletedAt)
  const remoteTrashed = Boolean(remote.deletedAt)
  if (localTrashed !== remoteTrashed) {
    const trashedSide = localTrashed ? '本機移入垃圾桶' : '遠端移入垃圾桶'
    const liveSide = localTrashed ? '遠端仍有修改' : '本機仍有修改'
    return {
      kind: 'conflict',
      reason: `${trashedSide}，但${liveSide}`,
      blockDiffs: [
        {
          blockId: 'entry',
          kind: localTrashed ? 'deleted_local' : 'deleted_remote',
          localText: localTrashed ? '（垃圾桶）' : local.title || label(local),
          remoteText: remoteTrashed ? '（垃圾桶）' : remote.title || label(remote),
        },
      ],
    }
  }

  // Both alive & both modified -> attempt lossless field + block merge!
  const diffs: SyncBlockDiff[] = []
  const merged = structuredClone(local)

  // Helper for scalar fields
  const mergeField = <K extends keyof Entry>(field: K, fieldLabel: string) => {
    const bv = base ? base[field] : undefined
    const lv = local[field]
    const rv = remote[field]
    if (JSON.stringify(lv) === JSON.stringify(rv)) {
      merged[field] = structuredClone(lv)
      return
    }
    if (base && JSON.stringify(lv) === JSON.stringify(bv)) {
      merged[field] = structuredClone(rv)
      return
    }
    if (base && JSON.stringify(rv) === JSON.stringify(bv)) {
      merged[field] = structuredClone(lv)
      return
    }
    // Special rule: stricter privacy/lock wins automatically if competing
    if (field === 'private') {
      merged.private = Boolean(local.private || remote.private)
      return
    }
    diffs.push({
      blockId: `meta:${String(field)}`,
      kind: 'meta',
      localText: `${fieldLabel}: ${String(lv ?? '')}`,
      remoteText: `${fieldLabel}: ${String(rv ?? '')}`,
    })
  }

  mergeField('title', '標題')
  mergeField('parent', '歸屬位置')
  mergeField('archived', '封存狀態')
  mergeField('locked', '鎖定狀態')
  mergeField('private', '私密狀態')
  mergeField('description', '說明')

  const content = (e: Entry | null) => (e?.file ? `${e.file.hash} ${e.file.name}` : '')
  if (content(local) !== content(remote)) {
    if (base && content(local) === content(base)) merged.file = structuredClone(remote.file)
    else if (!base || content(remote) !== content(base)) {
      const show = (e: Entry) => (e.file ? `內容: ${e.file.name} (${formatBytes(e.file.size)})` : '內容: 無')
      diffs.push({ blockId: 'meta:file', kind: 'meta', localText: show(local), remoteText: show(remote) })
    }
  }
  const purged = new Set([...(local.purgedContent || []), ...(remote.purgedContent || [])])
  if (merged.file) purged.delete(merged.file.hash)
  if (purged.size) merged.purgedContent = [...purged]
  else delete merged.purgedContent

  // Merge tags as union of additions minus removals from base
  if (base) {
    const baseTags = new Set(base.tags)
    const localTags = new Set(local.tags)
    const remoteTags = new Set(remote.tags)
    const resultTags = new Set<string>()
    for (const t of new Set([...baseTags, ...localTags, ...remoteTags])) {
      const inB = baseTags.has(t)
      const inL = localTags.has(t)
      const inR = remoteTags.has(t)
      if (inL && inR) resultTags.add(t)
      else if (!inB && (inL || inR)) resultTags.add(t) // newly added on either side
      // if inB and removed on either side -> stays removed
    }
    merged.tags = [...resultTags]
  } else {
    merged.tags = [...new Set([...local.tags, ...remote.tags])]
  }

  // Block-level three-way merge
  const baseBlocks = base?.blocks || []
  const baseMap = new Map(baseBlocks.map((b) => [b.id, b]))
  const localMap = new Map(local.blocks.map((b) => [b.id, b]))
  const remoteMap = new Map(remote.blocks.map((b) => [b.id, b]))

  const baseOrder = baseBlocks.map((b) => b.id)
  const localOrder = local.blocks.map((b) => b.id)
  const remoteOrder = remote.blocks.map((b) => b.id)

  // Check if both sides reordered existing shared blocks differently
  const sharedBaseIds = baseOrder.filter((id) => localMap.has(id) && remoteMap.has(id))
  const localSharedOrder = localOrder.filter((id) => sharedBaseIds.includes(id))
  const remoteSharedOrder = remoteOrder.filter((id) => sharedBaseIds.includes(id))
  const localReordered = JSON.stringify(localSharedOrder) !== JSON.stringify(sharedBaseIds)
  const remoteReordered = JSON.stringify(remoteSharedOrder) !== JSON.stringify(sharedBaseIds)

  if (localReordered && remoteReordered && JSON.stringify(localSharedOrder) !== JSON.stringify(remoteSharedOrder)) {
    diffs.push({
      blockId: 'order',
      kind: 'meta',
      localText: '本機調整了區塊順序',
      remoteText: '遠端調整了不同區塊順序',
    })
  }

  // Choose base skeleton order (the side that reordered, or local if neither/both same)
  const primaryOrder = remoteReordered && !localReordered ? remoteOrder : localOrder
  const secondaryOrder = remoteReordered && !localReordered ? localOrder : remoteOrder

  const resolvedMap = new Map<string, Block>()
  const allIds = new Set([...baseOrder, ...localOrder, ...remoteOrder])

  for (const bid of allIds) {
    const bb = baseMap.get(bid)
    const lb = localMap.get(bid)
    const rb = remoteMap.get(bid)

    if (lb && rb) {
      if (blockSemanticKey(lb) === blockSemanticKey(rb)) {
        resolvedMap.set(bid, structuredClone(lb))
      } else if (bb && blockSemanticKey(lb) === blockSemanticKey(bb)) {
        resolvedMap.set(bid, structuredClone(rb))
      } else if (bb && blockSemanticKey(rb) === blockSemanticKey(bb)) {
        resolvedMap.set(bid, structuredClone(lb))
      } else if (isSameTextIgnoringPrivacy(lb, rb)) {
        // Privacy flag competition on identical content -> keep stricter privacy
        resolvedMap.set(bid, mergeStricterPrivacyBlock(lb, rb))
      } else {
        diffs.push({
          blockId: bid,
          kind: 'modified',
          localText: lb.text || lb.asset?.name || `[${lb.type}]`,
          remoteText: rb.text || rb.asset?.name || `[${rb.type}]`,
        })
      }
    } else if (lb && !rb) {
      if (!bb) {
        // Newly added locally
        resolvedMap.set(bid, structuredClone(lb))
      } else if (blockSemanticKey(lb) === blockSemanticKey(bb)) {
        // Unchanged locally, deleted remotely -> delete
      } else {
        // Modified locally, deleted remotely -> conflict!
        diffs.push({
          blockId: bid,
          kind: 'deleted_remote',
          localText: lb.text || lb.asset?.name || `[${lb.type}]`,
          remoteText: '（已刪除）',
        })
      }
    } else if (!lb && rb) {
      if (!bb) {
        // Newly added remotely
        resolvedMap.set(bid, structuredClone(rb))
      } else if (blockSemanticKey(rb) === blockSemanticKey(bb)) {
        // Unchanged remotely, deleted locally -> delete
      } else {
        // Deleted locally, modified remotely -> conflict!
        diffs.push({
          blockId: bid,
          kind: 'deleted_local',
          localText: '（已刪除）',
          remoteText: rb.text || rb.asset?.name || `[${rb.type}]`,
        })
      }
    }
  }

  if (diffs.length > 0) {
    return {
      kind: 'conflict',
      reason: diffs.some((d) => d.kind === 'deleted_local' || d.kind === 'deleted_remote')
        ? '同一區塊在一端修改、另一端刪除'
        : '雙端同時修改同一片段或欄位',
      blockDiffs: diffs,
    }
  }

  // Reconstruct ordered block list preserving anchor insertions from secondaryOrder
  const finalOrder: string[] = []
  for (const id of primaryOrder) {
    if (resolvedMap.has(id)) finalOrder.push(id)
  }
  for (let i = 0; i < secondaryOrder.length; i++) {
    const id = secondaryOrder[i]
    if (!resolvedMap.has(id) || finalOrder.includes(id)) continue
    // Find nearest preceding anchor in secondaryOrder that exists in finalOrder
    let insertAt = finalOrder.length
    for (let j = i - 1; j >= 0; j--) {
      const anchorIdx = finalOrder.indexOf(secondaryOrder[j])
      if (anchorIdx >= 0) {
        insertAt = anchorIdx + 1
        break
      }
    }
    finalOrder.splice(insertAt, 0, id)
  }

  merged.blocks = merged.folder || merged.file
    ? []
    : normalize(finalOrder.map((id) => resolvedMap.get(id)!))
  merged.updated = Math.max(local.updated, remote.updated, Date.now())
  merged.updatedBy = SYNC_ACTOR.name
  merged.parentRevisions = [...new Set([local.revision, remote.revision])]
  merged.revision = uid()

  return { kind: 'merged', entry: merged }
}

// ============================================================================
// Sync Engine (A12, A13, A14, A15)
// ============================================================================

function summarizeGDriveAuth(auth: GDriveAuth | null): GDriveAuthSummary {
  return {
    available: Boolean(googleClient()),
    signedIn: Boolean(auth),
    accountName: auth?.accountName || '',
  }
}

export function summarizeSyncConfig(cfg: SyncConfig, auth: GDriveAuth | null = null): SyncConfigSummary {
  return {
    provider: cfg.provider,
    autoSync: cfg.autoSync,
    paused: cfg.paused,
    downloadMode: cfg.downloadMode,
    pinnedOfflineIds: [...cfg.pinnedOfflineIds],
    plaintextAcknowledged: cfg.plaintextAcknowledged,
    ...(cfg.folder ? { folder: { path: cfg.folder.path } } : {}),
    ...(cfg.github
      ? {
          github: {
            owner: cfg.github.owner,
            repo: cfg.github.repo,
            branch: cfg.github.branch || 'main',
            private: cfg.github.private !== false,
            hasToken: Boolean(cfg.github.token),
            ...(cfg.github.apiBaseUrl ? { apiBaseUrl: cfg.github.apiBaseUrl } : {}),
          },
        }
      : {}),
    ...(cfg.gdrive
      ? {
          gdrive: {
            folderId: cfg.gdrive.folderId,
            folderName: cfg.gdrive.folderName,
            hasToken: Boolean(cfg.gdrive.accessToken || auth),
            ...(cfg.gdrive.apiBaseUrl ? { apiBaseUrl: cfg.gdrive.apiBaseUrl } : {}),
          },
        }
      : {}),
    gdriveAuth: summarizeGDriveAuth(auth),
  }
}

export class SyncEngine {
  private store: LibraryStore
  private config: SyncConfig
  private baseState: SyncBaseState
  private conflicts: SyncConflict[]
  private syncing = false
  private lastError: string | null = null
  private failedItems: SyncFailedItem[] = []
  /** 背景傳輸中的大型原檔。 */
  private uploads = new Set<string>()
  private downloads = new Map<string, Promise<void>>()
  /** 更換或關閉同步方式時中止所有背景傳輸。 */
  private transfers = new AbortController()
  /** 背景上傳完成後需要再同步一次，讓其他裝置知道可以下載。 */
  onUploaded?: () => void
  largeAssetBytes = LARGE_ASSET_BYTES
  private gdriveAuth: GDriveAuth | null
  private gdriveRefresh: Promise<string> | null = null
  /** Google 端點，測試時可改指向模擬伺服器。 */
  googleEndpoints: { tokenUrl?: string; apiBaseUrl?: string } = {}
  /** Optional custom provider factory override for testing fault injection. */
  providerFactory?: (cfg: SyncConfig) => SyncProvider | null

  constructor(store: LibraryStore) {
    this.store = store
    this.config = store.loadSyncConfig()
    this.baseState = store.loadSyncBase()
    this.conflicts = store.loadConflicts()
    this.gdriveAuth = store.loadGDriveAuth()
  }

  getConfig(): SyncConfig {
    return structuredClone(this.config)
  }

  getConfigSummary(): SyncConfigSummary {
    return summarizeSyncConfig(this.config, this.gdriveAuth)
  }

  getConflicts(): SyncConflict[] {
    return structuredClone(this.conflicts)
  }

  private buildProvider(cfg: SyncConfig = this.config): SyncProvider | null {
    if (this.providerFactory) return this.providerFactory(cfg)
    return createSyncProvider(cfg, this.gdriveAuth ? (rejected) => this.gdriveToken(rejected) : undefined, {
      get: (hash) => this.store.loadDriveUploads()[hash],
      set: (hash, url) => {
        const { [hash]: _old, ...rest } = this.store.loadDriveUploads()
        this.store.saveDriveUploads(url ? { ...rest, [hash]: url } : rest)
      },
    })
  }

  private stopTransfers() {
    this.transfers.abort(new Error('同步設定已變更'))
    this.transfers = new AbortController()
    this.uploads.clear()
    this.downloads.clear()
    this.store.saveDriveUploads({})
  }

  /** 結束程式前中止背景傳輸。續傳資訊保留到下次同步。 */
  close() {
    this.onUploaded = undefined
    this.transfers.abort(new Error('核心已關閉'))
  }

  private isLarge(asset: Pick<Asset, 'hash' | 'size'>): boolean {
    return (this.store.assetsMeta[asset.hash]?.size || asset.size || 0) > this.largeAssetBytes
  }

  private uploadInBackground(provider: SyncProvider, meta: AssetMeta) {
    const { hash } = meta
    if (this.uploads.has(hash)) return
    this.uploads.add(hash)
    const { signal } = this.transfers
    void (async () => {
      let done = false
      try {
        await provider.writeAsset(hash, this.store.asset(hash), meta, signal)
        // 上傳期間已永久刪除時不留下無人使用的副本
        if (this.store.hasAssetFile(hash)) done = true
        else await provider.deleteAsset(hash)
      } catch {
        // 仍標示為僅在本機，下次同步會再嘗試
      }
      if (signal.aborted) return
      this.uploads.delete(hash)
      if (done) this.onUploaded?.()
    })()
  }

  private async fetchAsset(provider: SyncProvider, hash: string, meta?: Partial<AssetMeta>): Promise<boolean> {
    const tmp = this.store.incomingPath()
    try {
      if (!(await provider.readAsset(hash, tmp, this.transfers.signal))) return false
      this.store.adoptAsset(tmp, hash, meta)
      return true
    } finally {
      rmSync(tmp, { force: true })
    }
  }

  private downloadInBackground(provider: SyncProvider, hash: string, meta?: AssetMeta) {
    if (this.downloads.has(hash)) return
    const { signal } = this.transfers
    const job = this.fetchAsset(provider, hash, meta)
      .then((ok) => {
        if (!ok) throw new SyncProviderError('ASSET_NOT_FOUND', '遠端找不到附件原檔', true)
      })
      .catch((err) => {
        if (signal.aborted) return
        const reason = err instanceof Error ? err.message : String(err)
        this.failedItems = [...this.failedItems, { kind: 'asset', id: hash, name: meta?.name, reason }]
        this.lastError = `無法下載「${meta?.name || hash.slice(0, 12)}」: ${reason}`
      })
      .finally(() => {
        if (!signal.aborted) this.downloads.delete(hash)
      })
    this.downloads.set(hash, job)
  }

  /** 遠端已知的原檔狀態，供重新啟動後判斷缺少的原檔在哪裡。 */
  private rememberAssets(assetsMeta: Record<string, AssetMeta>): Record<string, AssetHolder | null> {
    for (const [hash, meta] of Object.entries(assetsMeta)) this.store.assetsMeta[hash] = meta
    return Object.fromEntries(Object.entries(assetsMeta).map(([hash, meta]) => [hash, meta.holder || null]))
  }

  /**
   * 上傳遠端還沒有的原檔。無法上傳的記下持有裝置，資訊照常同步。
   * 只有暫時性的失敗才列入 failed，等下次重試。
   */
  private async publishAssets(
    provider: SyncProvider,
    items: Entry[],
    assetsMeta: Record<string, AssetMeta>,
    failed: SyncFailedItem[],
  ): Promise<{ changed: boolean; background: AssetMeta[] }> {
    const me = this.store.device
    const background: AssetMeta[] = []
    const seen = new Set<string>()
    let changed = false
    for (const asset of items.flatMap((n) => this.publishedAssets(n))) {
      const { hash } = asset
      const known = assetsMeta[hash]
      if (seen.has(hash) || (known && !known.holder) || !this.store.hasAssetFile(hash)) continue
      seen.add(hash)
      const { holder: _holder, ...rest } = known || this.store.getAssetMeta(hash)!
      const meta: AssetMeta = { ...rest, name: known?.name || asset.name, mime: known?.mime || asset.mime }
      const keepHere = () => {
        if (known?.holder) return
        assetsMeta[hash] = { ...meta, holder: me }
        changed = true
      }
      if ((meta.size || 0) > provider.maxAssetBytes) {
        keepHere()
        continue
      }
      try {
        if (!(await provider.hasAsset(hash))) {
          if (this.isLarge(meta)) {
            keepHere()
            background.push(meta)
            continue
          }
          await provider.writeAsset(hash, this.store.asset(hash), meta)
        }
        assetsMeta[hash] = meta
        changed = true
      } catch (err) {
        if (err instanceof SyncProviderError && ['ASSET_TOO_LARGE', 'STORAGE_FULL'].includes(err.code)) keepHere()
        else {
          failed.push({
            kind: 'asset',
            id: hash,
            name: asset.name,
            reason: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }
    return { changed, background }
  }

  /** 項目目前引用的原檔。檔案另含歷史版本，其他裝置才能還原。 */
  private publishedAssets(n: Entry): Asset[] {
    if (!n.file) return entryAssets(n)
    const old = this.store.loadRevisions(n.id).flatMap((r) => (r.snapshot.file ? [r.snapshot.file] : []))
    return [n.file, ...old.filter((a) => !n.purgedContent?.includes(a.hash))]
  }

  /** 沒有列出的原檔可在本機直接開啟，且已同步或未啟用同步。 */
  private assetState(asset: Asset): AssetState | undefined {
    const { hash } = asset
    const off = this.config.provider === 'none'
    const known = this.baseState.remoteAssets
    const holder = known?.[hash]
    const mine = holder?.id === this.store.device.id
    const info = { name: asset.name, size: asset.size }
    if (this.store.hasAssetFile(hash)) {
      if (off || !mine) return undefined
      return { state: this.uploads.has(hash) ? 'uploading' : 'local_only', ...info }
    }
    if (this.downloads.has(hash)) return { state: 'downloading', ...info }
    if (off) return { state: 'absent', ...info }
    if (holder && !mine) return { state: 'elsewhere', device: holder.name, ...info }
    return { state: known && (mine || !(hash in known)) ? 'deleted' : 'pending', ...info }
  }

  private computeAssetStates(items: Entry[]): Record<string, AssetState> {
    const out: Record<string, AssetState> = {}
    for (const n of items) {
      if (n.deletedAt) continue
      for (const asset of entryAssets(n)) {
        if (out[asset.hash]) continue
        const state = this.assetState(asset)
        if (state) out[asset.hash] = state
      }
    }
    return out
  }

  /** 取得有效的 Google 憑證，到期前一分鐘或遭拒時自動換發。 */
  private async gdriveToken(rejected?: string): Promise<string> {
    const auth = this.gdriveAuth
    if (!auth) throw new SyncProviderError('AUTH_FAILED', '請先登入 Google Drive', false)
    if (auth.accessToken !== rejected && auth.expiresAt - 60_000 > Date.now()) return auth.accessToken
    this.gdriveRefresh ??= this.refreshGDriveAuth(auth).finally(() => {
      this.gdriveRefresh = null
    })
    return this.gdriveRefresh
  }

  private async refreshGDriveAuth(auth: GDriveAuth): Promise<string> {
    const client = googleClient()
    if (!client) throw new SyncProviderError('INVALID_CONFIG', '此版本尚未設定 Google 登入用戶端', false)
    try {
      const tokens = await refreshGoogleToken(client, auth.refreshToken, this.googleEndpoints.tokenUrl)
      // 換發期間若已登出或換帳號，不可寫回舊憑證
      if (this.gdriveAuth === auth) {
        this.gdriveAuth = { ...auth, ...tokens }
        this.store.saveGDriveAuth(this.gdriveAuth)
      }
      return tokens.accessToken
    } catch (err) {
      if (err instanceof GoogleOAuthError && err.reauth) {
        throw new SyncProviderError('AUTH_FAILED', 'Google Drive 登入已失效，請到「設定 → 同步」重新登入', false)
      }
      throw new SyncProviderError('NETWORK_ERROR', err instanceof Error ? err.message : String(err), true)
    }
  }

  /**
   * 儲存瀏覽器登入取得的憑證。換成不同帳號時先關閉原同步，
   * 避免以舊帳號的共同祖先比對新帳號，誤將本機筆記視為遠端已刪除。
   */
  async setGDriveAuth(tokens: GoogleTokens): Promise<{ auth: GDriveAuthSummary; accountChanged: boolean }> {
    if (!tokens?.accessToken || !tokens.refreshToken || !Number.isFinite(tokens.expiresAt)) {
      throw new SyncProviderError('INVALID_CONFIG', 'Google 登入資料不完整', false)
    }
    const account = await new GoogleDriveSyncProvider({
      folderId: '',
      folderName: '',
      accessToken: tokens.accessToken,
      apiBaseUrl: this.googleEndpoints.apiBaseUrl,
    }).account()
    while (this.syncing) await new Promise((r) => setTimeout(r, 50))

    const accountChanged = this.config.provider === 'gdrive' && this.gdriveAuth?.accountId !== account.id
    if (accountChanged) this.disconnect()
    this.gdriveAuth = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      accountId: account.id,
      accountName: account.name,
    }
    this.store.saveGDriveAuth(this.gdriveAuth)
    return { auth: summarizeGDriveAuth(this.gdriveAuth), accountChanged }
  }

  computePendingChanges(items: Entry[]): number {
    if (this.config.provider === 'none') return 0
    let count = 0
    const base = this.baseState.baseEntries
    const curIds = new Set<string>()
    for (const n of items) {
      curIds.add(n.id)
      const b = base[n.id]
      if (!b || b.revision !== n.revision) count++
    }
    for (const id of Object.keys(base)) {
      if (!curIds.has(id)) count++
    }
    return count
  }

  getStatus(items: Entry[], libraryVersion = 0): SyncStatus {
    const assetStates = this.computeAssetStates(items)
    const pendingChanges = this.computePendingChanges(items)
    let state: SyncStatus['state'] = 'idle'
    if (this.config.provider === 'none') state = 'disabled'
    else if (this.syncing) state = 'syncing'
    else if (this.config.paused) state = 'paused'
    else if (this.lastError || this.failedItems.length > 0) state = 'error'
    else if (this.conflicts.length > 0) state = 'conflict'

    return {
      provider: this.config.provider,
      state,
      autoSync: this.config.autoSync,
      paused: this.config.paused,
      downloadMode: this.config.downloadMode,
      lastSyncedAt: this.baseState.lastSyncedAt,
      pendingChanges,
      conflictCount: this.conflicts.length,
      missingAssets: Object.keys(assetStates).filter((h) => !this.store.hasAssetFile(h)),
      assetStates,
      failedItems: structuredClone(this.failedItems),
      lastError: this.lastError,
      plaintextAcknowledged: this.config.plaintextAcknowledged,
      libraryVersion,
    }
  }

  updateOptions(patch: {
    autoSync?: boolean
    downloadMode?: SyncConfig['downloadMode']
    pinnedOfflineIds?: string[]
  }): SyncConfigSummary {
    this.config = {
      ...this.config,
      ...(patch.autoSync !== undefined ? { autoSync: patch.autoSync } : {}),
      ...(patch.downloadMode !== undefined ? { downloadMode: patch.downloadMode } : {}),
      ...(patch.pinnedOfflineIds !== undefined ? { pinnedOfflineIds: [...new Set(patch.pinnedOfflineIds)] } : {}),
    }
    this.store.saveSyncConfig(this.config)
    return this.getConfigSummary()
  }

  pause(): void {
    this.config = { ...this.config, paused: true }
    this.store.saveSyncConfig(this.config)
  }

  resume(): void {
    this.config = { ...this.config, paused: false }
    this.store.saveSyncConfig(this.config)
  }

  disconnect(): void {
    this.stopTransfers()
    this.gdriveAuth = null
    this.store.saveGDriveAuth(null)
    this.config = {
      provider: 'none',
      autoSync: true,
      paused: false,
      downloadMode: 'full',
      pinnedOfflineIds: [],
      plaintextAcknowledged: false,
    }
    this.store.saveSyncConfig(this.config)
    this.baseState = { lastSyncedAt: null, baseEntries: {}, baseTombstones: {}, remoteEtag: null, pendingOpIds: [] }
    this.store.saveSyncBase(this.baseState)
    this.conflicts = []
    this.store.saveConflicts([])
    this.lastError = null
    this.failedItems = []
  }

  /**
   * Preview initial connection differences before committing sync (A12).
   */
  async previewConnection(cfg: SyncConfig, localLib: Library): Promise<SyncPreview> {
    const provider = this.buildProvider(cfg)
    if (!provider) {
      throw new SyncProviderError('INVALID_CONFIG', '請選擇有效的同步來源', false)
    }
    await provider.checkConnection()
    const { manifest } = await provider.readManifest()
    const remoteNotes = manifest?.notes || {}
    const localMap = new Map(localLib.items.map((n) => [n.id, n]))

    const localOnly: SyncPreview['localOnly'] = []
    const remoteOnly: SyncPreview['remoteOnly'] = []
    const bothModified: SyncPreview['bothModified'] = []
    const sameNameDifferentId: SyncPreview['sameNameDifferentId'] = []

    for (const l of localLib.items) {
      if (!remoteNotes[l.id]) {
        localOnly.push({ id: l.id, title: label(l), folder: l.folder })
      } else if (remoteNotes[l.id].revision !== l.revision) {
        bothModified.push({ id: l.id, title: label(l) })
      }
    }

    for (const [rid, rn] of Object.entries(remoteNotes)) {
      if (!localMap.has(rid)) {
        remoteOnly.push({ id: rid, title: rn.title || '未命名', folder: rn.folder })
        // Detect same-name different-ID pairs (A12: default merge keeps both!)
        const sameName = localLib.items.find(
          (l) => !l.deletedAt && l.folder === rn.folder && (l.title.trim() || label(l)) === rn.title.trim() && rn.title.trim() !== '',
        )
        if (sameName) {
          sameNameDifferentId.push({
            localId: sameName.id,
            remoteId: rid,
            title: rn.title,
          })
        }
      }
    }

    const remoteAssets = manifest?.assetsMeta || {}
    let assetsTotalBytes = 0
    let pendingDownloadAssets = 0
    let pendingDownloadBytes = 0
    for (const meta of Object.values(remoteAssets)) {
      assetsTotalBytes += meta.size || 0
      if (!this.store.hasAssetFile(meta.hash)) {
        pendingDownloadAssets++
        pendingDownloadBytes += meta.size || 0
      }
    }

    return {
      provider: cfg.provider,
      plaintextWarning: PLAINTEXT_SYNC_WARNING,
      localOnly,
      remoteOnly,
      sameNameDifferentId,
      bothModified,
      toOverwriteLocal: remoteOnly.length + bothModified.length,
      toOverwriteRemote: localOnly.length + bothModified.length,
      toDeleteLocal: localOnly.length,
      toDeleteRemote: remoteOnly.length,
      assetsTotalBytes,
      pendingDownloadAssets,
      pendingDownloadBytes,
      oversized: this.oversizedAssets(localLib.items, provider.maxAssetBytes),
      unavailable: new Set(
        localLib.items
          .flatMap((n) => entryAssets(n))
          .map((a) => a.hash)
          .filter((h) => !this.store.hasAssetFile(h) && !remoteAssets[h]),
      ).size,
    }
  }

  private oversizedAssets(items: Entry[], limit: number): SyncPreview['oversized'] {
    const found = new Map<string, { name: string; size: number }>()
    for (const n of items) {
      for (const a of entryAssets(n)) {
        const size = this.store.getAssetMeta(a.hash)?.size || a.size || 0
        if (size > limit && this.store.hasAssetFile(a.hash)) found.set(a.hash, { name: a.name, size })
      }
    }
    return [...found.values()]
  }

  /**
   * Connects to a sync provider with merge or one-way overwrite (creating mandatory recovery point first!).
   */
  async connect(
    cfg: SyncConfig,
    mode: SyncInitialMode,
    localLib: Library,
    saveLibrary: (next: Library, summary: string) => void,
    latestLibrary: () => Library = () => localLib,
  ): Promise<{ library: Library; recoveryPointId?: string }> {
    if (cfg.provider === 'none') {
      this.disconnect()
      return { library: localLib }
    }
    if (!cfg.plaintextAcknowledged) {
      throw new SyncProviderError(
        'PLAINTEXT_ACK_REQUIRED',
        '請先閱讀並確認明文同步風險提示後再啟用同步。',
        false,
      )
    }

    const provider = this.buildProvider(cfg)
    if (!provider) throw new SyncProviderError('INVALID_CONFIG', '無效的同步提供者', false)
    await provider.checkConnection()

    let recoveryPointId: string | undefined
    if (mode === 'push_overwrite' || mode === 'pull_overwrite') {
      // A12: Mandatory recovery point BEFORE one-way overwrite; abort if creation fails!
      try {
        const rp = this.store.createRecoveryPoint(
          localLib,
          mode === 'push_overwrite' ? '本機單向覆蓋遠端前復原點' : '遠端單向覆蓋本機前復原點',
          cfg.provider,
        )
        recoveryPointId = rp.id
      } catch (err) {
        throw new SyncProviderError(
          'RECOVERY_POINT_FAILED',
          `無法建立復原點，已停止單向覆蓋: ${err instanceof Error ? err.message : String(err)}`,
          false,
        )
      }
    }

    // Save config & reset base state for fresh connection
    this.stopTransfers()
    this.config = structuredClone({ ...cfg, paused: false })
    this.store.saveSyncConfig(this.config)
    this.baseState = { lastSyncedAt: null, baseEntries: {}, baseTombstones: {}, remoteEtag: null, pendingOpIds: [] }
    this.conflicts = []
    this.store.saveConflicts([])
    this.lastError = null
    this.failedItems = []

    if (mode === 'push_overwrite') {
      const nextLib = await this.executePushOverwrite(provider, localLib)
      return { library: nextLib, recoveryPointId }
    }
    if (mode === 'pull_overwrite') {
      const nextLib = await this.executePullOverwrite(provider, localLib, saveLibrary)
      return { library: nextLib, recoveryPointId }
    }

    // Default: ID-based merge (same-name different-ID both preserved!)
    const nextLib = await this.runSync(localLib, saveLibrary, true, latestLibrary)
    return { library: nextLib, recoveryPointId }
  }

  private collectRequiredDownloadHashes(items: Entry[]): Set<string> {
    const pinned = new Set<string>()
    for (const pid of this.config.pinnedOfflineIds) {
      for (const id of below(items, pid)) pinned.add(id)
    }
    // 常駐筆記嵌入的檔案也要能離線開啟
    for (const n of items) {
      if (pinned.has(n.id)) for (const b of n.blocks) if (b.type === 'embed' && b.target) pinned.add(b.target)
    }
    const need = new Set<string>()
    for (const n of items) {
      if (n.deletedAt) continue
      for (const asset of entryAssets(n)) {
        if (pinned.has(n.id) || (this.config.downloadMode === 'full' && !this.isLarge(asset))) need.add(asset.hash)
      }
    }
    return need
  }

  private async executePushOverwrite(provider: SyncProvider, localLib: Library): Promise<Library> {
    this.syncing = true
    try {
      const { manifest: oldRemote, etag } = await provider.readManifest()
      const failed: SyncFailedItem[] = []

      // 1. Upload assets first (sync.md step 4)
      // 本機歷史仍會用到的遠端原檔繼續保留，其餘在清單寫入後刪除
      const remoteAssets = oldRemote?.assetsMeta || {}
      const used = this.store.referencedAssets(Object.keys(remoteAssets), localLib.items)
      const assetsMeta: Record<string, AssetMeta> = Object.fromEntries(
        Object.entries(remoteAssets).filter(([hash]) => used.has(hash)),
      )
      const { background } = await this.publishAssets(provider, localLib.items, assetsMeta, failed)
      if (failed.length) throw new SyncProviderError('ASSET_UPLOAD_FAILED', failed[0].reason, true)

      // 2. Upload history & notes
      const noteSummaries: Record<string, RemoteNoteSummary> = {}
      const localIds = new Set(localLib.items.map((n) => n.id))
      for (const n of localLib.items) {
        if (!n.folder) {
          const hist = this.store.loadRevisions(n.id)
          if (hist.length) await provider.writeHistory(n.id, hist)
        }
        await provider.writeNote(n)
        noteSummaries[n.id] = {
          id: n.id,
          revision: n.revision,
          updated: n.updated,
          deletedAt: n.deletedAt,
          title: label(n),
          folder: n.folder,
        }
      }

      // Delete remote notes not in local
      for (const oldId of Object.keys(oldRemote?.notes || {})) {
        if (!localIds.has(oldId)) await provider.deleteNote(oldId)
      }

      // 3. Commit manifest last
      const nextManifest: RemoteManifest = {
        schemaVersion: MANIFEST_VERSION,
        rootId: this.store.rootId,
        updatedAt: Date.now(),
        sharedPrefs: { retention: localLib.prefs.retention },
        notes: noteSummaries,
        tombstones: { ...this.store.tombstones },
        assetsMeta,
        templates: structuredClone(this.store.templates),
        savedSearches: structuredClone(this.store.savedSearches),
        opIds: [uid()],
      }
      const { etag: newEtag } = await provider.writeManifest(nextManifest, etag)
      for (const hash of Object.keys(remoteAssets)) {
        if (!assetsMeta[hash]) await provider.deleteAsset(hash).catch(() => {})
      }

      this.baseState = {
        remoteAssets: this.rememberAssets(assetsMeta),
        lastSyncedAt: Date.now(),
        baseEntries: Object.fromEntries(localLib.items.map((n) => [n.id, structuredClone(n)])),
        baseTombstones: structuredClone(this.store.tombstones),
        remoteEtag: newEtag,
        pendingOpIds: [],
      }
      this.store.saveSyncBase(this.baseState)
      this.failedItems = failed
      this.lastError = null
      for (const meta of background) this.uploadInBackground(provider, meta)
      return localLib
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      throw err
    } finally {
      this.syncing = false
    }
  }

  private async executePullOverwrite(
    provider: SyncProvider,
    localLib: Library,
    saveLibrary: (next: Library, summary: string) => void,
  ): Promise<Library> {
    this.syncing = true
    try {
      const { manifest, etag } = await provider.readManifest()
      const remoteEntries: Entry[] = []
      if (manifest) {
        for (const [hash, meta] of Object.entries(manifest.assetsMeta || {})) {
          this.store.registerAssetMeta(meta)
          this.store.assetsMeta[hash] = meta
        }
        for (const id of Object.keys(manifest.notes)) {
          const e = await provider.readNote(id)
          if (e) {
            remoteEntries.push(e)
            if (!e.folder) {
              const hist = await provider.readHistory(id)
              if (hist.length) this.store.writeRevisionsRaw(id, hist)
            }
          }
        }
        this.store.tombstones = { ...(manifest.tombstones || {}) }
        if (Array.isArray(manifest.templates)) this.store.templates = structuredClone(manifest.templates)
        if (Array.isArray(manifest.savedSearches)) {
          this.store.savedSearches = structuredClone(manifest.savedSearches)
        }
      }

      // Download required assets per full/on_demand mode
      const needHashes = this.collectRequiredDownloadHashes(remoteEntries)
      const largeDownloads: AssetMeta[] = []
      for (const hash of needHashes) {
        const meta = manifest?.assetsMeta?.[hash]
        if (this.store.hasAssetFile(hash) || !meta || meta.holder) continue
        if (this.isLarge(meta)) largeDownloads.push(meta)
        else await this.fetchAsset(provider, hash, meta)
      }

      // Preserve LOCAL device prefs (A15!), only apply remote shared retention
      const nextLib: Library = {
        items: remoteEntries,
        prefs: {
          ...localLib.prefs,
          retention: manifest?.sharedPrefs?.retention ?? localLib.prefs.retention,
          current: remoteEntries.some((x) => x.id === localLib.prefs.current && !x.deletedAt)
            ? localLib.prefs.current
            : remoteEntries.find((x) => !x.folder && !x.deletedAt)?.id || '',
        },
      }
      saveLibrary(nextLib, '同步: 以遠端覆蓋本機')

      this.baseState = {
        remoteAssets: this.rememberAssets(manifest?.assetsMeta || {}),
        lastSyncedAt: Date.now(),
        baseEntries: Object.fromEntries(nextLib.items.map((n) => [n.id, structuredClone(n)])),
        baseTombstones: structuredClone(this.store.tombstones),
        remoteEtag: etag,
        pendingOpIds: [],
      }
      this.store.saveSyncBase(this.baseState)
      this.lastError = null
      this.failedItems = []
      for (const meta of largeDownloads) this.downloadInBackground(provider, meta.hash, meta)
      return nextLib
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      throw err
    } finally {
      this.syncing = false
    }
  }

  get isSyncing(): boolean {
    return this.syncing
  }

  /** 將同步期間 (started 之後) 的本機新增、刪除與修改併入同步結果。 */
  private mergeLatestEdits(
    started: Map<string, Entry>,
    latest: Entry[],
    synced: Entry[],
    conflicts: Map<string, SyncConflict>,
    remoteSource: string,
  ): Entry[] {
    const latestMap = new Map(latest.map((n) => [n.id, n]))
    const syncedIds = new Set(synced.map((n) => n.id))
    const out: Entry[] = []
    for (const s of synced) {
      const before = started.get(s.id)
      const now = latestMap.get(s.id)
      if (!before) out.push(s)
      else if (!now) continue // 同步期間已永久刪除
      else if (now.revision === before.revision) out.push(s)
      else if (s.revision === before.revision) out.push(now)
      else {
        const res = threeWayMergeEntry(before, now, s)
        if (res.kind === 'merged') out.push(res.entry)
        else {
          out.push(now)
          if (res.kind === 'conflict') {
            conflicts.set(s.id, {
              id: uid(),
              noteId: s.id,
              detectedAt: Date.now(),
              reason: res.reason,
              localSource: '本機裝置',
              remoteSource,
              base: structuredClone(before),
              local: structuredClone(now),
              remote: structuredClone(s),
              blockDiffs: res.blockDiffs,
            })
          }
        }
      }
    }
    for (const n of latest) {
      if (syncedIds.has(n.id)) continue
      const before = started.get(n.id)
      // 同步期間新增，或遠端刪除的同時本機又有修改，皆保留本機內容
      if (!before || before.revision !== n.revision) out.push(n)
    }
    return out
  }

  /**
   * Executes one full sync cycle with ETag optimistic retry, three-way merge,
   * conflict isolation (other notes keep syncing!), and asset-first ordering (A12-A15).
   */
  async runSync(
    localLib: Library,
    saveLibrary: (next: Library, summary: string) => void,
    force = false,
    latestLibrary: () => Library = () => localLib,
  ): Promise<Library> {
    if (this.config.provider === 'none') return localLib
    if (this.config.paused && !force) return localLib
    if (this.syncing) return localLib

    const provider = this.buildProvider()
    if (!provider) return localLib

    this.syncing = true
    const failed: SyncFailedItem[] = []
    let currentLib = structuredClone(localLib)

    try {
      await provider.checkConnection()

      for (let attempt = 0; attempt < 3; attempt++) {
        failed.length = 0
        const { manifest: remoteManifest, etag: remoteEtag } = await provider.readManifest()
        // 遠端清單不存在代表同步資料夾是新的或已遺失，不可視為遠端刪除所有筆記
        const baseMap = remoteManifest ? this.baseState.baseEntries : {}
        const localMap = new Map(currentLib.items.map((n) => [n.id, n]))
        const remoteSummaries = remoteManifest?.notes || {}

        // Merge tombstones from both sides so purged notes never resurrect from offline replicas
        const mergedTombstones: Record<string, TombstoneRecord> = {
          ...(remoteManifest?.tombstones || {}),
          ...this.store.tombstones,
        }
        this.store.tombstones = mergedTombstones

        // Register all remote asset metadata locally (essential for on-demand mode)
        for (const [hash, meta] of Object.entries(remoteManifest?.assetsMeta || {})) {
          this.store.registerAssetMeta(meta)
          this.store.assetsMeta[hash] = meta
        }

        // Merge shared templates & saved searches by ID (latest wins)
        if (remoteManifest?.templates?.length) {
          const tMap = new Map(this.store.templates.map((t) => [t.id, t]))
          for (const rt of remoteManifest.templates) {
            const lt = tMap.get(rt.id)
            if (!lt || rt.updatedAt > lt.updatedAt) tMap.set(rt.id, structuredClone(rt))
          }
          this.store.templates = [...tMap.values()]
        }
        if (remoteManifest?.savedSearches?.length) {
          const sMap = new Map(this.store.savedSearches.map((s) => [s.id, s]))
          for (const rs of remoteManifest.savedSearches) {
            if (!sMap.has(rs.id)) sMap.set(rs.id, structuredClone(rs))
          }
          this.store.savedSearches = [...sMap.values()]
        }

        const conflictByNoteId = new Map(this.conflicts.map((c) => [c.noteId, c]))
        const allNoteIds = new Set<string>([
          ...Object.keys(baseMap),
          ...localMap.keys(),
          ...Object.keys(remoteSummaries),
        ])

        const nextLocalMap = new Map<string, Entry>()
        const nextBaseEntries: Record<string, Entry> = { ...baseMap }
        const notesToPush: Entry[] = []
        const notesToDeleteRemote: string[] = []
        let localChanged = false
        let historyComplete = true

        for (const id of allNoteIds) {
          const baseEntry = baseMap[id] || null
          const localEntry = localMap.get(id) || null
          const remoteSummary = remoteSummaries[id] || null

          // If this note already has an unresolved conflict, skip syncing IT while other notes continue (A13)!
          if (conflictByNoteId.has(id)) {
            if (localEntry) nextLocalMap.set(id, localEntry)
            continue
          }

          // Check tombstone: prevent offline replica from resurrecting a purged note
          const tomb = mergedTombstones[id]
          if (tomb) {
            const localIsOld = !localEntry || localEntry.revision === tomb.revision || localEntry.updated <= tomb.purgedAt
            const remoteIsOld = !remoteSummary || remoteSummary.revision === tomb.revision || remoteSummary.updated <= tomb.purgedAt
            if (localIsOld && remoteIsOld) {
              if (localEntry) localChanged = true
              if (remoteSummary) notesToDeleteRemote.push(id)
              delete nextBaseEntries[id]
              continue
            }
          }

          // Fast path: unchanged on both sides
          if (
            baseEntry &&
            localEntry &&
            remoteSummary &&
            localEntry.revision === baseEntry.revision &&
            remoteSummary.revision === baseEntry.revision
          ) {
            nextLocalMap.set(id, localEntry)
            continue
          }

          // Fetch full remote entry only if remote exists and differs from base
          let remoteEntry: Entry | null = null
          if (remoteSummary) {
            if (baseEntry && remoteSummary.revision === baseEntry.revision) {
              remoteEntry = structuredClone(baseEntry)
            } else {
              try {
                remoteEntry = await provider.readNote(id)
              } catch (err) {
                failed.push({
                  kind: 'note',
                  id,
                  name: remoteSummary.title,
                  reason: err instanceof Error ? err.message : String(err),
                })
                if (localEntry) nextLocalMap.set(id, localEntry)
                continue
              }
            }
          }

          const res = threeWayMergeEntry(baseEntry, localEntry, remoteEntry)
          if (res.kind === 'delete') {
            if (localEntry) localChanged = true
            if (remoteSummary) notesToDeleteRemote.push(id)
            delete nextBaseEntries[id]
            continue
          }

          if (res.kind === 'conflict') {
            // Preserve both versions in SyncConflict; keep local untouched and DO NOT block other notes!
            const conflict: SyncConflict = {
              id: uid(),
              noteId: id,
              detectedAt: Date.now(),
              reason: res.reason,
              localSource: '本機裝置',
              remoteSource: provider.label,
              base: baseEntry ? structuredClone(baseEntry) : null,
              local: localEntry ? structuredClone(localEntry) : null,
              remote: remoteEntry ? structuredClone(remoteEntry) : null,
              blockDiffs: res.blockDiffs,
            }
            conflictByNoteId.set(id, conflict)
            if (localEntry) nextLocalMap.set(id, localEntry)
            continue
          }

          // Merged cleanly!
          const merged = res.entry
          nextLocalMap.set(id, merged)

          const localDiffers = !localEntry || localEntry.revision !== merged.revision
          const remoteDiffers = !remoteEntry || remoteEntry.revision !== merged.revision

          if (localDiffers) localChanged = true
          if (remoteDiffers) notesToPush.push(merged)

          // Sync history records (union by revision)
          if (!merged.folder && (localDiffers || remoteDiffers)) {
            try {
              const localHist = this.store.loadRevisions(id)
              const remoteHist = remoteSummary ? await provider.readHistory(id) : []
              const mergedHistMap = new Map<string, typeof localHist[number]>()
              for (const r of [...remoteHist, ...localHist]) mergedHistMap.set(r.revision, r)
              const mergedHist = [...mergedHistMap.values()].sort((a, b) => a.at - b.at)
              if (mergedHist.length > localHist.length) {
                this.store.writeRevisionsRaw(id, mergedHist)
              }
              if (mergedHist.length > remoteHist.length) {
                await provider.writeHistory(id, mergedHist)
              }
            } catch {
              // Non-fatal for note body, will retry next cycle
              historyComplete = false
            }
          }

          nextBaseEntries[id] = structuredClone(merged)
        }

        // Guard against parent cycles introduced by concurrent moves
        let nextItems = [...nextLocalMap.values()]
        const unavailable = new Set(failed.map((f) => f.id))
        for (const [i, item] of nextItems.entries()) {
          // 衝突中的項目不改動。父項只是這次下載失敗時，下次同步再判斷
          if (conflictByNoteId.has(item.id) || unavailable.has(item.parent)) continue
          if (validParent(nextItems, item)) continue
          // 必須更新修訂，否則記憶體與檔案不一致，會被誤認為外部修改
          const fixed: Entry = { ...item, parent: '', updated: Date.now(), revision: uid() }
          nextItems[i] = fixed
          nextBaseEntries[item.id] = structuredClone(fixed)
          const queued = notesToPush.findIndex((n) => n.id === item.id)
          if (queued >= 0) notesToPush[queued] = fixed
          else notesToPush.push(fixed)
          localChanged = true
        }

        // 1. Upload required local assets BEFORE updating remote notes & manifest (A14)
        const remoteAssetsMeta: Record<string, AssetMeta> = {
          ...(remoteManifest?.assetsMeta || {}),
        }
        const published = await this.publishAssets(provider, nextItems, remoteAssetsMeta, failed)

        // 2. Download required remote assets per full / on_demand + pinnedOfflineIds policy (A14)
        const largeDownloads: AssetMeta[] = []
        for (const hash of this.collectRequiredDownloadHashes(nextItems)) {
          const meta = remoteAssetsMeta[hash]
          // 清單沒有的原檔已被刪除，只在其他裝置的則無從下載，兩者都不算同步失敗
          if (this.store.hasAssetFile(hash) || !meta || meta.holder) continue
          if (this.isLarge(meta)) {
            largeDownloads.push(meta)
            continue
          }
          try {
            if (!(await this.fetchAsset(provider, hash, meta))) {
              failed.push({ kind: 'asset', id: hash, name: meta.name, reason: '遠端找不到附件原檔' })
            }
          } catch (err) {
            failed.push({
              kind: 'asset',
              id: hash,
              name: meta.name,
              reason: err instanceof Error ? err.message : String(err),
            })
          }
        }

        // 3. Push merged/new notes to remote (skip notes whose asset upload failed so remote never sees broken refs!)
        const failedAssetHashes = new Set(failed.filter((f) => f.kind === 'asset').map((f) => f.id))
        const pushedIds = new Set<string>()
        for (const n of notesToPush) {
          const blockedByAsset = entryAssets(n).some((a) => failedAssetHashes.has(a.hash) && !remoteAssetsMeta[a.hash])
          if (blockedByAsset) {
            // Revert base entry so next sync retries pushing this note
            if (baseMap[n.id]) nextBaseEntries[n.id] = baseMap[n.id]
            else delete nextBaseEntries[n.id]
            continue
          }
          try {
            await provider.writeNote(n)
            pushedIds.add(n.id)
          } catch (err) {
            failed.push({
              kind: 'note',
              id: n.id,
              name: label(n),
              reason: err instanceof Error ? err.message : String(err),
            })
            if (baseMap[n.id]) nextBaseEntries[n.id] = baseMap[n.id]
            else delete nextBaseEntries[n.id]
          }
        }

        for (const delId of notesToDeleteRemote) {
          try {
            await provider.deleteNote(delId)
          } catch {}
        }

        // 資料不完整時無法確定原檔是否仍被使用，留待下次清理
        const conflictText = JSON.stringify([...conflictByNoteId.values()])
        const purged =
          failed.length || !historyComplete
            ? []
            : this.store.takePurgedAssets(nextItems).filter((h) => !conflictText.includes(h))
        const manifestPurge = purged.filter((h) => remoteAssetsMeta[h])
        for (const h of manifestPurge) delete remoteAssetsMeta[h]
        for (const h of purged) delete this.store.assetsMeta[h]

        // 4. Commit updated remote manifest LAST (only if something needs to be published)
        const nextRemoteNotes: Record<string, RemoteNoteSummary> = { ...remoteSummaries }
        for (const n of notesToPush) {
          if (!pushedIds.has(n.id)) continue
          nextRemoteNotes[n.id] = {
            id: n.id,
            revision: n.revision,
            updated: n.updated,
            deletedAt: n.deletedAt,
            title: label(n),
            folder: n.folder,
          }
        }
        for (const delId of notesToDeleteRemote) {
          delete nextRemoteNotes[delId]
        }

        const remoteTemplateTimes = new Map(remoteManifest?.templates?.map(t => [t.id, t.updatedAt]))
        const shouldWriteManifest =
          !remoteManifest ||
          pushedIds.size > 0 ||
          notesToDeleteRemote.length > 0 ||
          Object.keys(mergedTombstones).length !== Object.keys(remoteManifest.tombstones || {}).length ||
          published.changed ||
          manifestPurge.length > 0 ||
          this.store.templates.length !== (remoteManifest.templates?.length || 0) ||
          this.store.templates.some(t => remoteTemplateTimes.get(t.id) !== t.updatedAt) ||
          this.store.savedSearches.length !== (remoteManifest.savedSearches?.length || 0)

        let finalEtag = remoteEtag
        let committed = true
        if (shouldWriteManifest) {
          const nextManifest: RemoteManifest = {
            schemaVersion: MANIFEST_VERSION,
            rootId: remoteManifest?.rootId || this.store.rootId,
            updatedAt: Date.now(),
            sharedPrefs: { retention: currentLib.prefs.retention },
            notes: nextRemoteNotes,
            tombstones: mergedTombstones,
            assetsMeta: remoteAssetsMeta,
            templates: structuredClone(this.store.templates),
            savedSearches: structuredClone(this.store.savedSearches),
            opIds: [...(remoteManifest?.opIds || []).slice(-49), uid()],
          }
          try {
            const res = await provider.writeManifest(nextManifest, remoteEtag)
            finalEtag = res.etag
          } catch (err) {
            if (err instanceof SyncProviderError && err.code === 'ETAG_MISMATCH' && attempt < 2) {
              // Concurrent remote write detected -> re-read and merge!
              continue
            }
            committed = false
            failed.push({
              kind: 'manifest',
              id: 'sync-manifest.json',
              reason: err instanceof Error ? err.message : String(err),
            })
          }
        }

        if (committed) {
          // 清單已不再列出後才刪除，其他裝置不會讀到中途狀態。失敗的下次再試
          const cleaned: string[] = []
          for (const h of purged) {
            try {
              await provider.deleteAsset(h)
              cleaned.push(h)
            } catch {}
          }
          this.store.clearPurgedAssets(cleaned)
          for (const meta of published.background) this.uploadInBackground(provider, meta)
        }
        for (const meta of largeDownloads) this.downloadInBackground(provider, meta.hash, meta)
        const remoteAssets = committed ? this.rememberAssets(remoteAssetsMeta) : this.baseState.remoteAssets

        // Persist updated local library (preserving local device prefs!)
        if (localChanged) {
          // 傳輸期間使用者可能繼續編輯，併入最新內容後才存檔。此處到存檔之間不可有 await
          const latest = latestLibrary()
          nextItems = this.mergeLatestEdits(localMap, latest.items, nextItems, conflictByNoteId, provider.label)
          const nextCurrent = nextItems.some((x) => x.id === latest.prefs.current && !x.deletedAt)
            ? latest.prefs.current
            : nextItems.find((x) => !x.folder && !x.deletedAt)?.id || ''
          currentLib = {
            items: nextItems,
            prefs: {
              ...latest.prefs,
              retention: remoteManifest?.sharedPrefs?.retention ?? latest.prefs.retention,
              current: nextCurrent,
            },
          }
          saveLibrary(currentLib, '同步更新')
        }

        // Save conflicts & base state
        this.conflicts = [...conflictByNoteId.values()]
        this.store.saveConflicts(this.conflicts)
        this.failedItems = failed
        if (failed.length > 0) {
          // A14: Failure MUST NOT mark as synced!
          this.lastError = `部分項目同步失敗 (${failed.length} 項): ${failed[0].reason}`
          this.baseState = {
            ...this.baseState,
            remoteAssets,
            baseEntries: nextBaseEntries,
            baseTombstones: structuredClone(mergedTombstones),
            remoteEtag: finalEtag,
          }
          this.store.saveSyncBase(this.baseState)
        } else {
          this.lastError = null
          this.baseState = {
            lastSyncedAt: Date.now(),
            remoteAssets,
            baseEntries: nextBaseEntries,
            baseTombstones: structuredClone(mergedTombstones),
            remoteEtag: finalEtag,
            pendingOpIds: [],
          }
          this.store.saveSyncBase(this.baseState)
        }

        return currentLib
      }
      return currentLib
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.failedItems = failed.length
        ? failed
        : [{ kind: 'manifest', id: 'sync', reason: this.lastError }]
      throw err
    } finally {
      this.syncing = false
    }
  }

  /**
   * Resolves a sync conflict with a two-parent revision so both devices converge cleanly (A13).
   */
  resolveConflict(
    conflictId: string,
    resolution: SyncConflictResolution,
    localLib: Library,
    saveLibrary: (next: Library, summary: string) => void,
  ): Library {
    const idx = this.conflicts.findIndex((c) => c.id === conflictId)
    if (idx < 0) throw new SyncProviderError('CONFLICT_NOT_FOUND', '找不到指定的同步衝突', false)
    const conflict = this.conflicts[idx]
    const parentRevs = [conflict.local?.revision, conflict.remote?.revision].filter(
      (r): r is string => Boolean(r),
    )

    let nextItems = localLib.items.map((x) => structuredClone(x))
    const curIdx = nextItems.findIndex((x) => x.id === conflict.noteId)

    const applyEntry = (chosen: Entry | null) => {
      if (!chosen) {
        if (curIdx >= 0) nextItems.splice(curIdx, 1)
        this.store.tombstones[conflict.noteId] = {
          id: conflict.noteId,
          deletedAt: Date.now(),
          purgedAt: Date.now(),
          revision: parentRevs[0] || uid(),
        }
        return
      }
      const finalized: Entry = {
        ...structuredClone(chosen),
        id: conflict.noteId,
        updated: Date.now(),
        updatedBy: USER_ACTOR.name,
        parentRevisions: parentRevs,
        revision: uid(),
      }
      if (curIdx >= 0) nextItems[curIdx] = finalized
      else nextItems.push(finalized)
    }

    if (resolution.action === 'keep_local') {
      applyEntry(conflict.local)
    } else if (resolution.action === 'keep_remote') {
      applyEntry(conflict.remote)
    } else if (resolution.action === 'keep_both') {
      // Keep local on original ID and create a separate copy for remote with new ID
      applyEntry(conflict.local)
      if (conflict.remote) {
        const remoteCopy: Entry = {
          ...structuredClone(conflict.remote),
          id: uid(),
          title: `${conflict.remote.title || label(conflict.remote)}（遠端版本）`,
          deletedAt: 0,
          updated: Date.now(),
          updatedBy: USER_ACTOR.name,
          revision: uid(),
          blocks: conflict.remote.blocks.map((b) => ({ ...b, id: uid(), revision: uid() })),
        }
        nextItems.push(remoteCopy)
      }
    } else if (resolution.action === 'custom') {
      if (!resolution.customEntry) {
        throw new SyncProviderError('INVALID_RESOLUTION', '自訂解決缺少合併後的筆記內容', false)
      }
      applyEntry(resolution.customEntry)
    }

    // Update base entry to remote so next sync sees our resolved two-parent revision as a clean descendant of remote!
    if (conflict.remote) {
      this.baseState.baseEntries[conflict.noteId] = structuredClone(conflict.remote)
    } else {
      delete this.baseState.baseEntries[conflict.noteId]
    }
    this.store.saveSyncBase(this.baseState)

    // Remove conflict
    this.conflicts.splice(idx, 1)
    this.store.saveConflicts(this.conflicts)

    const nextLib: Library = { ...localLib, items: nextItems }
    saveLibrary(nextLib, `解決同步衝突 (${resolution.action})`)
    return nextLib
  }

  /**
   * On-demand asset download with SHA-256 verification (A14).
   */
  async downloadAsset(hash: string): Promise<{ ok: boolean; hash: string; queued?: boolean }> {
    if (this.store.hasAssetFile(hash)) return { ok: true, hash }
    const provider = this.buildProvider()
    if (!provider) {
      throw new SyncProviderError('SYNC_DISABLED', '尚未啟用同步，無法下載遠端附件', false)
    }
    const holder = this.baseState.remoteAssets?.[hash]
    if (holder && holder.id !== this.store.device.id) {
      throw new SyncProviderError('ASSET_ELSEWHERE', `原檔僅在「${holder.name}」`, false)
    }
    const meta = this.store.getAssetMeta(hash)
    if (this.isLarge({ hash })) {
      this.failedItems = this.failedItems.filter((f) => f.id !== hash)
      this.downloadInBackground(provider, hash, meta)
      return { ok: true, hash, queued: true }
    }
    if (!(await this.fetchAsset(provider, hash, meta))) {
      throw new SyncProviderError('ASSET_NOT_FOUND', '遠端找不到此附件，可能尚未上傳或已移除', false)
    }
    return { ok: true, hash }
  }
}
