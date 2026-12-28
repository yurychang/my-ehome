import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { CoreService } from '../src/core.ts'
import { assetResponse, parseRange } from '../src/asset-response.ts'
import { startCoreHttpServer } from '../src/http.ts'
import {
  addFiles,
  block,
  canMove,
  canOpenExternally,
  change,
  entry,
  fileName,
  replacedFile,
  type Asset,
  type Entry,
} from '../src/model.ts'

const tempDir = () => mkdtempSync(join(tmpdir(), 'ehome-files-'))
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
const add = (core: CoreService, name: string, text: string) => core.userAddAsset(name, Buffer.from(text))

function put(core: CoreService, parent: string, asset: Asset, patch: Partial<Entry> = {}): Entry {
  const lib = core.userLoad()
  const { items, added } = addFiles(lib.items, parent, [asset])
  Object.assign(added[0], patch)
  core.userSave({ ...lib, items })
  return added[0]
}

function patchEntry(core: CoreService, id: string, patch: Partial<Entry>) {
  const lib = core.userLoad()
  core.userSave({ ...lib, items: change(lib.items, id, patch) })
}

function purge(core: CoreService, id: string) {
  patchEntry(core, id, { deletedAt: Date.now() })
  const lib = core.userLoad()
  core.userSave({ ...lib, items: lib.items.filter((n) => n.id !== id) })
}

const get = (core: CoreService, id: string) => core.userLoad().items.find((n) => n.id === id)!

test('原檔串流: 記憶體不隨大小增加、雜湊一致，中斷與重啟後不留暫存檔', async () => {
  const dir = tempDir()
  let core = new CoreService(dir)
  const chunk = Buffer.alloc(1024 * 1024, 7)
  const chunks = 300
  const expected = createHash('sha256')
  for (let i = 0; i < chunks; i++) expected.update(chunk)
  const before = process.memoryUsage().rss
  let peak = before
  const asset = await core.userAddAssetStream(
    '影片.bin',
    Readable.from(
      (function* () {
        for (let i = 0; i < chunks; i++) {
          peak = Math.max(peak, process.memoryUsage().rss)
          yield chunk
        }
      })(),
    ),
  )
  assert.equal(asset.hash, expected.digest('hex'))
  assert.equal(asset.size, chunks * chunk.length)
  assert.ok(peak - before < 150 * 1024 * 1024, `記憶體增加 ${Math.round((peak - before) / 1048576)} MB`)

  const incoming = join(dir, '.local', 'incoming')
  await assert.rejects(
    core.userAddAssetStream(
      'x',
      Readable.from(
        (async function* () {
          yield Buffer.from('半份')
          throw Error('連線中斷')
        })(),
      ),
    ),
  )
  assert.deepEqual(readdirSync(incoming), [])
  assert.deepEqual(readdirSync(join(dir, 'assets')), [asset.hash])
  await assert.rejects(core.userAddAssetPath(dir, '資料夾'), /資料夾/)

  core.close()
  writeFileSync(join(incoming, 'leftover'), '半份')
  core = new CoreService(dir)
  assert.deepEqual(readdirSync(incoming), [])
  core.close()
})

test('原檔預覽支援範圍讀取，並以內容判斷類型', async () => {
  assert.deepEqual(parseRange('bytes=2-', 10), [2, 9])
  assert.deepEqual(parseRange('bytes=-3', 10), [7, 9])
  assert.deepEqual(parseRange('bytes=2-99', 10), [2, 9])
  assert.equal(parseRange('bytes=10-', 10), null)
  assert.equal(parseRange(null, 10), undefined)
  const file = join(tempDir(), 'a')
  writeFileSync(file, '%PDF-1.4 0123456789')
  const whole = await assetResponse(file)
  assert.equal(whole.status, 200)
  assert.equal(whole.headers.get('content-type'), 'application/pdf')
  assert.equal(await whole.text(), '%PDF-1.4 0123456789')
  const part = await assetResponse(file, 'bytes=9-12')
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('content-range'), 'bytes 9-12/19')
  assert.equal(await part.text(), '0123')
  assert.equal((await assetResponse(file, 'bytes=50-')).status, 416)
  assert.equal((await assetResponse(file + 'x')).status, 404)
  writeFileSync(file, '<html><script>1</script>')
  assert.equal((await assetResponse(file)).headers.get('content-type'), 'application/octet-stream')
})

test('檔案歸屬: 只能放在資料夾或根目錄，同位置重複內容會略過', () => {
  const folder = entry('', true, '旅行')
  const note = entry(folder.id, false, '散步')
  const child = entry(note.id, false, '子頁面')
  const loose = entry('', false, '根目錄筆記')
  const a: Asset = { hash: 'a'.repeat(64), name: '機票.pdf', mime: 'application/pdf', size: 3 }
  const items = [folder, note, child, loose]
  assert.equal(addFiles(items, child.id, [a]).parent, folder.id)
  assert.equal(addFiles(items, loose.id, [a]).parent, '')
  const once = addFiles(items, folder.id, [a, a])
  assert.equal(once.added.length, 1)
  assert.equal(once.skipped.length, 1)
  const file = once.added[0]
  assert.equal(addFiles(once.items, '', [a]).added.length, 1)
  assert.equal(canMove(once.items, file, ''), true)
  assert.equal(canMove(once.items, file, note.id), false)
  assert.equal(canMove(once.items, loose, file.id), false)
  assert.equal(fileName({ ...file, title: '新機票' }), '新機票.pdf')
  assert.equal(canOpenExternally('a.pdf'), true)
  for (const bad of ['a.exe', 'a.EXE.', 'a.ps1 ', 'a.lnk', '無副檔名']) assert.equal(canOpenExternally(bad), false, bad)
})

test('原檔清理: 垃圾桶與歷史仍使用時保留，最後一個使用處消失才釋放', () => {
  const dir = tempDir()
  const core = new CoreService(dir)
  const has = (a: Asset) => existsSync(join(dir, 'assets', a.hash))
  const lib = core.userLoad()
  const f1 = entry('', true, '一')
  const f2 = entry('', true, '二')
  core.userSave({ ...lib, items: [...lib.items, f1, f2] })
  const v1 = add(core, '機票.txt', '第一版')
  const x = put(core, f1.id, v1)
  const y = put(core, f2.id, v1)
  assert.equal(readdirSync(join(dir, 'assets')).length, 1)
  purge(core, x.id)
  assert.equal(has(v1), true, '另一個檔案仍在使用')
  assert.equal(existsSync(join(dir, 'history', x.id + '.jsonl')), false)

  const v2 = add(core, '機票新.txt', '第二版')
  patchEntry(core, y.id, replacedFile(get(core, y.id), v2))
  assert.equal(get(core, y.id).title, '機票.txt', '取代後名稱不變')
  assert.equal(has(v1), true, '歷史仍使用舊版')

  // 手動刪除舊版原檔
  patchEntry(core, y.id, { purgedContent: [v1.hash] })
  assert.equal(has(v1), false)
  const old = core.userRevisions(y.id).find((r) => r.snapshot.file?.hash === v1.hash)!
  assert.throws(() => core.userRestoreRevision(y.id, old.revision), /原檔已刪除/)

  patchEntry(core, y.id, { deletedAt: Date.now() })
  assert.equal(has(v2), true, '垃圾桶仍保留原檔')
  const stale = core.userLoad()
  purge(core, y.id)
  assert.equal(has(v2), false)
  // 其他視窗仍持有舊內容時，不得讓已永久刪除的檔案復活
  core.userSave(stale)
  assert.equal(get(core, y.id), undefined)
  core.close()
})

test('檔案取代後可由歷史還原，鎖定時不可還原', () => {
  const core = new CoreService(tempDir())
  const v1 = add(core, 'a.txt', '一')
  const f = put(core, '', v1, { description: '說明', tags: ['旅行'] })
  patchEntry(core, f.id, replacedFile(get(core, f.id), add(core, 'b.txt', '二')))
  const first = core.userRevisions(f.id).find((r) => r.snapshot.file?.hash === v1.hash)!
  patchEntry(core, f.id, { locked: true })
  assert.throws(() => core.userRestoreRevision(f.id, first.revision), /鎖定/)
  patchEntry(core, f.id, { locked: false })
  core.userRestoreRevision(f.id, first.revision)
  const now = get(core, f.id)
  assert.equal(now.file?.hash, v1.hash)
  assert.deepEqual(now.blocks, [])
  assert.equal(now.description, '說明')
  core.close()
})

test('舊版資料可升級，內容不變', () => {
  const dir = tempDir()
  let core = new CoreService(dir)
  const lib = core.userLoad()
  const note = entry('', false, '舊筆記')
  note.blocks = [{ ...block('file'), asset: add(core, '附件.txt', '附件') }]
  core.userSave({ ...lib, items: [note] })
  core.close()
  const root = JSON.parse(readFileSync(join(dir, 'root.json'), 'utf8'))
  assert.equal(root.schemaVersion, 2, '舊版程式只接受 1，會拒絕開啟')
  writeFileSync(join(dir, 'root.json'), JSON.stringify({ ...root, schemaVersion: 1 }))
  core = new CoreService(dir)
  assert.deepEqual(get(core, note.id), note)
  assert.equal(core.userRevisions(note.id).length, 1)
  core.close()
})

test('Agent: 檔案遵守資料夾授權與私密權限，雜湊不能繞過', async () => {
  const core = new CoreService(tempDir())
  const allowed = entry('', true, '授權')
  const other = entry('', true, '未授權')
  const lib = core.userLoad()
  core.userSave({ ...lib, items: [allowed, other] })
  const pub = put(core, allowed.id, add(core, '公開.txt', '公開內容'), { description: '公開說明', tags: ['旅行'] })
  const secret = put(core, allowed.id, add(core, '機密合約.txt', '機密內容'), {
    private: true,
    description: '機密說明',
  })
  const outside = put(core, other.id, add(core, '外部.txt', '外部內容'))
  const note = entry(allowed.id, false, '筆記')
  note.blocks = [pub, secret, outside].map((f) => ({ ...block('embed'), target: f.id, targetFile: true }))
  const cur = core.userLoad()
  core.userSave({ ...cur, items: [...cur.items, note] })

  const { token } = core.userCreateAgent({
    name: 'A',
    role: 'reader',
    permissions: { read: true, createNote: true, editAny: true, export: true },
    allowedFolders: [allowed.id],
  } as never)
  const http = await startCoreHttpServer(core, { internalSecret: 's' })
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${http.baseUrl}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body && typeof body === 'object' ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })
  const secrets = ['機密', secret.file!.hash, '外部.txt', outside.file!.hash]
  const clean = async (res: Response) => {
    const text = await res.text()
    for (const s of secrets) assert.equal(text.includes(s), false, `洩漏 ${s}: ${text.slice(0, 300)}`)
    return text
  }
  try {
    const read = await call('GET', `/notes/${pub.id}`)
    const data = JSON.parse(await clean(read))
    assert.equal(data.content.kind, 'file')
    assert.equal(await (await call('GET', `/assets/${pub.file!.hash}/content`)).text(), '公開內容')
    for (const f of [secret, outside]) {
      assert.equal((await call('GET', `/assets/${f.file!.hash}`)).status, 404)
      assert.equal((await call('GET', `/assets/${f.file!.hash}/content`)).status, 404)
      assert.ok((await call('POST', '/files', { assetId: f.file!.hash, parent: allowed.id })).status >= 400)
    }
    for (const fmt of ['json', 'markdown', 'text', 'outline']) {
      const text = await clean(await call('GET', `/notes/${note.id}?format=${fmt}`))
      if (fmt === 'markdown') assert.match(text, /PRIVATE_FILE:/)
    }
    await clean(await call('POST', '/search', { query: '機密' }))
    assert.match(await clean(await call('POST', '/search', { query: '公開說明' })), new RegExp(pub.id))
    await clean(await call('GET', '/notes?limit=50'))
    for (const format of ['json', 'markdown', 'zip']) await clean(await call('POST', '/exports', { format, raw: true }))

    // 上傳、放入與取代
    const up = await (await call('POST', '/assets', '新內容', { 'x-filename': encodeURIComponent('新.txt') })).json()
    assert.equal(up.id, sha('新內容'))
    const made = await call('POST', '/files', { assetId: up.id, parent: allowed.id, title: '新檔案' })
    assert.equal(made.status, 201)
    const file = (await made.json()).file
    assert.equal((await call('POST', '/files', { assetId: up.id, parent: other.id })).status >= 400, true)
    assert.equal((await call('POST', '/files', { assetId: up.id, parent: note.id })).status, 422)
    assert.equal((await call('POST', '/notes', { title: 'x', parent: file.id })).status, 422)
    const up2 = await (await call('POST', '/assets', '第二版', { 'x-filename': 'v2.txt' })).json()
    const stale = await call('PUT', `/files/${file.id}/content`, { assetId: up2.id }, { 'if-match': '"old"' })
    assert.equal(stale.status, 412)
    const ok = await call('PUT', `/files/${file.id}/content`, { assetId: up2.id }, { 'if-match': file.revision })
    assert.equal(ok.status, 200)
    assert.equal(get(core, file.id).title, '新檔案')
    assert.equal(get(core, file.id).file?.hash, up2.id)
    patchEntry(core, file.id, { locked: true })
    assert.equal((await call('PUT', `/files/${file.id}/content`, { assetId: up.id })).status >= 400, true)
  } finally {
    await http.close()
    core.close()
  }
})
