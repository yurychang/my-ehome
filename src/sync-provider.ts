import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { GITHUB_ASSET_LIMIT } from './model.ts'
import type {
  AssetMeta,
  Entry,
  RevisionRecord,
  SavedSearch,
  SyncConfig,
  SyncFolderConfig,
  SyncGDriveConfig,
  SyncGitHubConfig,
  SyncProviderKind,
  TemplateItem,
  TombstoneRecord,
} from './model.ts'

export type RemoteNoteSummary = {
  id: string
  revision: string
  updated: number
  deletedAt: number
  title: string
  folder: boolean
}

export type RemoteManifest = {
  schemaVersion: number
  rootId: string
  updatedAt: number
  sharedPrefs: { retention: 0 | 30 }
  notes: Record<string, RemoteNoteSummary>
  tombstones: Record<string, TombstoneRecord>
  assetsMeta: Record<string, AssetMeta>
  templates?: TemplateItem[]
  savedSearches?: SavedSearch[]
  opIds?: string[]
}

/** 含獨立檔案的格式。較舊的程式不認得，因此讀到更新的版本時必須停止。 */
export const MANIFEST_VERSION = 2

function parseManifest(raw: string): RemoteManifest {
  const manifest = JSON.parse(raw) as RemoteManifest
  if (manifest.schemaVersion > MANIFEST_VERSION) {
    throw new SyncProviderError('INCOMPATIBLE', '同步資料由較新版本的 My EHome 寫入，請先更新這台裝置', false)
  }
  return manifest
}

export class SyncProviderError extends Error {
  code: string
  retryable: boolean
  constructor(code: string, message: string, retryable = true) {
    super(message)
    this.code = code
    this.retryable = retryable
  }
}

export interface SyncProvider {
  readonly kind: SyncProviderKind
  readonly label: string
  readonly maxAssetBytes: number
  checkConnection(): Promise<{ ok: boolean; detail?: string }>
  readManifest(): Promise<{ manifest: RemoteManifest | null; etag: string | null }>
  writeManifest(manifest: RemoteManifest, expectedEtag: string | null): Promise<{ etag: string }>
  readNote(id: string): Promise<Entry | null>
  writeNote(entry: Entry): Promise<void>
  /** 連同歷史一併刪除。 */
  deleteNote(id: string): Promise<void>
  readHistory(id: string): Promise<RevisionRecord[]>
  writeHistory(id: string, records: RevisionRecord[]): Promise<void>
  hasAsset(hash: string): Promise<boolean>
  /** 將原檔寫入 dest 並校驗雜湊。遠端沒有時回傳 false。 */
  readAsset(hash: string, dest: string, signal?: AbortSignal): Promise<boolean>
  writeAsset(hash: string, file: string, meta: AssetMeta, signal?: AbortSignal): Promise<void>
  deleteAsset(hash: string): Promise<void>
}

/** 續傳中的上傳網址，中斷或重新啟動後可接續。 */
export type UploadSessions = {
  get(hash: string): string | undefined
  set(hash: string, url: string | null): void
}

function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 分段讀取計算雜湊，記憶體用量不隨檔案大小增加。 */
async function hashFile(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk)
  return hash.digest('hex')
}

async function verifyDownload(file: string, hash: string, label: string) {
  if ((await hashFile(file)) !== hash) {
    rmSync(file, { force: true })
    throw new SyncProviderError('CHECKSUM_MISMATCH', `${label} ${hash.slice(0, 12)} 內容校驗不符`, true)
  }
}

async function assertUploadable(file: string, limit: number): Promise<number> {
  const { size } = await stat(file)
  if (size > limit) throw new SyncProviderError('ASSET_TOO_LARGE', '附件超過同步服務的單檔限制', false)
  return size
}

function atomicWrite(file: string, data: string | Uint8Array) {
  writeFileSync(file + '.tmp', data, { flush: true })
  renameSync(file + '.tmp', file)
}

function assertValidId(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new SyncProviderError('INVALID_ID', '無效的筆記識別碼', false)
}

function assertValidHash(hash: string) {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new SyncProviderError('INVALID_HASH', '無效的附件雜湊', false)
}

// ============================================================================
// 1. Local Folder Sync Provider (本機資料夾 / 雲端磁碟資料夾 / NAS)
// ============================================================================
export class LocalFolderSyncProvider implements SyncProvider {
  readonly kind = 'folder' as const
  readonly label: string
  readonly maxAssetBytes: number
  private dir: string

  constructor(cfg: SyncFolderConfig, maxAssetBytes = Infinity) {
    if (!cfg.path?.trim()) {
      throw new SyncProviderError('INVALID_CONFIG', '請指定同步資料夾路徑', false)
    }
    this.dir = cfg.path.trim()
    this.label = `本機資料夾 (${this.dir})`
    this.maxAssetBytes = maxAssetBytes
  }

  private ensureDirs() {
    for (const sub of ['', 'notes', 'history', 'assets']) {
      mkdirSync(sub ? join(this.dir, sub) : this.dir, { recursive: true })
    }
  }

  async checkConnection() {
    try {
      this.ensureDirs()
      return { ok: true, detail: this.dir }
    } catch (err) {
      throw new SyncProviderError(
        'FOLDER_UNAVAILABLE',
        `無法存取同步資料夾: ${err instanceof Error ? err.message : String(err)}`,
        true,
      )
    }
  }

  async readManifest(): Promise<{ manifest: RemoteManifest | null; etag: string | null }> {
    this.ensureDirs()
    const file = join(this.dir, 'sync-manifest.json')
    if (!existsSync(file)) return { manifest: null, etag: null }
    const raw = readFileSync(file, 'utf8')
    return { manifest: parseManifest(raw), etag: sha256(raw) }
  }

  async writeManifest(manifest: RemoteManifest, expectedEtag: string | null): Promise<{ etag: string }> {
    this.ensureDirs()
    const file = join(this.dir, 'sync-manifest.json')
    const currentEtag = existsSync(file) ? sha256(readFileSync(file, 'utf8')) : null
    if (expectedEtag !== currentEtag) {
      throw new SyncProviderError('ETAG_MISMATCH', '遠端同步清單已變更，需重新讀取合併', true)
    }
    const raw = JSON.stringify(manifest, null, 2)
    atomicWrite(file, raw)
    return { etag: sha256(raw) }
  }

  async readNote(id: string): Promise<Entry | null> {
    assertValidId(id)
    const file = join(this.dir, 'notes', id + '.json')
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8')) as Entry
  }

  async writeNote(entry: Entry): Promise<void> {
    assertValidId(entry.id)
    this.ensureDirs()
    atomicWrite(join(this.dir, 'notes', entry.id + '.json'), JSON.stringify(entry))
  }

  async deleteNote(id: string): Promise<void> {
    assertValidId(id)
    const file = join(this.dir, 'notes', id + '.json')
    if (existsSync(file)) unlinkSync(file)
    rmSync(join(this.dir, 'history', id + '.jsonl'), { force: true })
  }

  async readHistory(id: string): Promise<RevisionRecord[]> {
    assertValidId(id)
    const file = join(this.dir, 'history', id + '.jsonl')
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as RevisionRecord)
  }

  async writeHistory(id: string, records: RevisionRecord[]): Promise<void> {
    assertValidId(id)
    this.ensureDirs()
    const raw = records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '')
    atomicWrite(join(this.dir, 'history', id + '.jsonl'), raw)
  }

  async hasAsset(hash: string): Promise<boolean> {
    assertValidHash(hash)
    return existsSync(join(this.dir, 'assets', hash))
  }

  async readAsset(hash: string, dest: string, signal?: AbortSignal): Promise<boolean> {
    assertValidHash(hash)
    const file = join(this.dir, 'assets', hash)
    if (!existsSync(file)) return false
    await pipeline(createReadStream(file), createWriteStream(dest), { signal })
    await verifyDownload(dest, hash, '遠端附件')
    return true
  }

  async writeAsset(hash: string, source: string, _meta: AssetMeta, signal?: AbortSignal): Promise<void> {
    assertValidHash(hash)
    await assertUploadable(source, this.maxAssetBytes)
    this.ensureDirs()
    const file = join(this.dir, 'assets', hash)
    if (existsSync(file)) return
    const digest = createHash('sha256')
    try {
      await pipeline(
        createReadStream(source),
        async function* (chunks: AsyncIterable<Buffer>) {
          for await (const chunk of chunks) {
            digest.update(chunk)
            yield chunk
          }
        },
        createWriteStream(file + '.tmp', { flush: true }),
        { signal },
      )
      if (digest.digest('hex') !== hash) {
        throw new SyncProviderError('CHECKSUM_MISMATCH', '上傳附件雜湊不符', false)
      }
      renameSync(file + '.tmp', file)
    } catch (err) {
      rmSync(file + '.tmp', { force: true })
      if ((err as NodeJS.ErrnoException).code === 'ENOSPC') {
        throw new SyncProviderError('STORAGE_FULL', '同步資料夾所在的磁碟空間不足', true)
      }
      throw err
    }
  }

  async deleteAsset(hash: string): Promise<void> {
    assertValidHash(hash)
    rmSync(join(this.dir, 'assets', hash), { force: true })
  }
}

// ============================================================================
// 2. GitHub Sync Provider (GitHub REST Contents API, private repo by default)
// ============================================================================
export class GitHubSyncProvider implements SyncProvider {
  readonly kind = 'github' as const
  readonly label: string
  readonly maxAssetBytes: number
  private cfg: SyncGitHubConfig
  private base: string
  private shaCache = new Map<string, string>()

  constructor(cfg: SyncGitHubConfig, maxAssetBytes = GITHUB_ASSET_LIMIT) {
    if (!cfg.owner?.trim() || !cfg.repo?.trim() || !cfg.token?.trim()) {
      throw new SyncProviderError('INVALID_CONFIG', 'GitHub 同步需要擁有者、儲存庫名稱與存取憑證', false)
    }
    this.cfg = {
      ...cfg,
      owner: cfg.owner.trim(),
      repo: cfg.repo.trim(),
      branch: (cfg.branch || 'main').trim(),
      private: cfg.private !== false,
    }
    this.base = (cfg.apiBaseUrl || 'https://api.github.com').replace(/\/+$/, '')
    this.label = `GitHub (${this.cfg.owner}/${this.cfg.repo})`
    this.maxAssetBytes = maxAssetBytes
  }

  private async send(
    method: string,
    path: string,
    accept: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    let res: Response
    try {
      res = await fetch(`${this.base}${path}`, {
        method,
        signal,
        headers: {
          authorization: `Bearer ${this.cfg.token}`,
          accept,
          'user-agent': 'My-EHome-Sync/0.3',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
    } catch (err) {
      throw new SyncProviderError(
        'NETWORK_ERROR',
        `無法連線至 GitHub: ${err instanceof Error ? err.message : String(err)}`,
        true,
      )
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel()
      throw new SyncProviderError('AUTH_FAILED', `GitHub 憑證無效或權限不足 (${res.status})`, false)
    }
    if (res.status >= 500 || res.status === 429) {
      await res.body?.cancel()
      throw new SyncProviderError('REMOTE_UNAVAILABLE', `GitHub 服務暫時不可用 (${res.status})`, true)
    }
    return res
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<{ status: number; json: any }> {
    const res = await this.send(method, path, 'application/vnd.github+json', body, signal)
    const text = await res.text()
    let json: any = null
    if (text) {
      try {
        json = JSON.parse(text)
      } catch {
        json = { message: text }
      }
    }
    return { status: res.status, json }
  }

  async checkConnection() {
    const repoPath = `/repos/${encodeURIComponent(this.cfg.owner)}/${encodeURIComponent(this.cfg.repo)}`
    const res = await this.request('GET', repoPath)
    if (res.status === 404) {
      // Auto-create private repo by default
      const created = await this.request('POST', '/user/repos', {
        name: this.cfg.repo,
        private: this.cfg.private !== false,
        auto_init: true,
        description: 'My EHome sync storage',
      })
      if (created.status >= 200 && created.status < 300) {
        return { ok: true, detail: `已建立私人儲存庫 ${this.cfg.owner}/${this.cfg.repo}` }
      }
      throw new SyncProviderError('REPO_NOT_FOUND', `找不到或無法建立 GitHub 儲存庫 ${this.cfg.owner}/${this.cfg.repo}`, false)
    }
    if (res.status < 200 || res.status >= 300) {
      throw new SyncProviderError('GITHUB_ERROR', `檢查 GitHub 儲存庫失敗 (${res.status})`, true)
    }
    const isPrivate = Boolean(res.json?.private)
    if (this.cfg.private && !isPrivate) {
      return { ok: true, detail: '警告: 此 GitHub 儲存庫為公開庫，私密筆記將以明文存放' }
    }
    return { ok: true, detail: `${this.cfg.owner}/${this.cfg.repo} (${isPrivate ? '私人' : '公開'})` }
  }

  private contentPath(rel: string) {
    return `/repos/${encodeURIComponent(this.cfg.owner)}/${encodeURIComponent(this.cfg.repo)}/contents/${rel}`
  }

  private refPath(rel: string) {
    return `${this.contentPath(rel)}?ref=${encodeURIComponent(this.cfg.branch)}`
  }

  private async getMeta(rel: string): Promise<{ sha: string; content: string; size: number } | null> {
    const res = await this.request('GET', this.refPath(rel))
    if (res.status === 404) return null
    if (res.status < 200 || res.status >= 300) {
      throw new SyncProviderError('GITHUB_READ_ERROR', `讀取 GitHub 檔案 ${rel} 失敗 (${res.status})`, true)
    }
    const sha = String(res.json.sha || '')
    this.shaCache.set(rel, sha)
    return { sha, content: String(res.json.content || '').replace(/\s+/g, ''), size: Number(res.json.size) || 0 }
  }

  /** 超過 1 MB 的檔案不會隨中繼資料回傳內容，必須另以 raw 格式讀取。 */
  private async getRaw(rel: string, signal?: AbortSignal): Promise<Response | null> {
    const res = await this.send('GET', this.refPath(rel), 'application/vnd.github.raw+json', undefined, signal)
    if (res.status === 404) return null
    if (!res.ok) {
      throw new SyncProviderError('GITHUB_READ_ERROR', `讀取 GitHub 檔案 ${rel} 失敗 (${res.status})`, true)
    }
    return res
  }

  private async getFile(rel: string): Promise<{ data: Buffer; sha: string } | null> {
    const meta = await this.getMeta(rel)
    if (!meta) return null
    if (meta.content || !meta.size) return { data: Buffer.from(meta.content, 'base64'), sha: meta.sha }
    const raw = await this.getRaw(rel)
    return raw && { data: Buffer.from(await raw.arrayBuffer()), sha: meta.sha }
  }

  private async putFile(
    rel: string,
    data: Buffer,
    message: string,
    expectedSha?: string | null,
    signal?: AbortSignal,
  ): Promise<string> {
    const sha = expectedSha === undefined ? (await this.getMeta(rel))?.sha || null : expectedSha
    const res = await this.request('PUT', this.contentPath(rel), {
      message,
      content: data.toString('base64'),
      branch: this.cfg.branch,
      ...(sha ? { sha } : {}),
    }, signal)
    if (res.status === 409 || res.status === 422) {
      throw new SyncProviderError('ETAG_MISMATCH', 'GitHub 遠端版本已更新，需重讀合併', true)
    }
    if (res.status < 200 || res.status >= 300) {
      throw new SyncProviderError('GITHUB_WRITE_ERROR', `寫入 GitHub 檔案 ${rel} 失敗 (${res.status})`, true)
    }
    const newSha = String(res.json?.content?.sha || sha256(data))
    this.shaCache.set(rel, newSha)
    return newSha
  }

  async readManifest(): Promise<{ manifest: RemoteManifest | null; etag: string | null }> {
    const f = await this.getFile('sync-manifest.json')
    if (!f) return { manifest: null, etag: null }
    return { manifest: parseManifest(f.data.toString('utf8')), etag: f.sha }
  }

  async writeManifest(manifest: RemoteManifest, expectedEtag: string | null): Promise<{ etag: string }> {
    const raw = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8')
    const newSha = await this.putFile('sync-manifest.json', raw, 'My EHome: update sync manifest', expectedEtag)
    return { etag: newSha }
  }

  async readNote(id: string): Promise<Entry | null> {
    assertValidId(id)
    const f = await this.getFile(`notes/${id}.json`)
    if (!f) return null
    return JSON.parse(f.data.toString('utf8')) as Entry
  }

  async writeNote(entry: Entry): Promise<void> {
    assertValidId(entry.id)
    await this.putFile(`notes/${entry.id}.json`, Buffer.from(JSON.stringify(entry), 'utf8'), `My EHome: sync note ${entry.id}`)
  }

  async deleteNote(id: string): Promise<void> {
    assertValidId(id)
    await this.deleteFile(`notes/${id}.json`, `My EHome: purge note ${id}`)
    await this.deleteFile(`history/${id}.jsonl`, `My EHome: purge history ${id}`)
  }

  private async deleteFile(rel: string, message: string): Promise<void> {
    const existing = await this.getMeta(rel)
    if (!existing) return
    const res = await this.request('DELETE', this.contentPath(rel), {
      message,
      sha: existing.sha,
      branch: this.cfg.branch,
    })
    if (res.status >= 300 && res.status !== 404) {
      throw new SyncProviderError('GITHUB_WRITE_ERROR', `刪除 GitHub 檔案 ${rel} 失敗 (${res.status})`, true)
    }
    this.shaCache.delete(rel)
  }

  async readHistory(id: string): Promise<RevisionRecord[]> {
    assertValidId(id)
    const f = await this.getFile(`history/${id}.jsonl`)
    if (!f) return []
    return f.data
      .toString('utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as RevisionRecord)
  }

  async writeHistory(id: string, records: RevisionRecord[]): Promise<void> {
    assertValidId(id)
    const raw = records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '')
    await this.putFile(`history/${id}.jsonl`, Buffer.from(raw, 'utf8'), `My EHome: sync history ${id}`)
  }

  async hasAsset(hash: string): Promise<boolean> {
    assertValidHash(hash)
    return Boolean(await this.getMeta(`assets/${hash}`))
  }

  async readAsset(hash: string, dest: string, signal?: AbortSignal): Promise<boolean> {
    assertValidHash(hash)
    const res = await this.getRaw(`assets/${hash}`, signal)
    if (!res) return false
    if (res.body) await pipeline(Readable.fromWeb(res.body as never), createWriteStream(dest), { signal })
    else writeFileSync(dest, '')
    await verifyDownload(dest, hash, 'GitHub 附件')
    return true
  }

  async writeAsset(hash: string, file: string, _meta: AssetMeta, signal?: AbortSignal): Promise<void> {
    assertValidHash(hash)
    await assertUploadable(file, this.maxAssetBytes)
    if (await this.hasAsset(hash)) return
    // 內容介面只接受單一 JSON，因此需整份讀入。上限 50 MB
    const data = await readFile(file)
    if (sha256(data) !== hash) {
      throw new SyncProviderError('CHECKSUM_MISMATCH', '上傳附件雜湊不符', false)
    }
    await this.putFile(`assets/${hash}`, data, `My EHome: upload asset ${hash.slice(0, 12)}`, null, signal)
  }

  async deleteAsset(hash: string): Promise<void> {
    assertValidHash(hash)
    await this.deleteFile(`assets/${hash}`, `My EHome: purge asset ${hash.slice(0, 12)}`)
  }
}

// ============================================================================
// 3. Google Drive Sync Provider (Google Drive v3 REST API)
// ============================================================================
/** 傳入被拒絕的憑證時必須換發新的憑證。 */
export type GDriveTokenSource = (rejected?: string) => Promise<string>

/** 分段大小必須是 256 KB 的倍數。 */
const DRIVE_CHUNK = 8 * 1024 * 1024
const MAX_RETRIES = 5

/** 連線中斷後的重試間隔，每次加倍。 */
export const retryPolicy = { baseMs: 500 }

const pause = (attempt: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    setTimeout(() => (signal?.aborted ? reject(signal.reason) : resolve()), Math.min(retryPolicy.baseMs * 2 ** attempt, 8000))
  })

export class GoogleDriveSyncProvider implements SyncProvider {
  readonly kind = 'gdrive' as const
  readonly label: string
  readonly maxAssetBytes: number
  private cfg: SyncGDriveConfig
  private base: string
  private getToken: GDriveTokenSource
  private sessions: UploadSessions

  constructor(
    cfg: SyncGDriveConfig,
    maxAssetBytes = Infinity,
    tokenSource?: GDriveTokenSource,
    sessions: UploadSessions = { get: () => undefined, set: () => {} },
  ) {
    this.sessions = sessions
    const fixed = cfg.accessToken?.trim()
    if (!fixed && !tokenSource) {
      throw new SyncProviderError('INVALID_CONFIG', '請先登入 Google Drive', false)
    }
    this.getToken = fixed ? async () => fixed : tokenSource!
    this.cfg = {
      ...cfg,
      folderId: (cfg.folderId || '').trim(),
      folderName: (cfg.folderName || 'My EHome').trim(),
    }
    this.base = (cfg.apiBaseUrl || 'https://www.googleapis.com').replace(/\/+$/, '')
    this.label = `Google Drive (${this.cfg.folderName})`
    this.maxAssetBytes = maxAssetBytes
  }

  /** 送出請求並換發失效的憑證。內容尚未讀取，由呼叫端決定如何處理。 */
  private async send(
    method: string,
    path: string,
    opts: { body?: Buffer | string; headers?: Record<string, string>; signal?: AbortSignal } = {},
    rejected?: string,
  ): Promise<Response> {
    const token = await this.getToken(rejected)
    let res: Response
    try {
      res = await fetch(`${this.base}${path}`, {
        method,
        signal: opts.signal,
        headers: { authorization: `Bearer ${token}`, ...opts.headers },
        body: opts.body ? (typeof opts.body === 'string' ? opts.body : new Uint8Array(opts.body)) : undefined,
      })
    } catch (err) {
      throw new SyncProviderError(
        'NETWORK_ERROR',
        `無法連線至 Google Drive: ${err instanceof Error ? err.message : String(err)}`,
        true,
      )
    }
    // 憑證可能提早失效，換發後重試一次
    if (res.status === 401 && rejected === undefined) {
      await res.body?.cancel()
      return this.send(method, path, opts, token)
    }
    return res
  }

  private assertOk(status: number, json: any) {
    if (status === 401) {
      throw new SyncProviderError('AUTH_FAILED', 'Google Drive 登入已失效，請到「設定 → 同步」重新登入', false)
    }
    if (status === 403) {
      const why = String(json?.error?.errors?.[0]?.reason || '')
      if (why === 'storageQuotaExceeded') {
        throw new SyncProviderError('STORAGE_FULL', 'Google Drive 空間不足', true)
      }
      if (/rateLimitExceeded/i.test(why)) {
        throw new SyncProviderError('REMOTE_UNAVAILABLE', 'Google Drive 請求過於頻繁，稍後會重試', true)
      }
      const detail = json?.error?.message ? `: ${json.error.message}` : ''
      throw new SyncProviderError('AUTH_FAILED', `Google Drive 拒絕存取 (403)${detail}`, false)
    }
    if (status >= 500 || status === 429) {
      throw new SyncProviderError('REMOTE_UNAVAILABLE', `Google Drive 服務暫時不可用 (${status})`, true)
    }
  }

  private async req(
    method: string,
    path: string,
    opts?: { body?: Buffer | string; contentType?: string; headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<{ status: number; buf: Buffer; json: any; headers: Headers }> {
    const res = await this.send(method, path, {
      body: opts?.body,
      signal: opts?.signal,
      headers: { ...opts?.headers, ...(opts?.contentType ? { 'content-type': opts.contentType } : {}) },
    })
    const buf = Buffer.from(await res.arrayBuffer())
    let json: any = null
    const ct = res.headers.get('content-type') || ''
    if (ct.includes('application/json') && buf.length) {
      try {
        json = JSON.parse(buf.toString('utf8'))
      } catch {}
    }
    this.assertOk(res.status, json)
    return { status: res.status, buf, json, headers: res.headers }
  }

  async account(): Promise<{ id: string; name: string }> {
    const res = await this.req('GET', '/drive/v3/about?fields=user(displayName,emailAddress,permissionId)')
    const user = res.json?.user
    if (!user?.permissionId) {
      throw new SyncProviderError('GDRIVE_READ_ERROR', '無法取得 Google 帳號資訊，請重新登入', true)
    }
    return { id: String(user.permissionId), name: String(user.emailAddress || user.displayName || '') }
  }

  private async ensureFolderId(): Promise<string> {
    if (this.cfg.folderId) return this.cfg.folderId
    const q = `name='${this.cfg.folderName.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
    const list = await this.req('GET', `/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)`)
    const existing = list.json?.files?.[0]
    if (existing?.id) {
      this.cfg.folderId = existing.id
      return existing.id
    }
    const created = await this.req('POST', '/drive/v3/files?fields=id,name', {
      contentType: 'application/json',
      body: JSON.stringify({
        name: this.cfg.folderName,
        mimeType: 'application/vnd.google-apps.folder',
      }),
    })
    if (created.status < 200 || created.status >= 300 || !created.json?.id) {
      throw new SyncProviderError('GDRIVE_FOLDER_ERROR', '無法在 Google Drive 建立同步資料夾', true)
    }
    this.cfg.folderId = created.json.id
    return this.cfg.folderId
  }

  async checkConnection() {
    const fid = await this.ensureFolderId()
    return { ok: true, detail: `Google Drive 資料夾 ${this.cfg.folderName} (${fid})` }
  }

  private async findFile(name: string): Promise<{ id: string; version?: string } | null> {
    return (await this.findFiles(name))[0] || null
  }

  private async findFiles(name: string): Promise<Array<{ id: string; version?: string }>> {
    const folderId = await this.ensureFolderId()
    const q = `name='${name.replace(/'/g, "\\'")}' and '${folderId}' in parents and trashed=false`
    const res = await this.req('GET', `/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,version)`)
    const files: Array<{ id: unknown; version?: unknown }> = res.json?.files || []
    return files.map((f) => ({ id: String(f.id), version: f.version ? String(f.version) : undefined }))
  }

  private async downloadFile(name: string): Promise<{ id: string; data: Buffer } | null> {
    const meta = await this.findFile(name)
    if (!meta) return null
    const res = await this.req('GET', `/drive/v3/files/${encodeURIComponent(meta.id)}?alt=media`)
    if (res.status === 404) return null
    if (res.status < 200 || res.status >= 300) {
      throw new SyncProviderError('GDRIVE_READ_ERROR', `下載 Google Drive 檔案 ${name} 失敗 (${res.status})`, true)
    }
    return { id: meta.id, data: res.buf }
  }

  private async uploadFile(name: string, data: Buffer, mimeType: string): Promise<string> {
    const folderId = await this.ensureFolderId()
    const existing = await this.findFile(name)
    const boundary = 'ehome_drive_boundary_' + Date.now()
    const metaPart = JSON.stringify(
      existing ? { name, mimeType } : { name, parents: [folderId], mimeType },
    )
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metaPart}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
      data,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ])
    const url = existing
      ? `/upload/drive/v3/files/${encodeURIComponent(existing.id)}?uploadType=multipart&fields=id,version`
      : `/upload/drive/v3/files?uploadType=multipart&fields=id,version`
    const res = await this.req(existing ? 'PATCH' : 'POST', url, {
      contentType: `multipart/related; boundary=${boundary}`,
      body,
    })
    if (res.status < 200 || res.status >= 300) {
      throw new SyncProviderError('GDRIVE_WRITE_ERROR', `上傳 Google Drive 檔案 ${name} 失敗 (${res.status})`, true)
    }
    return sha256(data)
  }

  async readManifest(): Promise<{ manifest: RemoteManifest | null; etag: string | null }> {
    const f = await this.downloadFile('sync-manifest.json')
    if (!f) return { manifest: null, etag: null }
    return { manifest: parseManifest(f.data.toString('utf8')), etag: sha256(f.data) }
  }

  async writeManifest(manifest: RemoteManifest, expectedEtag: string | null): Promise<{ etag: string }> {
    const cur = await this.downloadFile('sync-manifest.json')
    const curEtag = cur ? sha256(cur.data) : null
    if (expectedEtag !== curEtag) {
      throw new SyncProviderError('ETAG_MISMATCH', 'Google Drive 遠端清單已變更，需重讀合併', true)
    }
    const raw = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8')
    const etag = await this.uploadFile('sync-manifest.json', raw, 'application/json')
    return { etag }
  }

  async readNote(id: string): Promise<Entry | null> {
    assertValidId(id)
    const f = await this.downloadFile(`note_${id}.json`)
    if (!f) return null
    return JSON.parse(f.data.toString('utf8')) as Entry
  }

  async writeNote(entry: Entry): Promise<void> {
    assertValidId(entry.id)
    await this.uploadFile(`note_${entry.id}.json`, Buffer.from(JSON.stringify(entry), 'utf8'), 'application/json')
  }

  async deleteNote(id: string): Promise<void> {
    assertValidId(id)
    await this.deleteFile(`note_${id}.json`)
    await this.deleteFile(`history_${id}.jsonl`)
  }

  private async deleteFile(name: string): Promise<void> {
    // 兩台裝置同時上傳時可能產生同名檔案，需一併刪除
    for (const { id } of await this.findFiles(name)) {
      const res = await this.req('DELETE', `/drive/v3/files/${encodeURIComponent(id)}`)
      if (res.status >= 300 && res.status !== 404) {
        throw new SyncProviderError('GDRIVE_WRITE_ERROR', `刪除 Google Drive 檔案 ${name} 失敗 (${res.status})`, true)
      }
    }
  }

  async readHistory(id: string): Promise<RevisionRecord[]> {
    assertValidId(id)
    const f = await this.downloadFile(`history_${id}.jsonl`)
    if (!f) return []
    return f.data
      .toString('utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as RevisionRecord)
  }

  async writeHistory(id: string, records: RevisionRecord[]): Promise<void> {
    assertValidId(id)
    const raw = records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '')
    await this.uploadFile(`history_${id}.jsonl`, Buffer.from(raw, 'utf8'), 'application/x-ndjson')
  }

  async hasAsset(hash: string): Promise<boolean> {
    assertValidHash(hash)
    return Boolean(await this.findFile(`asset_${hash}`))
  }

  async readAsset(hash: string, dest: string, signal?: AbortSignal): Promise<boolean> {
    assertValidHash(hash)
    const meta = await this.findFile(`asset_${hash}`)
    if (!meta) return false
    for (let attempt = 0; ; ) {
      const have = existsSync(dest) ? statSync(dest).size : 0
      try {
        const res = await this.send('GET', `/drive/v3/files/${encodeURIComponent(meta.id)}?alt=media`, {
          signal,
          headers: have ? { range: `bytes=${have}-` } : {},
        })
        if (res.status === 404) return false
        if (res.status !== 416) {
          if (!res.ok) {
            this.assertOk(res.status, await res.json().catch(() => null))
            throw new SyncProviderError('GDRIVE_READ_ERROR', `下載 Google Drive 附件失敗 (${res.status})`, false)
          }
          const flags = res.status === 206 ? 'a' : 'w'
          if (res.body) {
            await pipeline(Readable.fromWeb(res.body as never), createWriteStream(dest, { flags }), { signal })
          } else writeFileSync(dest, '', { flag: flags })
        }
        break
      } catch (err) {
        if (signal?.aborted || (err instanceof SyncProviderError && !err.retryable)) throw err
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENOSPC') throw err
        // 有進度就重新計次，只有連續失敗才放棄
        const progressed = existsSync(dest) && statSync(dest).size > have
        attempt = progressed ? 1 : attempt + 1
        if (attempt > MAX_RETRIES) {
          throw err instanceof SyncProviderError
            ? err
            : new SyncProviderError('NETWORK_ERROR', '下載 Google Drive 附件中斷', true)
        }
        await pause(attempt, signal)
      }
    }
    await verifyDownload(dest, hash, 'Google Drive 附件')
    return true
  }

  async writeAsset(hash: string, file: string, meta: AssetMeta, signal?: AbortSignal): Promise<void> {
    assertValidHash(hash)
    const size = await assertUploadable(file, this.maxAssetBytes)
    if (await this.hasAsset(hash)) return
    const saved = this.sessions.get(hash)
    let url = saved || (await this.startUpload(hash, size, meta, signal))
    // 接續先前的上傳時，須先詢問已收到多少
    let offset: number | null = saved ? null : 0
    let best = 0
    let restarted = false
    const fd = await open(file, 'r')
    try {
      for (let attempt = 0; ; ) {
        try {
          const chunk = Buffer.alloc(offset === null ? 0 : Math.min(DRIVE_CHUNK, size - offset))
          if (chunk.length) await fd.read(chunk, 0, chunk.length, offset!)
          const range = chunk.length ? `bytes ${offset}-${offset! + chunk.length - 1}/${size}` : `bytes */${size}`
          // 上傳網址本身即為授權，不附帶登入憑證
          const res = await fetch(url, {
            method: 'PUT',
            signal,
            redirect: 'manual',
            headers: { 'content-range': range },
            body: new Uint8Array(chunk),
          })
          if (res.status === 200 || res.status === 201) {
            const remote = (await res.json().catch(() => null)) as { id?: string; sha256Checksum?: string } | null
            this.sessions.set(hash, null)
            if (remote?.sha256Checksum && remote.sha256Checksum !== hash) {
              if (remote.id) await this.req('DELETE', `/drive/v3/files/${encodeURIComponent(remote.id)}`)
              throw new SyncProviderError('CHECKSUM_MISMATCH', '上傳附件雜湊不符', false)
            }
            return
          }
          const body = await res.json().catch(() => null)
          if (res.status === 308) {
            const received = /-(\d+)$/.exec(res.headers.get('range') || '')
            const next: number = received ? Number(received[1]) + 1 : 0
            if (next > best) {
              best = next
              attempt = 0
            } else if (offset !== null && ++attempt > MAX_RETRIES) {
              throw new SyncProviderError('NETWORK_ERROR', '上傳 Google Drive 附件沒有進度', false)
            }
            offset = next
            continue
          }
          if ((res.status === 404 || res.status === 410) && !restarted) {
            // 上傳網址約一週後失效，只能重新開始
            restarted = true
            best = 0
            this.sessions.set(hash, null)
            url = await this.startUpload(hash, size, meta, signal)
            offset = 0
            continue
          }
          this.assertOk(res.status, body)
          throw new SyncProviderError('GDRIVE_WRITE_ERROR', `上傳 Google Drive 附件失敗 (${res.status})`, false)
        } catch (err) {
          if (signal?.aborted) throw err
          if (err instanceof SyncProviderError && (!err.retryable || err.code === 'STORAGE_FULL')) throw err
          if (++attempt > MAX_RETRIES) {
            throw err instanceof SyncProviderError
              ? err
              : new SyncProviderError('NETWORK_ERROR', '上傳 Google Drive 附件中斷，下次同步會接續', true)
          }
          await pause(attempt, signal)
          offset = null
        }
      }
    } finally {
      await fd.close()
    }
  }

  private async startUpload(hash: string, size: number, meta: AssetMeta, signal?: AbortSignal): Promise<string> {
    const mime = meta.mime || 'application/octet-stream'
    const res = await this.req('POST', '/upload/drive/v3/files?uploadType=resumable&fields=id,sha256Checksum', {
      signal,
      contentType: 'application/json; charset=UTF-8',
      headers: { 'x-upload-content-type': mime, 'x-upload-content-length': String(size) },
      body: JSON.stringify({ name: `asset_${hash}`, parents: [await this.ensureFolderId()], mimeType: mime }),
    })
    const url = res.headers.get('location')
    if (res.status !== 200 || !url) {
      throw new SyncProviderError('GDRIVE_WRITE_ERROR', `無法開始上傳 Google Drive 附件 (${res.status})`, true)
    }
    this.sessions.set(hash, url)
    return url
  }

  async deleteAsset(hash: string): Promise<void> {
    assertValidHash(hash)
    await this.deleteFile(`asset_${hash}`)
  }
}

export function createSyncProvider(
  cfg: SyncConfig,
  gdriveToken?: GDriveTokenSource,
  uploads?: UploadSessions,
): SyncProvider | null {
  if (cfg.provider === 'none') return null
  const maxBytes = cfg.maxAssetBytes
  if (cfg.provider === 'folder') {
    if (!cfg.folder) throw new SyncProviderError('INVALID_CONFIG', '缺少本機資料夾同步設定', false)
    return new LocalFolderSyncProvider(cfg.folder, maxBytes)
  }
  if (cfg.provider === 'github') {
    if (!cfg.github) throw new SyncProviderError('INVALID_CONFIG', '缺少 GitHub 同步設定', false)
    return new GitHubSyncProvider(cfg.github, maxBytes)
  }
  if (cfg.provider === 'gdrive') {
    if (!cfg.gdrive) throw new SyncProviderError('INVALID_CONFIG', '缺少 Google Drive 同步設定', false)
    return new GoogleDriveSyncProvider(cfg.gdrive, maxBytes, gdriveToken, uploads)
  }
  throw new SyncProviderError('INVALID_CONFIG', `不支援的同步提供者: ${cfg.provider}`, false)
}
