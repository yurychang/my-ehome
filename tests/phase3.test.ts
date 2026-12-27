import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
import { mkdtempSync, rmSync, writeFileSync, readFileSync, unlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CoreService } from '../src/core.ts'
import { startCoreHttpServer } from '../src/http.ts'
import { createSyncProvider, SyncProviderError, type SyncProvider } from '../src/sync-provider.ts'
import { parseZip } from '../src/zip.ts'
import { block, entry, runsToHtml, uid, type Entry, type Library, type SyncConfig } from '../src/model.ts'

const PNG_PUBLIC = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)
const PNG_PRIVATE = Buffer.concat([PNG_PUBLIC, Buffer.from('SECRET_PRIVATE_IMAGE_MARKER_9981')])
const SHARED_PDF = Buffer.from('%PDF-1.4\n% My EHome Phase 3 shared itinerary attachment\n')

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeNote(
  title: string,
  blocks: ReturnType<typeof block>[],
  extra: Partial<Entry> = {},
): Entry {
  return {
    ...entry('', false, title),
    ...extra,
    blocks,
  }
}

// ============================================================================
// Mock GitHub REST API Server (verifies private repo default + Contents API)
// ============================================================================
async function startMockGitHubServer(): Promise<{
  url: string
  createdRepos: Array<{ name: string; private: boolean }>
  files: Map<string, { contentB64: string; sha: string }>
  close: () => Promise<void>
}> {
  const createdRepos: Array<{ name: string; private: boolean }> = []
  const repos = new Map<string, { name: string; private: boolean }>()
  const files = new Map<string, { contentB64: string; sha: string }>()

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const jsonBody = rawBody ? JSON.parse(rawBody) : null
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const method = req.method || 'GET'
    const auth = req.headers.authorization || ''

    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }

    if (auth !== 'Bearer gh_test_token') return send(401, { message: 'Bad credentials' })

    if (method === 'POST' && url.pathname === '/user/repos') {
      const rec = { name: String(jsonBody.name), private: Boolean(jsonBody.private) }
      createdRepos.push(rec)
      repos.set(rec.name, rec)
      return send(201, rec)
    }

    const repoMatch = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)$/)
    if (method === 'GET' && repoMatch) {
      const repoName = decodeURIComponent(repoMatch[2])
      const existing = repos.get(repoName)
      if (!existing) return send(404, { message: 'Not Found' })
      return send(200, existing)
    }

    const contentMatch = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/)
    if (contentMatch) {
      const rel = contentMatch[3]
      if (method === 'GET') {
        const f = files.get(rel)
        if (!f) return send(404, { message: 'Not Found' })
        return send(200, { path: rel, sha: f.sha, content: f.contentB64, encoding: 'base64' })
      }
      if (method === 'PUT') {
        const existing = files.get(rel)
        if (existing && jsonBody.sha !== existing.sha) {
          return send(409, { message: 'sha mismatch' })
        }
        const sha = createHash('sha256').update(String(jsonBody.content)).digest('hex')
        files.set(rel, { contentB64: String(jsonBody.content), sha })
        return send(200, { content: { path: rel, sha } })
      }
      if (method === 'DELETE') {
        files.delete(rel)
        return send(200, { commit: { sha: 'deleted' } })
      }
    }

    return send(404, { message: 'Unknown route' })
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    createdRepos,
    files,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

// ============================================================================
// Mock Google Drive v3 REST API Server
// ============================================================================
async function startMockGDriveServer(): Promise<{
  url: string
  files: Map<string, { id: string; name: string; parents: string[]; mimeType: string; data: Buffer }>
  close: () => Promise<void>
}> {
  const files = new Map<
    string,
    { id: string; name: string; parents: string[]; mimeType: string; data: Buffer }
  >()
  let seq = 1

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const rawBuf = Buffer.concat(chunks)
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const method = req.method || 'GET'

    const sendJson = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }

    if (req.headers.authorization !== 'Bearer gd_test_token') {
      return sendJson(401, { error: 'unauthorized' })
    }

    // List files
    if (method === 'GET' && url.pathname === '/drive/v3/files') {
      const q = url.searchParams.get('q') || ''
      const nameMatch = q.match(/name='([^']+)'/)
      const parentMatch = q.match(/'([^']+)' in parents/)
      const isFolder = q.includes('application/vnd.google-apps.folder')
      const matched = [...files.values()].filter((f) => {
        if (nameMatch && f.name !== nameMatch[1]) return false
        if (parentMatch && !f.parents.includes(parentMatch[1])) return false
        if (isFolder && f.mimeType !== 'application/vnd.google-apps.folder') return false
        return true
      })
      return sendJson(200, { files: matched.map((f) => ({ id: f.id, name: f.name, version: '1' })) })
    }

    // Create folder metadata
    if (method === 'POST' && url.pathname === '/drive/v3/files') {
      const body = JSON.parse(rawBuf.toString('utf8'))
      const id = `gd_${seq++}`
      files.set(id, {
        id,
        name: body.name,
        parents: body.parents || [],
        mimeType: body.mimeType || 'application/octet-stream',
        data: Buffer.alloc(0),
      })
      return sendJson(200, { id, name: body.name })
    }

    // Download or Delete by ID
    const fileMatch = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/)
    if (fileMatch) {
      const id = decodeURIComponent(fileMatch[1])
      if (method === 'GET') {
        const f = files.get(id)
        if (!f) return sendJson(404, { error: 'not found' })
        res.writeHead(200, { 'content-type': f.mimeType })
        res.end(f.data)
        return
      }
      if (method === 'DELETE') {
        files.delete(id)
        return sendJson(204, {})
      }
    }

    // Multipart upload (POST create / PATCH update)
    const uploadMatch = url.pathname.match(/^\/upload\/drive\/v3\/files(?:\/([^/]+))?$/)
    if (uploadMatch && (method === 'POST' || method === 'PATCH')) {
      const ct = String(req.headers['content-type'] || '')
      const bMatch = ct.match(/boundary=([^\s;]+)/)
      const boundary = bMatch ? bMatch[1] : ''
      const sep = Buffer.from(`--${boundary}`)
      const parts: Buffer[] = []
      let pos = 0
      while (true) {
        const idx = rawBuf.indexOf(sep, pos)
        if (idx < 0) break
        if (pos > 0) parts.push(rawBuf.subarray(pos, idx))
        pos = idx + sep.length
      }
      const extractBody = (part: Buffer) => {
        const hdrEnd = part.indexOf(Buffer.from('\r\n\r\n'))
        if (hdrEnd < 0) return Buffer.alloc(0)
        // strip trailing \r\n
        let body = part.subarray(hdrEnd + 4)
        if (body.length >= 2 && body[body.length - 2] === 13 && body[body.length - 1] === 10) {
          body = body.subarray(0, body.length - 2)
        }
        return body
      }
      const meta = JSON.parse(extractBody(parts[0]).toString('utf8'))
      const fileData = extractBody(parts[1])
      const existingId = uploadMatch[1] ? decodeURIComponent(uploadMatch[1]) : null
      if (existingId && files.has(existingId)) {
        const prev = files.get(existingId)!
        files.set(existingId, { ...prev, name: meta.name || prev.name, data: Buffer.from(fileData) })
        return sendJson(200, { id: existingId, version: String(seq++) })
      }
      const id = `gd_${seq++}`
      files.set(id, {
        id,
        name: meta.name,
        parents: meta.parents || [],
        mimeType: meta.mimeType || 'application/octet-stream',
        data: Buffer.from(fileData),
      })
      return sendJson(200, { id, version: '1' })
    }

    return sendJson(404, { error: 'unknown route' })
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    files,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

// ============================================================================
// A12: Local Folder, GitHub, Google Drive; same-name different-ID merge;
//      one-way overwrite recovery point & abort on failure; pause editing
// ============================================================================
test('A12 三種同步來源（本機資料夾、GitHub 私人庫、Google Drive）、同名不同 ID 合併、復原點與暫停本機編輯', async () => {
  const dirA = tempDir('ehome-p3-a12-a-')
  const dirB = tempDir('ehome-p3-a12-b-')
  const syncFolder = tempDir('ehome-p3-a12-folder-')
  const ghServer = await startMockGitHubServer()
  const gdServer = await startMockGDriveServer()

  const coreA = new CoreService(dirA, { watchExternal: false })
  const coreB = new CoreService(dirB, { watchExternal: false })

  try {
    // 1. Local folder: create same-name different-ID notes on A and B
    const noteA = makeNote('東北角散步', [block('p', 'A 裝置的東北角行程')])
    const noteB = makeNote('東北角散步', [block('p', 'B 裝置的東北角行程')])
    coreA.userSave({ ...coreA.userLoad(), items: [noteA] })
    coreB.userSave({ ...coreB.userLoad(), items: [noteB] })

    const folderCfg: SyncConfig = {
      provider: 'folder',
      autoSync: false,
      paused: false,
      downloadMode: 'full',
      pinnedOfflineIds: [],
      plaintextAcknowledged: true,
      folder: { path: syncFolder },
    }
    await coreA.userSyncConnect(folderCfg, 'merge')

    // Preview on B detects same-name different-ID before committing (and canceling changes nothing)
    const previewB = await coreB.userSyncPreview(folderCfg)
    assert.equal(previewB.sameNameDifferentId.length, 1, '預覽應偵測同名不同 ID')
    assert.equal(coreB.userLoad().items.length, 1, '僅預覽取消不應改動本機筆記')

    // Connect B with default merge -> BOTH same-name different-ID notes preserved!
    await coreB.userSyncConnect(folderCfg, 'merge')
    await coreA.userSyncRun()
    assert.equal(coreB.userLoad().items.length, 2, '預設合併應保留雙端同名不同 ID 筆記')
    assert.equal(coreA.userLoad().items.length, 2, '雙端同步後均應擁有兩篇筆記')

    // 2. One-way overwrite ABORTS when recovery point cannot be created!
    const impossiblePath = join(dirB, 'root.json', 'cannot-mkdir-under-file')
    coreB.store.recoveryPointDirOverride = impossiblePath
    await assert.rejects(
      () => coreB.userSyncConnect(folderCfg, 'pull_overwrite'),
      (err: any) => err.code === 'RECOVERY_POINT_FAILED',
      '無法建立復原點時必須停止單向覆蓋',
    )
    coreB.store.recoveryPointDirOverride = undefined

    // 3. Successful one-way overwrite creates recovery point & can restore back
    const extraLocal = makeNote('僅存在本機的草稿', [block('p', '覆蓋前內容')])
    coreB.userSave({ ...coreB.userLoad(), items: [...coreB.userLoad().items, extraLocal] })
    const overwriteRes = await coreB.userSyncConnect(folderCfg, 'pull_overwrite')
    assert.ok(overwriteRes.recoveryPointId, '單向覆蓋前應建立復原點')
    assert.equal(
      coreB.userLoad().items.some((x) => x.id === extraLocal.id),
      false,
      '遠端覆蓋本機後應以遠端為準',
    )
    const restored = coreB.userSyncRestoreRecoveryPoint(overwriteRes.recoveryPointId!)
    assert.equal(
      restored.library.items.some((x) => x.id === extraLocal.id),
      true,
      '透過復原點應能完整還原覆蓋前筆記',
    )

    // 4. Pause sync -> local editing still works, remote unchanged until resume
    coreA.userSyncPause()
    assert.equal(coreA.userSyncStatus().state, 'paused')
    const pausedNote = makeNote('暫停期間建立', [block('p', '離線暫停編輯正常')])
    coreA.userSave({ ...coreA.userLoad(), items: [...coreA.userLoad().items, pausedNote] })
    assert.equal(coreA.userLoad().items.some((x) => x.id === pausedNote.id), true)
    await coreB.userSyncRun()
    assert.equal(coreB.userLoad().items.some((x) => x.id === pausedNote.id), false, '暫停期間不應推送至遠端')
    await coreA.userSyncResume()
    await coreB.userSyncRun()
    assert.equal(coreB.userLoad().items.some((x) => x.id === pausedNote.id), true, '恢復同步後應完成推送')

    // 5. GitHub provider (defaults to private repo!)
    const ghCfg: SyncConfig = {
      provider: 'github',
      autoSync: false,
      paused: false,
      downloadMode: 'full',
      pinnedOfflineIds: [],
      plaintextAcknowledged: true,
      github: {
        owner: 'peter',
        repo: 'ehome-private-vault',
        branch: 'main',
        token: 'gh_test_token',
        private: true,
        apiBaseUrl: ghServer.url,
      },
    }
    await coreA.userSyncConnect(ghCfg, 'push_overwrite')
    assert.equal(ghServer.createdRepos.length, 1)
    assert.equal(ghServer.createdRepos[0].private, true, 'GitHub 同步預設應建立私人儲存庫')

    const dirGhB = tempDir('ehome-p3-a12-ghb-')
    const coreGhB = new CoreService(dirGhB, { watchExternal: false })
    try {
      await coreGhB.userSyncConnect(ghCfg, 'pull_overwrite')
      assert.equal(
        coreGhB.userLoad().items.some((x) => x.id === pausedNote.id),
        true,
        'GitHub 第二台裝置應能拉回完整筆記',
      )
    } finally {
      coreGhB.close()
      rmSync(dirGhB, { recursive: true, force: true })
    }

    // 6. Google Drive provider
    const gdCfg: SyncConfig = {
      provider: 'gdrive',
      autoSync: false,
      paused: false,
      downloadMode: 'full',
      pinnedOfflineIds: [],
      plaintextAcknowledged: true,
      gdrive: {
        folderId: '',
        folderName: 'My EHome Sync',
        accessToken: 'gd_test_token',
        apiBaseUrl: gdServer.url,
      },
    }
    await coreA.userSyncConnect(gdCfg, 'push_overwrite')
    const dirGdB = tempDir('ehome-p3-a12-gdb-')
    const coreGdB = new CoreService(dirGdB, { watchExternal: false })
    try {
      await coreGdB.userSyncConnect(gdCfg, 'pull_overwrite')
      assert.equal(
        coreGdB.userLoad().items.some((x) => x.id === pausedNote.id),
        true,
        'Google Drive 第二台裝置應能拉回完整筆記',
      )
    } finally {
      coreGdB.close()
      rmSync(dirGdB, { recursive: true, force: true })
    }
  } finally {
    coreA.close()
    coreB.close()
    await ghServer.close()
    await gdServer.close()
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
    rmSync(syncFolder, { recursive: true, force: true })
  }
})

// ============================================================================
// A13: Offline multi-block auto-merge, same-span & delete-vs-edit conflicts,
//      non-blocking sync for other notes, two-parent resolution convergence
// ============================================================================
test('A13 離線異區塊自動合併、同片段與一刪一改保留兩版衝突、不阻擋他篇、解決後雙親修訂收斂', async () => {
  const dirA = tempDir('ehome-p3-a13-a-')
  const dirB = tempDir('ehome-p3-a13-b-')
  const syncFolder = tempDir('ehome-p3-a13-folder-')
  const coreA = new CoreService(dirA, { watchExternal: false })
  const coreB = new CoreService(dirB, { watchExternal: false })

  try {
    const b1 = block('p', '區塊一原文')
    const b2 = block('p', '區塊二原文')
    const sharedNote = makeNote('共同筆記', [b1, b2])
    const deleteConflictNote = makeNote('一刪一改筆記', [block('p', '初始內文')])
    const healthyNote = makeNote('不受阻擋筆記', [block('p', '初始內容')])

    coreA.userSave({ ...coreA.userLoad(), items: [sharedNote, deleteConflictNote, healthyNote] })
    const cfg: SyncConfig = {
      provider: 'folder',
      autoSync: false,
      paused: false,
      downloadMode: 'full',
      pinnedOfflineIds: [],
      plaintextAcknowledged: true,
      folder: { path: syncFolder },
    }
    await coreA.userSyncConnect(cfg, 'push_overwrite')
    await coreB.userSyncConnect(cfg, 'pull_overwrite')

    // 1. Offline edits on DIFFERENT blocks -> lossless auto-merge!
    const libA1 = coreA.userLoad()
    const nA1 = libA1.items.find((x) => x.id === sharedNote.id)!
    nA1.blocks[0] = { ...nA1.blocks[0], text: 'A 修改了區塊一', revision: uid() }
    nA1.revision = uid()
    coreA.userSave(libA1)

    const libB1 = coreB.userLoad()
    const nB1 = libB1.items.find((x) => x.id === sharedNote.id)!
    nB1.blocks[1] = { ...nB1.blocks[1], text: 'B 修改了區塊二', revision: uid() }
    nB1.revision = uid()
    coreB.userSave(libB1)

    await coreA.userSyncRun()
    await coreB.userSyncRun()
    await coreA.userSyncRun()

    assert.equal(coreB.userSyncConflicts().length, 0, '修改不同區塊應自動無損合併')
    const mergedA = coreA.userLoad().items.find((x) => x.id === sharedNote.id)!
    const mergedB = coreB.userLoad().items.find((x) => x.id === sharedNote.id)!
    assert.equal(mergedA.blocks[0].text, 'A 修改了區塊一')
    assert.equal(mergedA.blocks[1].text, 'B 修改了區塊二')
    assert.equal(mergedB.blocks[0].text, 'A 修改了區塊一')
    assert.equal(mergedB.blocks[1].text, 'B 修改了區塊二')

    // 2. Same block edited differently + Delete-vs-Edit + Unrelated healthy note edited concurrently
    const libA2 = coreA.userLoad()
    const sA2 = libA2.items.find((x) => x.id === sharedNote.id)!
    sA2.blocks[0] = { ...sA2.blocks[0], text: 'A 版本衝突文字', revision: uid() }
    sA2.revision = uid()
    const dA2 = libA2.items.find((x) => x.id === deleteConflictNote.id)!
    dA2.deletedAt = Date.now() // A trashes it
    dA2.revision = uid()
    const hA2 = libA2.items.find((x) => x.id === healthyNote.id)!
    hA2.blocks[0] = { ...hA2.blocks[0], text: '未決衝突期間仍成功同步的新文字', revision: uid() }
    hA2.revision = uid()
    coreA.userSave(libA2)

    const libB2 = coreB.userLoad()
    const sB2 = libB2.items.find((x) => x.id === sharedNote.id)!
    sB2.blocks[0] = { ...sB2.blocks[0], text: 'B 版本衝突文字', revision: uid() }
    sB2.revision = uid()
    const dB2 = libB2.items.find((x) => x.id === deleteConflictNote.id)!
    dB2.blocks[0] = { ...dB2.blocks[0], text: 'B 仍在修改的文字', revision: uid() }
    dB2.revision = uid()
    coreB.userSave(libB2)

    await coreA.userSyncRun()
    await coreB.userSyncRun()

    const conflictsB = coreB.userSyncConflicts()
    assert.equal(conflictsB.length, 2, '應偵測同片段修改衝突與一刪一改衝突')
    const sameSpanConflict = conflictsB.find((c) => c.noteId === sharedNote.id)!
    const delModConflict = conflictsB.find((c) => c.noteId === deleteConflictNote.id)!
    assert.ok(sameSpanConflict.local && sameSpanConflict.remote, '同片段衝突應保留兩版')
    assert.ok(delModConflict.local && delModConflict.remote, '一刪一改衝突應保留兩版')

    // Unrelated note STILL synced despite unresolved conflicts!
    const hB2 = coreB.userLoad().items.find((x) => x.id === healthyNote.id)!
    assert.equal(
      hB2.blocks[0].text,
      '未決衝突期間仍成功同步的新文字',
      '未決衝突不得阻擋其他筆記傳輸',
    )

    // 3. Resolve conflicts -> produces two-parent revision -> both devices converge!
    const customEntry = structuredClone(sameSpanConflict.local!)
    customEntry.blocks[0] = {
      ...customEntry.blocks[0],
      text: 'A 與 B 合併後定稿',
      revision: uid(),
    }
    coreB.userSyncResolveConflict(sameSpanConflict.id, { action: 'custom', customEntry })
    coreB.userSyncResolveConflict(delModConflict.id, { action: 'keep_local' })

    const resolvedB = coreB.userLoad().items.find((x) => x.id === sharedNote.id)!
    assert.equal(resolvedB.parentRevisions?.length, 2, '解決衝突應產生雙親修訂')
    assert.equal(coreB.userSyncConflicts().length, 0)

    await coreB.userSyncRun()
    await coreA.userSyncRun()

    const finalA = coreA.userLoad().items.find((x) => x.id === sharedNote.id)!
    const finalB = coreB.userLoad().items.find((x) => x.id === sharedNote.id)!
    assert.equal(finalA.blocks[0].text, 'A 與 B 合併後定稿', '解決後雙端應完全收斂')
    assert.equal(finalB.blocks[0].text, 'A 與 B 合併後定稿')
    assert.equal(coreA.userSyncConflicts().length, 0)
  } finally {
    coreA.close()
    coreB.close()
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
    rmSync(syncFolder, { recursive: true, force: true })
  }
})

// ============================================================================
// A14: Interrupted asset transfer retry + checksum, failure != synced,
//      on-demand offline missing prompt & pinned offline asset readable
// ============================================================================
test('A14 附件傳輸中斷重試與校驗、失敗不顯示已同步、按需模式離線缺檔與常駐附件可開', async () => {
  const dirA = tempDir('ehome-p3-a14-a-')
  const dirB = tempDir('ehome-p3-a14-b-')
  const syncFolder = tempDir('ehome-p3-a14-folder-')
  const coreA = new CoreService(dirA, { watchExternal: false })
  const coreB = new CoreService(dirB, { watchExternal: false })

  try {
    const pinnedAsset = coreA.userAddAsset('coast.png', PNG_PUBLIC)
    const onDemandAsset = coreA.userAddAsset('itinerary.pdf', SHARED_PDF)

    const pinnedImgBlk = block('image', '')
    pinnedImgBlk.asset = pinnedAsset
    const pinnedNote = makeNote('常駐筆記', [block('p', '一定要離線看'), pinnedImgBlk])

    const lazyFileBlk = block('file', '')
    lazyFileBlk.asset = onDemandAsset
    const lazyNote = makeNote('按需筆記', [block('p', '大附件按需下載'), lazyFileBlk])

    coreA.userSave({ ...coreA.userLoad(), items: [pinnedNote, lazyNote] })

    const cfgA: SyncConfig = {
      provider: 'folder',
      autoSync: false,
      paused: false,
      downloadMode: 'full',
      pinnedOfflineIds: [],
      plaintextAcknowledged: true,
      folder: { path: syncFolder },
    }

    // 1. Inject failure on first asset upload -> MUST NOT show idle/synced!
    let failOnce = true
    coreA.syncEngine.providerFactory = (cfg) => {
      const real = createSyncProvider(cfg)
      if (!real) return null
      return new Proxy(real, {
        get(target, prop, receiver) {
          if (prop === 'writeAsset') {
            return async (hash: string, data: Buffer, meta: any) => {
              if (failOnce) {
                failOnce = false
                throw new SyncProviderError('NETWORK_INTERRUPTED', '模擬附件傳輸中斷', true)
              }
              return target.writeAsset(hash, data, meta)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      }) as SyncProvider
    }

    await coreA.userSyncConnect(cfgA, 'merge')
    const failedStatus = coreA.userSyncStatus()
    assert.equal(failedStatus.state, 'error', '附件中斷失敗時不可顯示已同步')
    assert.ok(failedStatus.failedItems.length > 0, '應列出失敗附件項目')

    // Retry -> succeeds, checksum verified, no duplicate notes!
    await coreA.userSyncRun()
    const okStatus = coreA.userSyncStatus()
    assert.equal(okStatus.state, 'idle', '重試後應成功並轉為已同步')
    assert.equal(okStatus.failedItems.length, 0)
    assert.equal(coreA.userLoad().items.length, 2, '重試不應造成重複新增筆記')

    // 2. Device B connects in on_demand mode with ONLY pinnedNote marked offline-pinned
    const cfgB: SyncConfig = {
      provider: 'folder',
      autoSync: false,
      paused: false,
      downloadMode: 'on_demand',
      pinnedOfflineIds: [pinnedNote.id],
      plaintextAcknowledged: true,
      folder: { path: syncFolder },
    }
    await coreB.userSyncConnect(cfgB, 'merge')
    const statusB = coreB.userSyncStatus()
    assert.equal(coreB.store.hasAssetFile(pinnedAsset.hash), true, '常駐筆記附件應已下載於本機')
    assert.equal(coreB.store.hasAssetFile(onDemandAsset.hash), false, '未常駐附件在按需模式不應預先下載')
    assert.equal(statusB.missingAssets.includes(onDemandAsset.hash), true, '缺檔清單應標示待下載附件')

    // Simulate offline on Device B -> pinned asset STILL readable, on-demand asset prompts missing/offline error
    coreB.syncEngine.providerFactory = () =>
      ({
        kind: 'folder',
        label: '離線',
        maxAssetBytes: 1024,
        async checkConnection() {
          throw new SyncProviderError('OFFLINE', '目前離線，缺少原檔', true)
        },
        async readManifest() {
          throw new SyncProviderError('OFFLINE', '目前離線', true)
        },
        async writeManifest() {
          throw new SyncProviderError('OFFLINE', '目前離線', true)
        },
        async readNote() {
          throw new SyncProviderError('OFFLINE', '目前離線', true)
        },
        async writeNote() {
          throw new SyncProviderError('OFFLINE', '目前離線', true)
        },
        async deleteNote() {
          throw new SyncProviderError('OFFLINE', '目前離線', true)
        },
        async readHistory() {
          return []
        },
        async writeHistory() {},
        async hasAsset() {
          return false
        },
        async readAsset() {
          throw new SyncProviderError('OFFLINE', '目前離線，無法下載待下載原檔', true)
        },
        async writeAsset() {},
      }) as SyncProvider

    const pinnedBytes = coreB.store.readAssetBytes(pinnedAsset.hash)
    assert.deepEqual(pinnedBytes, PNG_PUBLIC, '離線時常駐附件原檔仍可完整開啟')
    await assert.rejects(
      () => coreB.userSyncDownloadAsset(onDemandAsset.hash),
      /離線/,
      '按需模式離線存取缺檔應提示錯誤',
    )

    // Back online -> on-demand download succeeds & checksum matches!
    coreB.syncEngine.providerFactory = undefined
    await coreB.userSyncDownloadAsset(onDemandAsset.hash)
    assert.deepEqual(coreB.store.readAssetBytes(onDemandAsset.hash), SHARED_PDF)
    assert.equal(coreB.userSyncStatus().missingAssets.length, 0)
  } finally {
    coreA.close()
    coreB.close()
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
    rmSync(syncFolder, { recursive: true, force: true })
  }
})

// ============================================================================
// A15: Sync boundary — Device 2 sees private plaintext & markers, does NOT
//      receive Device 1 credentials, grants, recent, or layout; plaintext ack
// ============================================================================
test('A15 同步界線：第二台可見私密原文與標記，不含憑證/授權/最近開啟/外觀；明文風險確認與撤權隔離', async () => {
  const dirA = tempDir('ehome-p3-a15-a-')
  const dirB = tempDir('ehome-p3-a15-b-')
  const syncFolder = tempDir('ehome-p3-a15-folder-')
  const coreA = new CoreService(dirA, { watchExternal: false })
  const coreB = new CoreService(dirB, { watchExternal: false })

  try {
    // 1. Plaintext risk acknowledgement required before enabling sync
    await assert.rejects(
      () =>
        coreA.userSyncConnect(
          {
            provider: 'folder',
            autoSync: false,
            paused: false,
            downloadMode: 'full',
            pinnedOfflineIds: [],
            plaintextAcknowledged: false,
            folder: { path: syncFolder },
          },
          'merge',
        ),
      (err: any) => err.code === 'PLAINTEXT_ACK_REQUIRED',
      '未確認明文風險提示前不可啟用同步',
    )

    // 2. Configure Device A with custom theme, width, privacyMode, recent, Agent credential, and inline private note
    const runs = [
      { text: '訂房代碼 ' },
      { text: 'SEA-2048', privateId: 'priv_sea' },
      { text: ' 不可遺失' },
    ]
    const privBlk = {
      ...block('p', '訂房代碼 SEA-2048 不可遺失'),
      runs,
      html: runsToHtml(runs),
    }
    const travelNote = makeNote('東北角散步', [privBlk])
    const libA: Library = {
      items: [travelNote],
      prefs: {
        ...coreA.userLoad().prefs,
        accent: '#5355b2',
        mode: 'dark',
        width: 312,
        privacyMode: true,
        recent: [travelNote.id],
        current: travelNote.id,
      },
    }
    coreA.userSave(libA)
    const { agent: agentA, token: tokenA } = coreA.userCreateAgent({
      name: 'DeviceA-Bot',
      role: 'editor',
    })

    // Configure Device B with its OWN theme, width, and Agent credential
    coreB.userSave({
      ...coreB.userLoad(),
      prefs: {
        ...coreB.userLoad().prefs,
        accent: '#347663',
        mode: 'light',
        width: 244,
        privacyMode: false,
        recent: [],
      },
    })
    const { token: tokenB } = coreB.userCreateAgent({
      name: 'DeviceB-Bot',
      role: 'reader',
    })

    const cfg: SyncConfig = {
      provider: 'folder',
      autoSync: false,
      paused: false,
      downloadMode: 'full',
      pinnedOfflineIds: [],
      plaintextAcknowledged: true,
      folder: { path: syncFolder },
    }
    await coreA.userSyncConnect(cfg, 'push_overwrite')
    await coreB.userSyncConnect(cfg, 'merge')

    // Device B sees private plaintext AND privateId markers
    const syncedNoteB = coreB.userLoad().items.find((x) => x.id === travelNote.id)!
    assert.ok(syncedNoteB, '第二台應同步到私密筆記')
    assert.equal(syncedNoteB.blocks[0].text, '訂房代碼 SEA-2048 不可遺失')
    assert.equal(syncedNoteB.blocks[0].runs?.[1].privateId, 'priv_sea', '私密標記應隨原文同步')

    // Device B keeps its OWN layout, theme, recent, and does NOT inherit Device A's prefs
    const prefsB = coreB.userLoad().prefs
    assert.equal(prefsB.accent, '#347663', '第二台主色不應被第一台覆寫')
    assert.equal(prefsB.mode, 'light', '第二台明暗模式不應被第一台覆寫')
    assert.equal(prefsB.width, 244, '第二台側欄寬度不應被第一台覆寫')
    assert.equal(prefsB.privacyMode, false, '第二台隱私模式狀態不應被第一台覆寫')
    assert.deepEqual(prefsB.recent, [], '第二台最近開啟不應包含第一台紀錄')

    // Device A's credentials NEVER leak to Device B
    assert.throws(() => coreB.authenticate(tokenA), /無效/, '第一台憑證不得出現在第二台')
    assert.equal(coreB.userListAgents().some((a) => a.name === 'DeviceA-Bot'), false)

    // Revoking Device A's Agent does NOT affect Device B's local Agent or settings
    coreA.userRevokeAgent(agentA.id)
    await coreA.userSyncRun()
    await coreB.userSyncRun()
    assert.doesNotThrow(() => coreB.authenticate(tokenB), '撤銷第一台授權不得影響第二台本機授權')
    assert.equal(coreB.userLoad().prefs.accent, '#347663')
  } finally {
    coreA.close()
    coreB.close()
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
    rmSync(syncFolder, { recursive: true, force: true })
  }
})

// ============================================================================
// A16: External valid JSON auto-updates, corrupt JSON retains last valid version,
//      rebuilding SQLite preserves content, relations, and Agent permissions
// ============================================================================
test('A16 外部合法 JSON 自動更新、損壞 JSON 保留上一有效版、重建 SQLite 內容關聯與權限不變', async () => {
  const dir = tempDir('ehome-p3-a16-')
  const core = new CoreService(dir, { watchExternal: false })

  try {
    const folder = entry('', true, '旅行')
    const note = makeNote('東北角散步', [block('p', '原本正文')], {
      parent: folder.id,
      tags: ['coast'],
      locked: true,
    })
    core.userSave({ ...core.userLoad(), items: [folder, note] })
    const { token } = core.userCreateAgent({
      name: 'IndexCheckBot',
      role: 'reader',
      allowedFolders: [folder.id],
    })

    // 1. Valid external JSON edit -> auto-updates memory, index, and revision history!
    const notePath = join(dir, 'notes', `${note.id}.json`)
    const editedOnDisk = JSON.parse(readFileSync(notePath, 'utf8')) as Entry
    editedOnDisk.blocks[0].text = '外部編輯器寫入的合法更新內容'
    writeFileSync(notePath, JSON.stringify(editedOnDisk), 'utf8')

    const scan1 = core.userCheckExternalChanges()
    assert.equal(scan1.updatedCount, 1, '合法外部 JSON 應自動更新')
    assert.equal(
      core.userLoad().items.find((x) => x.id === note.id)?.blocks[0].text,
      '外部編輯器寫入的合法更新內容',
    )
    assert.ok(core.userSearch('合法更新').some((h) => h.id === note.id), '索引應同步更新')
    assert.equal(core.userRevisions(note.id)[0].actor.name, '外部檔案修改')

    // 2. Corrupt external JSON -> keeps last valid version & records issue without deleting file!
    writeFileSync(notePath, '{ "id": "corrupt", broken json !!!', 'utf8')
    const scan2 = core.userCheckExternalChanges()
    assert.equal(scan2.updatedCount, 0)
    assert.equal(scan2.newIssues.length, 1, '損壞 JSON 應記錄異常提示')
    assert.equal(existsSync(notePath), true, '有疑義原檔應保留')
    assert.equal(
      core.userLoad().items.find((x) => x.id === note.id)?.blocks[0].text,
      '外部編輯器寫入的合法更新內容',
      '損壞 JSON 時應保留上一有效版',
    )

    // Restore valid JSON on disk before rebuilding SQLite
    writeFileSync(notePath, JSON.stringify(core.userLoad().items.find((x) => x.id === note.id)), 'utf8')

    // 3. Delete SQLite index file and rebuild -> content, relations, and Agent permissions intact!
    core.store.db.close()
    const dbPath = join(dir, '.local', 'index.sqlite')
    if (existsSync(dbPath)) unlinkSync(dbPath)
    const rebuilt = core.userRebuildIndex()
    assert.equal(rebuilt.indexedNotes, 1)
    assert.ok(core.userSearch('合法更新').some((h) => h.id === note.id), '重建 SQLite 後搜尋應恢復')

    const reloadedNote = core.userLoad().items.find((x) => x.id === note.id)!
    assert.equal(reloadedNote.parent, folder.id, '重建後歸屬關聯不變')
    assert.equal(reloadedNote.locked, true, '重建後鎖定狀態不變')
    assert.deepEqual(reloadedNote.tags, ['coast'], '重建後標籤不變')

    const authed = core.authenticate(token)
    assert.equal(authed.name, 'IndexCheckBot', '重建 SQLite 不得清除或改變 Agent 權限')
    assert.deepEqual(authed.allowedFolders, [folder.id])
  } finally {
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ============================================================================
// A17: Markdown / JSON / ZIP export & import roundtrip, import preview warnings,
//      and Agent exchange MUST NOT leak unauthorized private text or assets!
// ============================================================================
test('A17 Markdown、JSON、ZIP 匯出匯入與預覽；Agent 經 REST/MCP/CLI 匯出嚴格不含未授權私密內容', async () => {
  const srcDir = tempDir('ehome-p3-a17-src-')
  const dstMdDir = tempDir('ehome-p3-a17-md-')
  const dstJsonDir = tempDir('ehome-p3-a17-json-')
  const dstZipDir = tempDir('ehome-p3-a17-zip-')

  const srcCore = new CoreService(srcDir, { watchExternal: false })
  const dstMdCore = new CoreService(dstMdDir, { watchExternal: false })
  const dstJsonCore = new CoreService(dstJsonDir, { watchExternal: false })
  const dstZipCore = new CoreService(dstZipDir, { watchExternal: false })

  const httpServer = await startCoreHttpServer(srcCore, { host: '127.0.0.1', port: 0 })

  try {
    const publicImg = srcCore.userAddAsset('public-coast.png', PNG_PUBLIC)
    const privateImg = srcCore.userAddAsset('secret-passport.png', PNG_PRIVATE)
    const sharedFile = srcCore.userAddAsset('itinerary.pdf', SHARED_PDF)

    const folder = entry('', true, '旅行')
    const secretFolder = entry('', true, '私密櫃')
    secretFolder.private = true

    const runs = [
      { text: '東北角民宿代碼 ' },
      { text: 'SEA-2048', privateId: 'sec_1' },
      { text: '，中午入住。' },
    ]
    const pBlk = {
      ...block('p', '東北角民宿代碼 SEA-2048，中午入住。'),
      runs,
      html: runsToHtml(runs),
    }
    const chkBlk = { ...block('check', '帶相機'), checked: true }
    const pubImgBlk = { ...block('image', ''), asset: publicImg }
    const privImgBlk = { ...block('image', ''), asset: privateImg, private: true }
    const fileBlk = { ...block('file', ''), asset: sharedFile }
    const note = makeNote('東北角散步', [pBlk, chkBlk, pubImgBlk, privImgBlk, fileBlk], {
      parent: folder.id,
      tags: ['旅行', '海邊'],
    })
    const secretNote = makeNote('最高機密', [block('p', 'ULTRA_SECRET_9999')], {
      parent: secretFolder.id,
      private: true,
    })

    srcCore.userSave({ ...srcCore.userLoad(), items: [folder, secretFolder, note, secretNote] })

    // 1. User Markdown export -> readable -> import
    const mdExp = srcCore.userExport('markdown')
    const mdText = mdExp.data.toString('utf8')
    assert.ok(mdText.includes('# 東北角散步'))
    assert.ok(mdText.includes('- [x] 帶相機'))
    const mdImp = dstMdCore.userApplyImport('markdown', mdExp.data, 'keep_both')
    assert.ok(mdImp.result.importedNotes >= 1)
    assert.ok(dstMdCore.userLoad().items.some((x) => x.title === '東北角散步'))

    // 2. User JSON export -> preview missing refs & conflicts -> import retains structure
    const jsonExp = srcCore.userExport('json')
    const jsonPreview = dstJsonCore.userPreviewImport('json', jsonExp.data)
    assert.equal(jsonPreview.newNotes, 2)
    assert.equal(jsonPreview.newFolders, 2)
    // JSON doesn't bundle binary assets, so preview warns about missing asset refs in fresh DB!
    assert.ok(jsonPreview.missingRefs.length > 0, 'JSON 匯入空白庫時預覽應提示遺失附件引用')

    const jsonImp = dstJsonCore.userApplyImport('json', jsonExp.data, 'keep_both')
    assert.equal(jsonImp.result.importedNotes, 2)
    const importedJsonNote = dstJsonCore.userLoad().items.find((x) => x.id === note.id)!
    assert.equal(importedJsonNote.parent, folder.id, 'JSON 匯入應保留資料夾歸屬')
    assert.deepEqual(importedJsonNote.tags, ['旅行', '海邊'], 'JSON 匯入應保留標籤')
    assert.equal(importedJsonNote.blocks[1].checked, true, 'JSON 匯入應保留勾選狀態')

    // Re-importing same JSON previews ID conflict & does NOT silently overwrite!
    const dupPreview = dstJsonCore.userPreviewImport('json', jsonExp.data)
    assert.ok(dupPreview.idConflicts.length >= 2, '重複匯入應於預覽顯示 ID 衝突')

    // 3. User ZIP export -> import preserves original binary assets byte-for-byte!
    const zipExp = srcCore.userExport('zip')
    const zipEntries = parseZip(zipExp.data)
    assert.ok(zipEntries.some((z) => z.name === 'library.json'))
    assert.ok(zipEntries.some((z) => z.name === `assets/${publicImg.hash}`))
    assert.ok(zipEntries.some((z) => z.name === `assets/${sharedFile.hash}`))

    const zipPreview = dstZipCore.userPreviewImport('zip', zipExp.data)
    assert.equal(zipPreview.missingRefs.length, 0, 'ZIP 含原始附件，預覽不應有遺失引用')
    const zipImp = dstZipCore.userApplyImport('zip', zipExp.data, 'keep_both')
    assert.ok(zipImp.result.importedAssets >= 2)
    assert.deepEqual(dstZipCore.store.readAssetBytes(publicImg.hash), PNG_PUBLIC, 'ZIP 匯入圖片位元組應一致')
    assert.deepEqual(dstZipCore.store.readAssetBytes(sharedFile.hash), SHARED_PDF, 'ZIP 匯入附件位元組應一致')

    // 4. Agent Exchange (REST + CLI + MCP): MUST NEVER leak unauthorized private text, notes, or assets!
    const { token: editorToken } = srcCore.userCreateAgent({
      name: 'GeneralEditor',
      role: 'editor',
    })

    for (const fmt of ['markdown', 'json', 'zip'] as const) {
      const res = await fetch(`${httpServer.baseUrl}/api/v1/exports`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${editorToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ format: fmt }),
      })
      assert.equal(res.status, 200)
      const body = (await res.json()) as { content?: string; dataBase64: string }
      const rawBuf = Buffer.from(body.dataBase64, 'base64')
      const inspectText = fmt === 'zip'
        ? parseZip(rawBuf)
            .map((z) => z.name + ':' + (z.name.startsWith('assets/') ? '' : z.data.toString('utf8')))
            .join('\n')
        : rawBuf.toString('utf8')

      assert.equal(inspectText.includes('SEA-2048'), false, `Agent ${fmt} 匯出絕不可含私密原文`)
      assert.equal(inspectText.includes('ULTRA_SECRET_9999'), false, `Agent ${fmt} 匯出絕不可含私密筆記`)
      assert.equal(inspectText.includes('secret-passport.png'), false, `Agent ${fmt} 匯出絕不可含私密檔名`)
      assert.equal(inspectText.includes('[PRIVATE:p'), true, `Agent ${fmt} 匯出應使用佔位符`)

      if (fmt === 'zip') {
        const zList = parseZip(rawBuf)
        assert.equal(
          zList.some((z) => z.name === `assets/${privateImg.hash}`),
          false,
          'Agent ZIP 匯出絕不可打包私密附件原檔',
        )
        assert.equal(
          zList.some((z) => z.name === `assets/${publicImg.hash}`),
          true,
          'Agent ZIP 匯出應包含已授權公開圖片',
        )
      }
    }

    // Verify CLI `export` & `import --dry-run` (must be async so in-process httpServer handles the request!)
    const cliOutPath = join(srcDir, 'cli-agent-export.zip')
    await execFileAsync(
      process.execPath,
      [
        '--experimental-strip-types',
        resolve('src/cli.ts'),
        'export',
        'zip',
        '--out',
        cliOutPath,
        '--url',
        httpServer.baseUrl,
        '--json',
      ],
      { env: { ...process.env, EHOME_TOKEN: editorToken }, encoding: 'utf8' },
    )
    const cliZip = parseZip(readFileSync(cliOutPath))
    assert.equal(cliZip.some((z) => z.name === `assets/${privateImg.hash}`), false)

    // Verify MCP `export_notes` tool obeys privacy projection
    const mcpProc = spawn(
      process.execPath,
      ['--experimental-strip-types', resolve('src/mcp.ts'), '--url', httpServer.baseUrl],
      { env: { ...process.env, EHOME_TOKEN: editorToken }, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    const mcpReply = await new Promise<string>((resolvePromise, reject) => {
      let buf = ''
      mcpProc.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        const lines = buf.split('\n').filter(Boolean)
        if (lines.length >= 1) {
          mcpProc.kill()
          resolvePromise(lines[0])
        }
      })
      mcpProc.once('error', reject)
      mcpProc.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'export_notes', arguments: { format: 'markdown' } },
        }) + '\n',
      )
    })
    assert.equal(mcpReply.includes('SEA-2048'), false, 'MCP export_notes 絕不可洩露私密原文')
    assert.equal(mcpReply.includes('[PRIVATE:p'), true)
  } finally {
    await httpServer.close()
    srcCore.close()
    dstMdCore.close()
    dstJsonCore.close()
    dstZipCore.close()
    rmSync(srcDir, { recursive: true, force: true })
    rmSync(dstMdDir, { recursive: true, force: true })
    rmSync(dstJsonDir, { recursive: true, force: true })
    rmSync(dstZipDir, { recursive: true, force: true })
  }
})
