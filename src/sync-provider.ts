import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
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
  schemaVersion: 1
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
  deleteNote(id: string): Promise<void>
  readHistory(id: string): Promise<RevisionRecord[]>
  writeHistory(id: string, records: RevisionRecord[]): Promise<void>
  hasAsset(hash: string): Promise<boolean>
  readAsset(hash: string): Promise<Buffer | null>
  writeAsset(hash: string, data: Buffer, meta: AssetMeta): Promise<void>
}

function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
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

  constructor(cfg: SyncFolderConfig, maxAssetBytes = 100 * 1024 * 1024) {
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
    return { manifest: JSON.parse(raw) as RemoteManifest, etag: sha256(raw) }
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

  async readAsset(hash: string): Promise<Buffer | null> {
    assertValidHash(hash)
    const file = join(this.dir, 'assets', hash)
    if (!existsSync(file)) return null
    const data = readFileSync(file)
    if (sha256(data) !== hash) {
      throw new SyncProviderError('CHECKSUM_MISMATCH', `遠端附件 ${hash.slice(0, 12)} 內容校驗不符`, true)
    }
    return data
  }

  async writeAsset(hash: string, data: Buffer, _meta: AssetMeta): Promise<void> {
    assertValidHash(hash)
    if (data.byteLength > this.maxAssetBytes) {
      throw new SyncProviderError('ASSET_TOO_LARGE', '附件超過同步提供者單檔大小限制', false)
    }
    if (sha256(data) !== hash) {
      throw new SyncProviderError('CHECKSUM_MISMATCH', '上傳附件雜湊不符', false)
    }
    this.ensureDirs()
    const file = join(this.dir, 'assets', hash)
    if (!existsSync(file)) atomicWrite(file, data)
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

  constructor(cfg: SyncGitHubConfig, maxAssetBytes = 50 * 1024 * 1024) {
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

  private async request(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
    let res: Response
    try {
      res = await fetch(`${this.base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.cfg.token}`,
          accept: 'application/vnd.github+json',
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
    const text = await res.text()
    let json: any = null
    if (text) {
      try {
        json = JSON.parse(text)
      } catch {
        json = { message: text }
      }
    }
    if (res.status === 401 || res.status === 403) {
      throw new SyncProviderError('AUTH_FAILED', `GitHub 憑證無效或權限不足 (${res.status})`, false)
    }
    if (res.status >= 500 || res.status === 429) {
      throw new SyncProviderError('REMOTE_UNAVAILABLE', `GitHub 服務暫時不可用 (${res.status})`, true)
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

  private async getFile(rel: string): Promise<{ data: Buffer; sha: string } | null> {
    const res = await this.request('GET', `${this.contentPath(rel)}?ref=${encodeURIComponent(this.cfg.branch)}`)
    if (res.status === 404) return null
    if (res.status < 200 || res.status >= 300) {
      throw new SyncProviderError('GITHUB_READ_ERROR', `讀取 GitHub 檔案 ${rel} 失敗 (${res.status})`, true)
    }
    const sha = String(res.json.sha || '')
    this.shaCache.set(rel, sha)
    const contentB64 = String(res.json.content || '').replace(/\s+/g, '')
    return { data: Buffer.from(contentB64, 'base64'), sha }
  }

  private async putFile(rel: string, data: Buffer, message: string, expectedSha?: string | null): Promise<string> {
    let sha = expectedSha
    if (sha === undefined) {
      const existing = await this.getFile(rel)
      sha = existing?.sha || null
    }
    const res = await this.request('PUT', this.contentPath(rel), {
      message,
      content: data.toString('base64'),
      branch: this.cfg.branch,
      ...(sha ? { sha } : {}),
    })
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
    return { manifest: JSON.parse(f.data.toString('utf8')) as RemoteManifest, etag: f.sha }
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
    const rel = `notes/${id}.json`
    const existing = await this.getFile(rel)
    if (!existing) return
    await this.request('DELETE', this.contentPath(rel), {
      message: `My EHome: purge note ${id}`,
      sha: existing.sha,
      branch: this.cfg.branch,
    })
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
    const f = await this.getFile(`assets/${hash}`)
    return Boolean(f)
  }

  async readAsset(hash: string): Promise<Buffer | null> {
    assertValidHash(hash)
    const f = await this.getFile(`assets/${hash}`)
    if (!f) return null
    if (sha256(f.data) !== hash) {
      throw new SyncProviderError('CHECKSUM_MISMATCH', `GitHub 附件 ${hash.slice(0, 12)} 內容校驗不符`, true)
    }
    return f.data
  }

  async writeAsset(hash: string, data: Buffer, _meta: AssetMeta): Promise<void> {
    assertValidHash(hash)
    if (data.byteLength > this.maxAssetBytes) {
      throw new SyncProviderError('ASSET_TOO_LARGE', '附件超過 GitHub 單檔限制', false)
    }
    if (sha256(data) !== hash) {
      throw new SyncProviderError('CHECKSUM_MISMATCH', '上傳附件雜湊不符', false)
    }
    if (await this.hasAsset(hash)) return
    await this.putFile(`assets/${hash}`, data, `My EHome: upload asset ${hash.slice(0, 12)}`)
  }
}

// ============================================================================
// 3. Google Drive Sync Provider (Google Drive v3 REST API)
// ============================================================================
/** 傳入被拒絕的憑證時必須換發新的憑證。 */
export type GDriveTokenSource = (rejected?: string) => Promise<string>

export class GoogleDriveSyncProvider implements SyncProvider {
  readonly kind = 'gdrive' as const
  readonly label: string
  readonly maxAssetBytes: number
  private cfg: SyncGDriveConfig
  private base: string
  private getToken: GDriveTokenSource

  constructor(cfg: SyncGDriveConfig, maxAssetBytes = 100 * 1024 * 1024, tokenSource?: GDriveTokenSource) {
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

  private async req(
    method: string,
    path: string,
    opts?: { body?: Buffer | string; contentType?: string },
    rejected?: string,
  ): Promise<{ status: number; buf: Buffer; json: any }> {
    const token = await this.getToken(rejected)
    let res: Response
    try {
      res = await fetch(`${this.base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(opts?.contentType ? { 'content-type': opts.contentType } : {}),
        },
        body: opts?.body ? (typeof opts.body === 'string' ? opts.body : new Uint8Array(opts.body)) : undefined,
      })
    } catch (err) {
      throw new SyncProviderError(
        'NETWORK_ERROR',
        `無法連線至 Google Drive: ${err instanceof Error ? err.message : String(err)}`,
        true,
      )
    }
    const buf = Buffer.from(await res.arrayBuffer())
    let json: any = null
    const ct = res.headers.get('content-type') || ''
    if (ct.includes('application/json') && buf.length) {
      try {
        json = JSON.parse(buf.toString('utf8'))
      } catch {}
    }
    // 憑證可能提早失效，換發後重試一次
    if (res.status === 401 && rejected === undefined) return this.req(method, path, opts, token)
    if (res.status === 401) {
      throw new SyncProviderError('AUTH_FAILED', 'Google Drive 登入已失效，請到「設定 → 同步」重新登入', false)
    }
    if (res.status === 403) {
      const detail = json?.error?.message ? `: ${json.error.message}` : ''
      throw new SyncProviderError('AUTH_FAILED', `Google Drive 拒絕存取 (403)${detail}`, false)
    }
    if (res.status >= 500 || res.status === 429) {
      throw new SyncProviderError('REMOTE_UNAVAILABLE', `Google Drive 服務暫時不可用 (${res.status})`, true)
    }
    return { status: res.status, buf, json }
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
    const folderId = await this.ensureFolderId()
    const q = `name='${name.replace(/'/g, "\\'")}' and '${folderId}' in parents and trashed=false`
    const res = await this.req('GET', `/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,version)`)
    const file = res.json?.files?.[0]
    return file ? { id: String(file.id), version: file.version ? String(file.version) : undefined } : null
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
    return { manifest: JSON.parse(f.data.toString('utf8')) as RemoteManifest, etag: sha256(f.data) }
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
    const existing = await this.findFile(`note_${id}.json`)
    if (!existing) return
    await this.req('DELETE', `/drive/v3/files/${encodeURIComponent(existing.id)}`)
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

  async readAsset(hash: string): Promise<Buffer | null> {
    assertValidHash(hash)
    const f = await this.downloadFile(`asset_${hash}`)
    if (!f) return null
    if (sha256(f.data) !== hash) {
      throw new SyncProviderError('CHECKSUM_MISMATCH', `Google Drive 附件 ${hash.slice(0, 12)} 內容校驗不符`, true)
    }
    return f.data
  }

  async writeAsset(hash: string, data: Buffer, meta: AssetMeta): Promise<void> {
    assertValidHash(hash)
    if (data.byteLength > this.maxAssetBytes) {
      throw new SyncProviderError('ASSET_TOO_LARGE', '附件超過 Google Drive 單檔限制', false)
    }
    if (sha256(data) !== hash) {
      throw new SyncProviderError('CHECKSUM_MISMATCH', '上傳附件雜湊不符', false)
    }
    if (await this.hasAsset(hash)) return
    await this.uploadFile(`asset_${hash}`, data, meta.mime || 'application/octet-stream')
  }
}

export function createSyncProvider(cfg: SyncConfig, gdriveToken?: GDriveTokenSource): SyncProvider | null {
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
    return new GoogleDriveSyncProvider(cfg.gdrive, maxBytes, gdriveToken)
  }
  throw new SyncProviderError('INVALID_CONFIG', `不支援的同步提供者: ${cfg.provider}`, false)
}
