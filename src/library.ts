import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  renameSync,
  unlinkSync,
  statSync,
  readdirSync,
  rmSync,
  openSync,
  readSync,
  closeSync,
  createReadStream,
  createWriteStream,
} from 'node:fs'
import { stat, statfs } from 'node:fs/promises'
import { hostname } from 'node:os'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import {
  defaults,
  entryAssets,
  expire,
  safeFileName,
  searchable,
  entry,
  uid,
  USER_ACTOR,
  type Actor,
  type AgentConfig,
  type Asset,
  type AssetHolder,
  type AssetMeta,
  type AuditEntry,
  type BatchRecord,
  type Entry,
  type ExternalIssue,
  type Hit,
  type Library,
  type NotificationItem,
  type Prefs,
  type QuickNoteDraft,
  type RecoveryPoint,
  type RevisionRecord,
  type SavedSearch,
  type GDriveAuth,
  type SyncConfig,
  type SyncConflict,
  type SyncProviderKind,
  type TemplateItem,
  type TombstoneRecord,
} from './model.ts'
import { detectMime } from './mime.ts'

function atomic(path: string, data: string | Uint8Array) {
  writeFileSync(path + '.tmp', data, { flush: true })
  renameSync(path + '.tmp', path)
}

export type SharedPrefs = {
  retention: 0 | 30
}

export type DevicePrefs = Omit<Prefs, 'retention'>

export type Root = {
  schemaVersion: number
  rootId?: string
  ids: string[]
  sharedPrefs?: SharedPrefs
  tombstones?: Record<string, TombstoneRecord>
  assetsMeta?: Record<string, AssetMeta>
  templates?: TemplateItem[]
  savedSearches?: SavedSearch[]
  // Legacy P1/P2 field for read-only migration compatibility
  prefs?: Partial<Prefs>
}

type Commit = {
  root: Root
  devicePrefs: DevicePrefs
  writes: Entry[]
  removed: string[]
}

export type IdempotencyRecord = {
  requestHash: string
  status: number
  body: unknown
  at: number
}

export type SyncBaseState = {
  lastSyncedAt: number | null
  baseEntries: Record<string, Entry>
  baseTombstones: Record<string, TombstoneRecord>
  remoteEtag: string | null
  pendingOpIds: string[]
  /** 上次同步後遠端已知的原檔。值為 null 代表已上傳，否則為持有裝置。 */
  remoteAssets?: Record<string, AssetHolder | null>
}

const SCHEMA_VERSION = 2

const DEFAULT_SYNC_CONFIG: SyncConfig = {
  provider: 'none',
  autoSync: true,
  paused: false,
  downloadMode: 'full',
  pinnedOfflineIds: [],
  plaintextAcknowledged: false,
}

function valid(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('無效的筆記識別碼')
  return id
}

function splitPrefs(p: Prefs): { shared: SharedPrefs; device: DevicePrefs } {
  const { retention, ...device } = p
  return { shared: { retention }, device }
}

export class LibraryStore {
  dir: string
  db: DatabaseSync
  previous = new Map<string, string>()
  pending: string
  secret: string
  rootId: string = ''
  tombstones: Record<string, TombstoneRecord> = {}
  assetsMeta: Record<string, AssetMeta> = {}
  templates: TemplateItem[] = []
  savedSearches: SavedSearch[] = []
  /** Tracks hashes of recently written note files by this process to suppress self-watch loops. */
  recentSelfWrites = new Map<string, { hash: string; at: number }>()
  /** Test hook: simulate recovery point directory failure if set. */
  recoveryPointDirOverride?: string
  /** 已從本機清理，待同步端一併清理。 */
  private purgedAssets = new Set<string>()
  /** 失去主要使用處，但仍被復原點、草稿等暫時保留。啟動時重新檢查。 */
  private purgeCandidates = new Set<string>()

  constructor(dir: string) {
    this.dir = dir
    for (const d of ['notes', 'assets', 'history', 'changes', '.local']) {
      mkdirSync(join(dir, d), { recursive: true })
    }
    this.pending = join(dir, '.local', 'commit.json')
    if (existsSync(this.pending)) this.apply(JSON.parse(readFileSync(this.pending, 'utf8')))
    const secretFile = join(dir, '.local', 'secret.key')
    if (existsSync(secretFile)) {
      this.secret = readFileSync(secretFile, 'utf8').trim()
    } else {
      this.secret = randomBytes(32).toString('hex')
      atomic(secretFile, this.secret)
    }
    // 上次中斷的傳輸不可能續寫，直接清除
    rmSync(this.incomingDir(), { recursive: true, force: true })
    mkdirSync(this.incomingDir(), { recursive: true })
    const purgedFile = join(dir, '.local', 'purged-assets.json')
    if (existsSync(purgedFile)) {
      const saved = JSON.parse(readFileSync(purgedFile, 'utf8')) as { purged: string[]; candidates: string[] }
      this.purgedAssets = new Set(saved.purged)
      this.purgeCandidates = new Set(saved.candidates)
    }
    this.db = this.openIndexDb()
  }

  private incomingDir() {
    return join(this.dir, '.local', 'incoming')
  }

  /** 傳輸中的暫存檔。完成後才移入 assets/，因此不會出現不完整的原檔。 */
  incomingPath() {
    return join(this.incomingDir(), uid())
  }

  /** 標示原檔持有者的本機裝置。識別碼不透露本機金鑰。 */
  get device(): AssetHolder {
    const id = createHash('sha256').update('device|' + this.secret).digest('hex').slice(0, 16)
    return { id, name: hostname() || '另一台裝置' }
  }

  private openIndexDb(): DatabaseSync {
    const db = new DatabaseSync(join(this.dir, '.local', 'index.sqlite'))
    db.exec(
      'CREATE TABLE IF NOT EXISTS content (id TEXT,block TEXT,body TEXT);CREATE INDEX IF NOT EXISTS idx ON content(id)',
    )
    return db
  }

  path(id: string) {
    return join(this.dir, 'notes', valid(id) + '.json')
  }

  historyPath(id: string) {
    return join(this.dir, 'history', valid(id) + '.jsonl')
  }

  asset(hash: string) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw Error('無效附件')
    return join(this.dir, 'assets', hash)
  }

  hasAssetFile(hash: string): boolean {
    if (!/^[0-9a-f]{64}$/.test(hash)) return false
    return existsSync(this.asset(hash))
  }

  readAssetBytes(hash: string): Buffer | null {
    if (!this.hasAssetFile(hash)) return null
    return readFileSync(this.asset(hash))
  }

  registerAssetMeta(meta: AssetMeta) {
    this.assetsMeta[meta.hash] = meta
  }

  getAssetMeta(hash: string): AssetMeta | undefined {
    const existing = this.assetsMeta[hash]
    if (existing) return existing
    if (this.hasAssetFile(hash)) {
      const size = statSync(this.asset(hash)).size
      return { hash, name: hash.slice(0, 12), mime: 'application/octet-stream', size }
    }
    return undefined
  }

  writeVerifiedAsset(expectedHash: string, data: Uint8Array, meta?: Partial<AssetMeta>): AssetMeta {
    if (!/^[0-9a-f]{64}$/.test(expectedHash)) throw Error('無效附件雜湊')
    const actualHash = createHash('sha256').update(data).digest('hex')
    if (actualHash !== expectedHash) {
      throw Error(`附件內容校驗失敗: 預期 ${expectedHash.slice(0, 12)}，實際 ${actualHash.slice(0, 12)}`)
    }
    const file = this.asset(expectedHash)
    if (!existsSync(file)) atomic(file, data)
    const fullMeta: AssetMeta = {
      hash: expectedHash,
      name: (meta?.name || this.assetsMeta[expectedHash]?.name || expectedHash.slice(0, 12)).replace(
        /[\\/:*?"<>|]/g,
        '_',
      ),
      mime: meta?.mime || this.assetsMeta[expectedHash]?.mime || detectMime(data),
      size: data.byteLength,
    }
    this.assetsMeta[expectedHash] = fullMeta
    return fullMeta
  }

  loadDriveUploads(): Record<string, string> {
    const file = join(this.dir, '.local', 'drive-uploads.json')
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  }

  saveDriveUploads(sessions: Record<string, string>) {
    atomic(join(this.dir, '.local', 'drive-uploads.json'), JSON.stringify(sessions))
  }

  /** 將已校驗的暫存檔移入 assets/。 */
  adoptAsset(tmp: string, hash: string, meta: Partial<AssetMeta> = {}): AssetMeta {
    const file = this.asset(hash)
    if (existsSync(file)) rmSync(tmp, { force: true })
    else renameSync(tmp, file)
    const known = this.assetsMeta[hash]
    const { holder: _holder, ...rest } = { ...known, ...meta }
    const full: AssetMeta = {
      ...rest,
      hash,
      name: safeFileName(meta.name || known?.name || hash.slice(0, 12)),
      mime: meta.mime || known?.mime || this.sniffAsset(hash, meta.name),
      size: statSync(file).size,
      ...(known?.holder ? { holder: known.holder } : {}),
    }
    this.assetsMeta[hash] = full
    return full
  }

  sniffAsset(hash: string, name = ''): string {
    const head = Buffer.alloc(12)
    const fd = openSync(this.asset(hash), 'r')
    try {
      return detectMime(head.subarray(0, readSync(fd, head, 0, 12, 0)), name)
    } finally {
      closeSync(fd)
    }
  }

  /** 邊接收邊寫入並計算雜湊，記憶體用量不隨檔案大小增加。 */
  async addStream(name: string, source: Readable, size = 0, expected?: string): Promise<Asset> {
    const full = () => Object.assign(Error('磁碟空間不足，無法放入檔案'), { code: 'ENOSPC' })
    const free = await statfs(this.dir)
    if (size > free.bavail * free.bsize) {
      source.destroy()
      throw full()
    }
    const tmp = this.incomingPath()
    const hash = createHash('sha256')
    try {
      await pipeline(
        source,
        async function* (chunks: AsyncIterable<Buffer>) {
          for await (const chunk of chunks) {
            hash.update(chunk)
            yield chunk
          }
        },
        createWriteStream(tmp, { flush: true }),
      )
      const digest = hash.digest('hex')
      if (expected && digest !== expected) throw Error('附件內容校驗失敗')
      const existing = this.assetsMeta[digest]
      const meta = this.adoptAsset(tmp, digest, { name })
      const asset = { hash: digest, name: meta.name, mime: this.sniffAsset(digest, name), size: meta.size }
      this.assetsMeta[digest] = existing ? { ...existing, size: meta.size } : { ...meta, mime: asset.mime }
      return asset
    } catch (err) {
      rmSync(tmp, { force: true })
      if ((err as NodeJS.ErrnoException).code === 'ENOSPC') throw full()
      throw err
    }
  }

  async addPath(path: string, name: string): Promise<Asset> {
    const info = await stat(path)
    if (!info.isFile()) throw Error('只能放入檔案，尚不支援整個資料夾')
    return this.addStream(name, createReadStream(path), info.size)
  }

  // --- 原檔清理 ---

  /** 仍需要這些原檔的地方。歷史中已手動刪除的版本不算。 */
  referencedAssets(hashes: string[], items: Entry[]): Set<string> {
    const found = new Set<string>()
    const scan = (text: string, except?: string[]) => {
      for (const h of hashes) if (!found.has(h) && !except?.includes(h) && text.includes(h)) found.add(h)
    }
    const scanFile = (file: string, except?: string[]) => {
      if (existsSync(file)) scan(readFileSync(file, 'utf8'), except)
    }
    const ids = new Set(items.map((n) => n.id))
    for (const n of items) {
      const own = entryAssets(n).map((a) => a.hash)
      for (const h of own) if (hashes.includes(h)) found.add(h)
      scanFile(this.historyPath(n.id), n.purgedContent)
    }
    scan(JSON.stringify(this.templates))
    // 已永久刪除的項目無法再由批次復原，不必保留原檔
    const purged = new Map(items.map((n) => [n.id, n.purgedContent]))
    for (const b of this.loadBatches())
      for (const i of b.items) if (ids.has(i.noteId)) scan(JSON.stringify(i), purged.get(i.noteId))
    scanFile(join(this.dir, '.local', 'quick-draft.json'))
    scanFile(join(this.dir, '.local', 'conflicts.json'))
    for (const rp of this.listRecoveryPoints()) scanFile(join(this.recoveryRootDir(), rp.id, 'snapshot.json'))
    return found
  }

  /** 清理候選原檔中已無任何使用處者，並記下待同步端一併清理。 */
  private sweepAssets(candidates: Iterable<string>, items: Entry[]) {
    const hashes = [...new Set(candidates)].filter((h) => this.assetsMeta[h] || this.hasAssetFile(h))
    if (!hashes.length) return
    const used = this.referencedAssets(hashes, items)
    for (const h of hashes) {
      if (used.has(h)) {
        this.purgeCandidates.add(h)
        continue
      }
      this.purgeCandidates.delete(h)
      this.removeAssetFile(h)
      delete this.assetsMeta[h]
      this.purgedAssets.add(h)
    }
    this.savePurgedAssets()
  }

  private removeAssetFile(hash: string) {
    try {
      rmSync(this.asset(hash), { force: true })
    } catch {
      // Windows 上使用中的檔案可能暫時無法刪除，下次啟動或同步時再試
    }
  }

  private savePurgedAssets() {
    atomic(
      join(this.dir, '.local', 'purged-assets.json'),
      JSON.stringify({ purged: [...this.purgedAssets], candidates: [...this.purgeCandidates] }),
    )
  }

  /** 可從同步端清理的原檔。之後又被使用的會先排除。 */
  takePurgedAssets(items: Entry[]): string[] {
    const all = [...this.purgedAssets]
    if (!all.length) return []
    const used = this.referencedAssets(all, items)
    for (const h of all) {
      if (used.has(h)) this.purgedAssets.delete(h)
      else this.removeAssetFile(h)
    }
    return [...this.purgedAssets]
  }

  clearPurgedAssets(hashes: string[]) {
    if (!hashes.length) return
    for (const h of hashes) this.purgedAssets.delete(h)
    this.savePurgedAssets()
  }

  add(name: string, data: Uint8Array): Asset {
    const hash = createHash('sha256').update(data).digest('hex')
    const file = this.asset(hash)
    if (!existsSync(file)) atomic(file, data)
    const mime = detectMime(data, name)
    const safeName = safeFileName(name)
    this.assetsMeta[hash] = { ...this.assetsMeta[hash], hash, name: safeName, mime, size: data.byteLength }
    return { hash, name: safeName, mime, size: data.byteLength }
  }

  private devicePrefsPath() {
    return join(this.dir, '.local', 'device-prefs.json')
  }

  private loadDevicePrefs(legacy?: Partial<Prefs>): DevicePrefs {
    const file = this.devicePrefsPath()
    const { retention: _omit, ...defaultDevice } = defaults
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<DevicePrefs>
        return { ...defaultDevice, ...parsed }
      } catch {
        return { ...defaultDevice }
      }
    }
    if (legacy) {
      const { retention: _r, ...rest } = legacy
      return { ...defaultDevice, ...rest }
    }
    return { ...defaultDevice }
  }

  private saveDevicePrefs(device: DevicePrefs) {
    atomic(this.devicePrefsPath(), JSON.stringify(device, null, 2))
  }

  private apply({ root, devicePrefs, writes, removed }: Commit) {
    const now = Date.now()
    for (const n of writes) {
      const raw = JSON.stringify(n)
      const h = createHash('sha256').update(raw).digest('hex')
      this.recentSelfWrites.set(n.id, { hash: h, at: now })
      atomic(this.path(n.id), raw)
    }
    atomic(join(this.dir, 'root.json'), JSON.stringify(root))
    if (devicePrefs) {
      this.saveDevicePrefs(devicePrefs)
    }
    for (const id of removed) {
      this.recentSelfWrites.set(id, { hash: 'DELETED', at: now })
      if (existsSync(this.path(id))) unlinkSync(this.path(id))
    }
    unlinkSync(this.pending)
  }

  load(): Library {
    const file = join(this.dir, 'root.json')
    const root: Root = existsSync(file)
      ? JSON.parse(readFileSync(file, 'utf8'))
      : {
          schemaVersion: SCHEMA_VERSION,
          rootId: uid(),
          ids: [],
          sharedPrefs: { retention: defaults.retention },
          tombstones: {},
          assetsMeta: {},
        }
    if (root.schemaVersion !== 1 && root.schemaVersion !== SCHEMA_VERSION) throw Error('版本不相容')
    this.rootId = root.rootId || uid()
    this.tombstones = root.tombstones ? { ...root.tombstones } : {}
    this.assetsMeta = root.assetsMeta ? { ...root.assetsMeta } : {}
    this.templates = Array.isArray(root.templates) ? structuredClone(root.templates) : []
    this.savedSearches = Array.isArray(root.savedSearches) ? structuredClone(root.savedSearches) : []

    const items: Entry[] = root.ids.map((id) => {
      const n = JSON.parse(readFileSync(this.path(id), 'utf8'))
      if (n.id !== id || !Array.isArray(n.blocks)) throw Error('筆記無法讀取')
      // Backfill asset metadata from blocks if present locally
      this.backfillAssetMeta(n)
      return n
    })

    const retention: 0 | 30 =
      root.sharedPrefs?.retention ?? (root.prefs?.retention === 0 ? 0 : defaults.retention)
    const devicePrefs = this.loadDevicePrefs(root.prefs)
    const prefs: Prefs = { ...defaults, ...devicePrefs, retention }

    const survived = expire({ items, prefs })
    const survivedIds = new Set(survived.map((x) => x.id))
    const purgedNow = Date.now()
    for (const old of items) {
      if (!survivedIds.has(old.id)) {
        this.tombstones[old.id] = {
          id: old.id,
          deletedAt: old.deletedAt || purgedNow,
          purgedAt: purgedNow,
          revision: old.revision,
        }
      }
    }

    const lib = { prefs, items: survived }
    this.previous = new Map(items.map((n) => [n.id, n.revision]))
    this.db.exec('DELETE FROM content')
    this.index(lib.items, [])
    if (!existsSync(file)) {
      const n = entry()
      lib.items.push(n)
      prefs.current = n.id
    }
    // Migrate legacy root.json that stored device prefs, or persist fresh/expired state
    const needsMigration = Boolean(root.prefs) && !existsSync(this.devicePrefsPath())
    if (!existsSync(file) || lib.items.length !== items.length || needsMigration) {
      this.save(lib, { recordHistory: !needsMigration })
    }
    this.sweepAssets([...this.purgeCandidates], lib.items)
    this.takePurgedAssets(lib.items)
    return lib
  }

  private backfillAssetMeta(n: Entry) {
    for (const a of entryAssets(n)) {
      if (this.assetsMeta[a.hash]) continue
      const size = this.hasAssetFile(a.hash) ? statSync(this.asset(a.hash)).size : (a.size ?? 0)
      this.assetsMeta[a.hash] = { hash: a.hash, name: a.name, mime: a.mime, size }
    }
  }

  save(
    lib: Library,
    meta?: { actor?: Actor; summary?: string; batchId?: string; recordHistory?: boolean },
  ) {
    const ids = lib.items.map((n) => valid(n.id))
    if (new Set(ids).size !== ids.length) throw Error('筆記識別碼重複')
    const revisions = new Map(lib.items.map((n) => [n.id, n.revision]))
    const removed = [...this.previous.keys()].filter((k) => !revisions.has(k))
    const writes = lib.items.filter((n) => this.previous.get(n.id) !== n.revision)
    const prevRevs = new Map(this.previous)

    // Sync asset metadata from current blocks
    for (const n of writes) this.backfillAssetMeta(n)

    // 永久刪除的項目連同歷史一併移除，原檔則在確認沒有其他使用處後清理
    const purged = removed.filter((id) => this.tombstones[id])
    const candidates = writes.flatMap((n) => n.purgedContent || [])
    for (const id of purged) {
      if (existsSync(this.path(id)))
        candidates.push(...entryAssets(JSON.parse(readFileSync(this.path(id), 'utf8'))).map((x) => x.hash))
      for (const r of this.loadRevisions(id)) candidates.push(...entryAssets(r.snapshot).map((x) => x.hash))
    }

    const { shared, device } = splitPrefs(lib.prefs)
    const root: Root = {
      schemaVersion: SCHEMA_VERSION,
      rootId: this.rootId || (this.rootId = uid()),
      ids,
      sharedPrefs: shared,
      tombstones: this.tombstones,
      assetsMeta: this.assetsMeta,
      templates: this.templates,
      savedSearches: this.savedSearches,
    }
    const commit: Commit = { root, devicePrefs: device, writes, removed }
    if (existsSync(this.pending)) this.apply(JSON.parse(readFileSync(this.pending, 'utf8')))
    atomic(this.pending, JSON.stringify(commit))
    this.apply(commit)
    this.index(writes, removed)
    this.previous = revisions

    if (meta?.recordHistory !== false && writes.length > 0) {
      const actor = meta?.actor || USER_ACTOR
      for (const n of writes) {
        if (n.folder) continue
        const rec: RevisionRecord = {
          revision: n.revision,
          parentRevision: prevRevs.get(n.id) || null,
          ...(n.parentRevisions?.length ? { parentRevisions: n.parentRevisions } : {}),
          noteId: n.id,
          at: n.updated || Date.now(),
          actor,
          ...(meta?.batchId ? { batchId: meta.batchId } : {}),
          summary: meta?.summary || (prevRevs.has(n.id) ? '更新' : '建立') + (n.file ? '檔案' : '筆記'),
          snapshot: structuredClone(n),
        }
        this.appendRevision(rec)
      }
    }
    for (const id of purged) rmSync(this.historyPath(id), { force: true })
    this.sweepAssets(candidates, lib.items)
  }

  /**
   * Rebuilds `.local/index.sqlite` from scratch without touching agents, device prefs, or secret key (A16).
   */
  rebuildIndex(items: Entry[]): number {
    try {
      this.db.close()
    } catch {}
    const dbPath = join(this.dir, '.local', 'index.sqlite')
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      if (existsSync(dbPath + suffix)) {
        try {
          unlinkSync(dbPath + suffix)
        } catch {}
      }
    }
    this.db = this.openIndexDb()
    this.index(items, [])
    return items.filter((n) => !n.folder && !n.deletedAt).length
  }

  appendRevision(rec: RevisionRecord) {
    appendFileSync(this.historyPath(rec.noteId), JSON.stringify(rec) + '\n', 'utf8')
  }

  loadRevisions(noteId: string): RevisionRecord[] {
    const file = this.historyPath(noteId)
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RevisionRecord)
  }

  writeRevisionsRaw(noteId: string, records: RevisionRecord[]) {
    const unique = new Map<string, RevisionRecord>()
    for (const r of records) unique.set(r.revision, r)
    const sortedRecs = [...unique.values()].sort((a, b) => a.at - b.at)
    const content = sortedRecs.map((r) => JSON.stringify(r)).join('\n') + (sortedRecs.length ? '\n' : '')
    atomic(this.historyPath(noteId), content)
  }

  // --- Agents (local only, never synced) ---
  loadAgents(): AgentConfig[] {
    const file = join(this.dir, '.local', 'agents.json')
    if (!existsSync(file)) return []
    return JSON.parse(readFileSync(file, 'utf8')) as AgentConfig[]
  }

  saveAgents(agents: AgentConfig[]) {
    atomic(join(this.dir, '.local', 'agents.json'), JSON.stringify(agents, null, 2))
  }

  // --- Batches / Operation Groups ---
  loadBatches(): BatchRecord[] {
    const file = join(this.dir, 'changes', 'batches.json')
    if (!existsSync(file)) return []
    return JSON.parse(readFileSync(file, 'utf8')) as BatchRecord[]
  }

  saveBatches(batches: BatchRecord[]) {
    atomic(join(this.dir, 'changes', 'batches.json'), JSON.stringify(batches, null, 2))
  }

  // --- Audit Log (local only) ---
  appendAudit(entryRec: AuditEntry) {
    appendFileSync(join(this.dir, '.local', 'audit.jsonl'), JSON.stringify(entryRec) + '\n', 'utf8')
  }

  loadAudit(limit = 200): AuditEntry[] {
    const file = join(this.dir, '.local', 'audit.jsonl')
    if (!existsSync(file)) return []
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
    return lines
      .slice(-limit)
      .reverse()
      .map((line) => JSON.parse(line) as AuditEntry)
  }

  // --- Notifications (local only) ---
  loadNotifications(): NotificationItem[] {
    const file = join(this.dir, '.local', 'notifications.json')
    if (!existsSync(file)) return []
    return JSON.parse(readFileSync(file, 'utf8')) as NotificationItem[]
  }

  saveNotifications(items: NotificationItem[]) {
    atomic(join(this.dir, '.local', 'notifications.json'), JSON.stringify(items.slice(0, 200), null, 2))
  }

  // --- Idempotency Cache (local only) ---
  loadIdempotency(): Record<string, IdempotencyRecord> {
    const file = join(this.dir, '.local', 'idempotency.json')
    if (!existsSync(file)) return {}
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, IdempotencyRecord>
  }

  saveIdempotency(map: Record<string, IdempotencyRecord>) {
    const cutoff = Date.now() - 7 * 86400000
    const clean: Record<string, IdempotencyRecord> = {}
    for (const [k, v] of Object.entries(map)) {
      if (v.at >= cutoff) clean[k] = v
    }
    atomic(join(this.dir, '.local', 'idempotency.json'), JSON.stringify(clean))
  }

  // --- Phase 3: Sync Config, Base State, Conflicts, External Issues (all local only!) ---
  loadSyncConfig(): SyncConfig {
    const file = join(this.dir, '.local', 'sync-config.json')
    if (!existsSync(file)) return structuredClone(DEFAULT_SYNC_CONFIG)
    try {
      return { ...DEFAULT_SYNC_CONFIG, ...(JSON.parse(readFileSync(file, 'utf8')) as Partial<SyncConfig>) }
    } catch {
      return structuredClone(DEFAULT_SYNC_CONFIG)
    }
  }

  saveSyncConfig(cfg: SyncConfig) {
    atomic(join(this.dir, '.local', 'sync-config.json'), JSON.stringify(cfg, null, 2))
  }

  loadGDriveAuth(): GDriveAuth | null {
    const file = join(this.dir, '.local', 'gdrive-auth.json')
    if (!existsSync(file)) return null
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as GDriveAuth
    } catch {
      return null
    }
  }

  saveGDriveAuth(auth: GDriveAuth | null) {
    const file = join(this.dir, '.local', 'gdrive-auth.json')
    if (auth) atomic(file, JSON.stringify(auth, null, 2))
    else rmSync(file, { force: true })
  }

  loadSyncBase(): SyncBaseState {
    const file = join(this.dir, '.local', 'sync-base.json')
    if (!existsSync(file)) {
      return { lastSyncedAt: null, baseEntries: {}, baseTombstones: {}, remoteEtag: null, pendingOpIds: [] }
    }
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as SyncBaseState
    } catch {
      return { lastSyncedAt: null, baseEntries: {}, baseTombstones: {}, remoteEtag: null, pendingOpIds: [] }
    }
  }

  saveSyncBase(state: SyncBaseState) {
    atomic(join(this.dir, '.local', 'sync-base.json'), JSON.stringify(state))
  }

  loadConflicts(): SyncConflict[] {
    const file = join(this.dir, '.local', 'conflicts.json')
    if (!existsSync(file)) return []
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as SyncConflict[]
    } catch {
      return []
    }
  }

  saveConflicts(conflicts: SyncConflict[]) {
    atomic(join(this.dir, '.local', 'conflicts.json'), JSON.stringify(conflicts, null, 2))
  }

  loadExternalIssues(): ExternalIssue[] {
    const file = join(this.dir, '.local', 'external-issues.json')
    if (!existsSync(file)) return []
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as ExternalIssue[]
    } catch {
      return []
    }
  }

  saveExternalIssues(issues: ExternalIssue[]) {
    atomic(join(this.dir, '.local', 'external-issues.json'), JSON.stringify(issues.slice(0, 100), null, 2))
  }

  // --- Phase 4: Quick Note Draft (local only, survives unexpected close) ---
  loadQuickDraft(): QuickNoteDraft | null {
    const file = join(this.dir, '.local', 'quick-draft.json')
    if (!existsSync(file)) return null
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as QuickNoteDraft
    } catch {
      return null
    }
  }

  saveQuickDraft(draft: QuickNoteDraft) {
    atomic(join(this.dir, '.local', 'quick-draft.json'), JSON.stringify(draft, null, 2))
  }

  clearQuickDraft() {
    const file = join(this.dir, '.local', 'quick-draft.json')
    if (existsSync(file)) unlinkSync(file)
  }

  // 快速記事上次儲存的目標資料夾（僅本機，不同步）
  loadQuickFolder(): string {
    const file = join(this.dir, '.local', 'quick-folder.json')
    if (!existsSync(file)) return ''
    try {
      return String(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      return ''
    }
  }

  saveQuickFolder(folderId: string) {
    atomic(join(this.dir, '.local', 'quick-folder.json'), JSON.stringify(folderId))
  }

  // --- Phase 3: Recovery Points (local only, required before one-way overwrite) ---
  private recoveryRootDir() {
    return this.recoveryPointDirOverride || join(this.dir, '.local', 'recovery-points')
  }

  createRecoveryPoint(lib: Library, reason: string, provider: SyncProviderKind): RecoveryPoint {
    const rootDir = this.recoveryRootDir()
    mkdirSync(rootDir, { recursive: true })
    const id = `rp-${Date.now()}-${uid().slice(0, 8)}`
    const rpDir = join(rootDir, id)
    mkdirSync(rpDir, { recursive: true })
    const meta: RecoveryPoint = {
      id,
      createdAt: Date.now(),
      reason,
      provider,
      noteCount: lib.items.length,
    }
    const payload = {
      meta,
      rootId: this.rootId,
      tombstones: this.tombstones,
      assetsMeta: this.assetsMeta,
      library: lib,
    }
    atomic(join(rpDir, 'snapshot.json'), JSON.stringify(payload))
    return meta
  }

  listRecoveryPoints(): RecoveryPoint[] {
    const rootDir = this.recoveryRootDir()
    if (!existsSync(rootDir)) return []
    const out: RecoveryPoint[] = []
    for (const name of readdirSync(rootDir)) {
      const snap = join(rootDir, name, 'snapshot.json')
      if (!existsSync(snap)) continue
      try {
        const parsed = JSON.parse(readFileSync(snap, 'utf8')) as { meta: RecoveryPoint }
        if (parsed.meta) out.push(parsed.meta)
      } catch {}
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  loadRecoverySnapshot(id: string): {
    meta: RecoveryPoint
    rootId: string
    tombstones: Record<string, TombstoneRecord>
    assetsMeta: Record<string, AssetMeta>
    library: Library
  } {
    if (!/^rp-[0-9]+-[a-f0-9-]+$/.test(id)) throw Error('無效的復原點識別碼')
    const snap = join(this.recoveryRootDir(), id, 'snapshot.json')
    if (!existsSync(snap)) throw Error('找不到指定的復原點')
    return JSON.parse(readFileSync(snap, 'utf8'))
  }

  deleteRecoveryPoint(id: string) {
    if (!/^rp-[0-9]+-[a-f0-9-]+$/.test(id)) return
    const rpDir = join(this.recoveryRootDir(), id)
    if (existsSync(rpDir)) rmSync(rpDir, { recursive: true, force: true })
  }

  private index(notes: Entry[], removed: string[]) {
    this.db.exec('BEGIN')
    try {
      const del = this.db.prepare('DELETE FROM content WHERE id=?')
      const add = this.db.prepare('INSERT INTO content VALUES(?,?,?)')
      for (const id of removed) del.run(id)
      for (const n of notes) {
        del.run(n.id)
        if (!n.deletedAt && !n.folder)
          for (const line of searchable(n)) add.run(n.id, line.block, line.text)
      }
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  search(q: string): Hit[] {
    return this.db
      .prepare(
        "SELECT id,block,body AS snippet FROM content WHERE instr(lower(body),lower(?))>0 ORDER BY (block='') DESC LIMIT 100",
      )
      .all(q) as unknown as Hit[]
  }

  close() {
    this.db.close()
  }
}
