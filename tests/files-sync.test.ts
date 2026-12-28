import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoreService } from '../src/core.ts'
import { retryPolicy } from '../src/sync-provider.ts'
import { startMockGDriveServer, startMockGitHubServer } from './mock-servers.ts'
import {
  addFiles,
  block,
  change,
  entry,
  replacedFile,
  type Asset,
  type Entry,
  type SyncConfig,
} from '../src/model.ts'

const MB = 1024 * 1024
const base = {
  autoSync: false,
  paused: false,
  downloadMode: 'full' as const,
  pinnedOfflineIds: [],
  plaintextAcknowledged: true,
}

async function pair(
  cfg: (dir: string) => SyncConfig,
  run: (a: CoreService, b: CoreService, dir: string) => Promise<void>,
  setup: (a: CoreService, b: CoreService) => void = () => {},
) {
  const dirs = ['a', 'b', 'r'].map((n) => mkdtempSync(join(tmpdir(), `ehome-fsync-${n}-`)))
  const a = new CoreService(dirs[0], { watchExternal: false })
  const b = new CoreService(dirs[1], { watchExternal: false })
  try {
    setup(a, b)
    await a.userSyncConnect(cfg(dirs[2]), 'merge')
    await b.userSyncConnect(cfg(dirs[2]), 'merge')
    await run(a, b, dirs[2])
  } finally {
    a.close()
    b.close()
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  }
}
const folder = (path: string): SyncConfig => ({ ...base, provider: 'folder', folder: { path } })

const put = (c: CoreService, asset: Asset, patch: Partial<Entry> = {}) => {
  const lib = c.userLoad()
  const { items, added } = addFiles(lib.items, '', [asset])
  Object.assign(added[0], patch)
  c.userSave({ ...lib, items })
  return added[0]
}
const patchEntry = (c: CoreService, id: string, patch: Partial<Entry>) => {
  const lib = c.userLoad()
  c.userSave({ ...lib, items: change(lib.items, id, patch) })
}
const purge = (c: CoreService, id: string) => {
  patchEntry(c, id, { deletedAt: Date.now() })
  const lib = c.userLoad()
  c.userSave({ ...lib, items: lib.items.filter((n) => n.id !== id) })
}
const get = (c: CoreService, id: string) => c.userLoad().items.find((n) => n.id === id)
const state = (c: CoreService, a: Asset) => c.userSyncStatus().assetStates[a.hash]
const add = (c: CoreService, name: string, data: string | Buffer) => c.userAddAsset(name, Buffer.from(data))
const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw Error('等待逾時: ' + what)
}
const ok = (c: CoreService) => {
  const s = c.userSyncStatus()
  assert.deepEqual(s.failedItems, [])
  assert.equal(s.lastError, null)
}

test('檔案同步: 內容、說明與歷史一致，最後一個使用處消失後清理兩端原檔', async () => {
  await pair(folder, async (a, b, remote) => {
    const v1 = add(a, '機票.txt', '第一版')
    const f = put(a, v1, { description: '去程', tags: ['旅行'] })
    const v2 = add(a, '新版.txt', '第二版')
    // 同步前就已取代，舊版仍要能在另一台還原
    patchEntry(a, f.id, replacedFile(get(a, f.id)!, v2))
    await a.userSyncRun()
    await b.userSyncRun()
    const onB = get(b, f.id)!
    assert.equal(onB.file?.hash, v2.hash)
    assert.equal(onB.description, '去程')
    assert.deepEqual(onB.blocks, [])
    assert.equal(readFileSync(b.store.asset(v2.hash), 'utf8'), '第二版')
    const old = b.userRevisions(f.id).find((r) => r.snapshot.file?.hash === v1.hash)!
    b.userRestoreRevision(f.id, old.revision)
    await b.userSyncRun()
    assert.equal(readFileSync(b.store.asset(v1.hash), 'utf8'), '第一版')
    await a.userSyncRun()
    assert.equal(get(a, f.id)!.file?.hash, v1.hash)

    // 手動刪除另一版原檔
    patchEntry(a, f.id, { purgedContent: [v2.hash] })
    await a.userSyncRun()
    assert.deepEqual(readdirSync(join(remote, 'assets')), [v1.hash])
    await b.userSyncRun()
    assert.equal(b.store.hasAssetFile(v2.hash), false)
    ok(b)

    // 永久刪除
    purge(a, f.id)
    await a.userSyncRun()
    assert.deepEqual(readdirSync(join(remote, 'assets')), [])
    assert.equal(existsSync(join(remote, 'history', f.id + '.jsonl')), false)
    await b.userSyncRun()
    assert.equal(get(b, f.id), undefined)
    assert.deepEqual(readdirSync(join(b.store.dir, 'assets')), [])
    await b.userSyncRun()
    ok(a)
    ok(b)
  })
})

test('離線裝置的筆記引用已清理的原檔時顯示原檔已刪除，同步正常完成', async () => {
  await pair(folder, async (a, b) => {
    b.userSyncUpdateOptions({ downloadMode: 'on_demand' })
    const asset = add(a, '共用.pdf', '%PDF 共用')
    const f = put(a, asset)
    await a.userSyncRun()
    await b.userSyncRun()
    assert.equal(state(b, asset)?.state, 'pending')
    // b 離線時新增使用處，之後 a 永久刪除並清理
    const note = entry('', false, 'b 的筆記')
    note.blocks = [
      { ...block('pdf'), asset },
      { ...block('embed'), target: f.id, targetFile: true },
    ]
    const lib = b.userLoad()
    b.userSave({ ...lib, items: [...lib.items, note] })
    purge(a, f.id)
    await a.userSyncRun()
    await b.userSyncRun()
    ok(b)
    assert.equal(state(b, asset)?.state, 'deleted')
    await a.userSyncRun()
    ok(a)
    assert.equal(get(a, note.id)?.title, 'b 的筆記')
    assert.equal(state(a, asset)?.state, 'deleted')
  })
})

test('兩台裝置同時取代同一檔案時為同步衝突，保留兩版', async () => {
  await pair(folder, async (a, b) => {
    const f = put(a, add(a, '表.txt', '原版'))
    await a.userSyncRun()
    await b.userSyncRun()
    const va = add(a, 'a.txt', 'A 版')
    const vb = add(b, 'b.txt', 'B 版')
    patchEntry(a, f.id, replacedFile(get(a, f.id)!, va))
    patchEntry(b, f.id, { ...replacedFile(get(b, f.id)!, vb), description: 'b 的說明' })
    await a.userSyncRun()
    await b.userSyncRun()
    const [c] = b.userSyncConflicts()
    assert.match(c.blockDiffs.map((d) => d.localText + d.remoteText).join(), /b\.txt.*a\.txt/)
    assert.equal(get(b, f.id)?.file?.hash, vb.hash)
    b.userSyncResolveConflict(c.id, { action: 'keep_both' })
    await b.userSyncRun()
    await a.userSyncRun()
    for (const core of [a, b]) {
      assert.deepEqual(
        core.userLoad().items.filter((n) => n.file).map((n) => n.file!.hash).sort(),
        [va.hash, vb.hash].sort(),
      )
      assert.ok(core.store.hasAssetFile(va.hash) && core.store.hasAssetFile(vb.hash))
      ok(core)
    }
    // 只有一方取代、另一方改說明時自動合併
    const v3 = add(a, 'c.txt', '第三版')
    patchEntry(a, f.id, replacedFile(get(a, f.id)!, v3))
    patchEntry(b, f.id, { description: '只改說明' })
    await a.userSyncRun()
    await b.userSyncRun()
    assert.equal(b.userSyncConflicts().length, 0)
    assert.equal(get(b, f.id)?.file?.hash, v3.hash)
    assert.equal(get(b, f.id)?.description, '只改說明')
  })
})

test('GitHub: 60 MB 檔案保留本機且不阻擋其他項目，超過 1 MB 的附件可正確下載', async () => {
  const gh = await startMockGitHubServer()
  const cfg = (): SyncConfig => ({
    ...base,
    provider: 'github',
    github: { owner: 'me', repo: 'notes', token: 'gh_test_token', branch: 'main', private: true, apiBaseUrl: gh.url },
  })
  try {
    await pair(cfg, async (a, b) => {
      const big = add(a, '影片.mp4', Buffer.alloc(60 * MB, 1))
      const mid = add(a, '照片.bin', randomBytes(3 * MB))
      const f = put(a, big, { description: '家庭影片' })
      put(a, mid)
      const note = entry('', false, '附大檔的筆記')
      note.blocks = [{ ...block('video'), asset: big }]
      const lib = a.userLoad()
      a.userSave({ ...lib, items: [...lib.items, note] })
      const res = await a.userSyncRun()
      ok(a)
      assert.equal(res.status.state, 'idle')
      assert.equal(state(a, big)?.state, 'local_only')
      await b.userSyncRun()
      ok(b)
      assert.equal(get(b, f.id)?.description, '家庭影片')
      assert.ok(get(b, note.id))
      assert.equal(state(b, big)?.state, 'elsewhere')
      assert.equal(state(b, big)?.device, a.store.device.name)
      await assert.rejects(b.userSyncDownloadAsset(big.hash), /原檔僅在/)
      assert.deepEqual(readFileSync(b.store.asset(mid.hash)), readFileSync(a.store.asset(mid.hash)))
      // 沒有變更時不重複寫入清單
      const sha = gh.files.get('sync-manifest.json')!.sha
      await a.userSyncRun()
      await b.userSyncRun()
      assert.equal(gh.files.get('sync-manifest.json')!.sha, sha)
      const preview = await a.userSyncPreview(cfg())
      assert.deepEqual(preview.oversized, [{ name: '影片.mp4', size: 60 * MB }])
    })
  } finally {
    await gh.close()
  }
})

test('Google Drive: 上傳與下載中斷後可續傳，空間不足時保留本機並於之後補傳', async () => {
  retryPolicy.baseMs = 5
  const gd = await startMockGDriveServer()
  const cfg = (): SyncConfig => ({
    ...base,
    provider: 'gdrive',
    gdrive: { folderId: '', folderName: 'My EHome', accessToken: 'gd_test_token', apiBaseUrl: gd.url },
  })
  try {
    await pair(cfg, async (a, b) => {
      const data = randomBytes(20 * MB)
      const asset = add(a, '影片.bin', data)
      put(a, asset)
      gd.faults.upload = 2
      await a.userSyncRun()
      ok(a)
      assert.equal(gd.stats.sessions, 1, '中斷後應沿用同一次上傳')
      const remote = [...gd.files.values()].find((f) => f.name === 'asset_' + asset.hash)!
      assert.ok(remote.data.equals(data))
      gd.faults.download = 2
      await b.userSyncRun()
      ok(b)
      assert.ok(gd.stats.resumedDownloads >= 1, '下載應由中斷處接續')
      assert.ok(readFileSync(b.store.asset(asset.hash)).equals(data))
      assert.deepEqual(readdirSync(join(b.store.dir, '.local', 'incoming')), [])

      // 連續失敗後放棄，下次同步沿用先前進度
      const second = add(a, '第二支.bin', randomBytes(9 * MB))
      const f2 = put(a, second)
      gd.faults.offline = true
      a.syncEngine.largeAssetBytes = 1 * MB
      await a.userSyncRun()
      await until(() => state(a, second)?.state === 'local_only', '上傳放棄')
      const { sessions } = gd.stats
      gd.faults.offline = false
      await a.userSyncRun()
      assert.equal(state(a, second)?.state, 'uploading')
      await until(() => !state(a, second), '背景上傳完成後自動更新狀態')
      assert.equal(gd.stats.sessions, sessions)

      // 續傳網址過期時重新開始
      const third = add(a, '第三支.bin', randomBytes(2 * MB))
      put(a, third)
      gd.faults.expireSessions = true
      await a.userSyncRun()
      await until(() => !state(a, third), '重新開始上傳')

      gd.faults.quota = true
      const fourth = add(a, '第四支.bin', randomBytes(64))
      put(a, fourth)
      await a.userSyncRun()
      ok(a)
      assert.equal(state(a, fourth)?.state, 'local_only')
      gd.faults.quota = false
      await a.userSyncRun()
      assert.equal(state(a, fourth), undefined)

      purge(a, f2.id)
      await a.userSyncRun()
      assert.equal([...gd.files.values()].some((f) => f.name.includes(second.hash)), false)
    })
  } finally {
    await gd.close()
  }
})

test('大型原檔: 背景上傳，其他裝置只在開啟或常駐時下載', async () => {
  await pair(
    folder,
    async (a, b, remote) => {
      const asset = add(a, '大影片.bin', Buffer.alloc(3 * MB, 5))
      const f = put(a, asset)
      await a.userSyncRun()
      await until(() => existsSync(join(remote, 'assets', asset.hash)) && !state(a, asset), '背景上傳')
      await b.userSyncRun()
      ok(b)
      assert.equal(b.store.hasAssetFile(asset.hash), false, '完整下載模式不自動下載大型原檔')
      assert.equal(state(b, asset)?.state, 'pending')
      assert.equal((await b.userSyncDownloadAsset(asset.hash)).queued, true)
      await until(() => !state(b, asset), '開啟時下載')

      rmSync(b.store.asset(asset.hash))
      const note = entry('', false, '常駐筆記')
      note.blocks = [{ ...block('embed'), target: f.id, targetFile: true }]
      const lib = b.userLoad()
      b.userSave({ ...lib, items: [...lib.items, note] })
      b.userSyncUpdateOptions({ pinnedOfflineIds: [note.id] })
      await b.userSyncRun()
      await until(() => b.store.hasAssetFile(asset.hash), '常駐筆記嵌入的檔案應下載')
    },
    (a, b) => {
      a.syncEngine.largeAssetBytes = b.syncEngine.largeAssetBytes = MB
    },
  )
})

test('較新的同步格式會被拒絕，不覆寫遠端', async () => {
  await pair(folder, async (a, _b, remote) => {
    const file = join(remote, 'sync-manifest.json')
    const newer = JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), schemaVersion: 3 })
    writeFileSync(file, newer)
    await assert.rejects(a.userSyncRun(), /請先更新/)
    assert.equal(readFileSync(file, 'utf8'), newer)
  })
})
