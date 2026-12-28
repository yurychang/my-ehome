import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, ftruncateSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { CoreService } from '../src/core.ts'
import { startCoreHttpServer } from '../src/http.ts'
import { addFiles, block, change, entry, type Asset, type Entry } from '../src/model.ts'
import { ZipReader, createZip, parseZip, writeZip } from '../src/zip.ts'

const run = promisify(execFile)
const MB = 1024 * 1024
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
const add = (core: CoreService, name: string, data: string | Uint8Array) =>
  core.userAddAsset(name, typeof data === 'string' ? Buffer.from(data) : data)

function save(core: CoreService, ...items: Entry[]) {
  const lib = core.userLoad()
  core.userSave({ ...lib, items: [...lib.items, ...items] })
}

function fileOf(core: CoreService, parent: string, asset: Asset, patch: Partial<Entry> = {}): Entry {
  const { added } = addFiles(core.userLoad().items, parent, [asset])
  const f = Object.assign(added[0], patch)
  save(core, f)
  return f
}

const get = (core: CoreService, id: string) => core.userLoad().items.find((n) => n.id === id)!

async function withDirs(count: number, use: (cores: CoreService[], dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'ehome-exchange-'))
  const cores = Array.from({ length: count }, (_, i) => new CoreService(join(dir, `core${i}`)))
  // 移除預設的歡迎筆記
  for (const c of cores) c.userSave({ ...c.userLoad(), items: [] })
  try {
    await use(cores, dir)
  } finally {
    for (const c of cores) c.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('ZIP: 大型原檔以串流寫入與讀取，記憶體不隨大小增加，損壞時報錯', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ehome-zip-'))
  try {
    const src = join(dir, 'big.bin')
    const fd = openSync(src, 'w')
    ftruncateSync(fd, 300 * MB)
    closeSync(fd)
    const dest = join(dir, 'out.zip')
    let peak = 0
    const before = process.memoryUsage().rss
    const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 20)
    await writeZip(dest, [{ name: '說明.md', data: '內容'.repeat(50) }, { name: 'assets/big', path: src }])
    const zip = new ZipReader(dest)
    assert.deepEqual(zip.entries.map((e) => [e.name, e.size]), [['說明.md', 300], ['assets/big', 300 * MB]])
    let size = 0
    for await (const chunk of zip.stream(zip.entries[1])) size += chunk.length
    clearInterval(timer)
    assert.equal(size, 300 * MB)
    assert.equal(zip.read(zip.entries[0]).toString('utf8'), '內容'.repeat(50))
    zip.close()
    assert.ok(peak - before < 150 * MB, `記憶體增加 ${Math.round((peak - before) / MB)} MB`)
    assert.equal(existsSync(`${dest}.tmp`), false)

    const small = join(dir, 'small.zip')
    writeFileSync(join(dir, 's.bin'), randomBytes(5000))
    await writeZip(small, [{ name: 'a', path: join(dir, 's.bin') }])
    const bytes = readFileSync(small)
    assert.deepEqual(parseZip(bytes)[0].data, readFileSync(join(dir, 's.bin')))
    bytes[1000] ^= 1
    assert.throws(() => parseZip(bytes), /CRC32/)
    writeFileSync(small, bytes)
    const broken = new ZipReader(small)
    await assert.rejects(async () => {
      for await (const _ of broken.stream(broken.entries[0]));
    }, /CRC32/)
    broken.close()
    assert.throws(() => parseZip(bytes.subarray(0, 3000)), /ZIP/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ZIP64: 超過 65535 個項目可往返，並能讀取超過 4 GB 的位移', async () => {
  const many = createZip(Array.from({ length: 66000 }, (_, i) => ({ name: `n${i}`, data: '' })))
  const zip = new ZipReader(many)
  assert.equal(zip.entries.length, 66000)
  assert.equal(zip.entries[65999].name, 'n65999')

  if (process.platform !== 'win32') return
  // 稀疏檔案: 4.1 GB 的內容幾乎不占磁碟，也不必真的讀取
  const dir = mkdtempSync(join(tmpdir(), 'ehome-zip64-'))
  try {
    const base = 4_400_000_000
    const small = createZip([{ name: '尾端', data: '位於 4 GB 之後' }])
    const eocd = small.length - 22
    const cdStart = small.readUInt32LE(eocd + 16)
    const cd = small.subarray(cdStart, eocd)
    const extra = Buffer.alloc(12)
    extra.writeUInt16LE(1, 0)
    extra.writeUInt16LE(8, 2)
    extra.writeBigUInt64LE(BigInt(base), 4)
    const head = Buffer.from(cd)
    head.writeUInt16LE(12, 30)
    head.writeUInt32LE(0xffffffff, 42)
    const newCd = Buffer.concat([head, extra])
    const end = Buffer.alloc(56)
    end.writeUInt32LE(0x06064b50, 0)
    end.writeBigUInt64LE(44n, 4)
    end.writeBigUInt64LE(1n, 24)
    end.writeBigUInt64LE(1n, 32)
    end.writeBigUInt64LE(BigInt(newCd.length), 40)
    end.writeBigUInt64LE(BigInt(base + cdStart), 48)
    const locator = Buffer.alloc(20)
    locator.writeUInt32LE(0x07064b50, 0)
    locator.writeBigUInt64LE(BigInt(base + cdStart + newCd.length), 8)
    const tail = Buffer.from(small.subarray(eocd))
    tail.writeUInt32LE(0xffffffff, 16)
    const path = join(dir, 'huge.zip')
    writeFileSync(path, '')
    await run('fsutil', ['sparse', 'setflag', path])
    const fd = openSync(path, 'r+')
    const { writeSync } = await import('node:fs')
    writeSync(fd, Buffer.concat([small.subarray(0, cdStart), newCd, end, locator, tail]), 0, undefined, base)
    closeSync(fd)
    const huge = new ZipReader(path)
    assert.equal(huge.read(huge.entries[0]).toString('utf8'), '位於 4 GB 之後')
    huge.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ZIP 匯出再匯入: 位置、標籤、說明、嵌入與原檔一致，並列出缺漏', async () => {
  await withDirs(2, async ([a, b], dir) => {
    const folder = entry('', true, '旅行')
    const pdf = add(a, '行程.pdf', '%PDF-1.4 行程')
    const lost = add(a, '遺失.bin', randomBytes(100))
    save(a, folder)
    const f = fileOf(a, folder.id, pdf, { title: '行程表', tags: ['旅行/日本'], description: '五天四夜' })
    const g = fileOf(a, '', lost)
    const note = entry('', false, '筆記')
    const embed = { ...block('embed'), target: f.id }
    const columns = { ...block('columns'), columns: [[{ ...block('embed'), target: f.id }], [block('p', '右欄')]] }
    note.blocks = [embed, columns]
    save(a, note)
    rmSync(a.userAssetPath(lost.hash))

    const zip = join(dir, 'out.zip')
    const out = await a.userExportFile('zip', zip)
    assert.deepEqual([out.noteCount, out.fileCount, out.assetCount, out.missing], [1, 2, 1, ['遺失.bin']])
    const names = parseZip(readFileSync(zip))
    const manifest = JSON.parse(names.find((z) => z.name === 'manifest.json')!.data.toString('utf8'))
    assert.equal(manifest.missing[0].name, '遺失.bin')
    const md = names.find((z) => z.name.startsWith('notes/行程表'))!.data.toString('utf8')
    assert.ok(md.includes('五天四夜') && md.includes(`[行程.pdf](assets/${pdf.hash})`), md)

    const preview = await b.userPreviewImportFile('zip', zip)
    assert.deepEqual([preview.newNotes, preview.newFiles, preview.newFolders], [1, 2, 1])
    assert.deepEqual(preview.missingRefs, [{ noteTitle: g.title || '遺失', kind: 'asset', target: '遺失.bin' }])
    assert.equal(b.store.hasAssetFile(pdf.hash), false, '預覽不寫入原檔')

    const { result } = await b.userApplyImportFile('zip', zip)
    assert.deepEqual([result.importedNotes, result.importedFiles, result.importedAssets], [1, 2, 1])
    const got = get(b, f.id)
    assert.deepEqual(
      [got.parent, got.title, got.tags, got.description, got.file, got.blocks],
      [folder.id, '行程表', ['旅行/日本'], '五天四夜', get(a, f.id).file, []],
    )
    assert.deepEqual(b.store.readAssetBytes(pdf.hash), Buffer.from('%PDF-1.4 行程'))
    assert.ok(get(b, g.id).file, '缺少原檔的檔案仍保留資訊')
    assert.equal(get(b, note.id).blocks[0].target, f.id)

    // 再匯入一次並保留兩版: 新的嵌入要指向新的檔案，包含分欄內的嵌入
    const again = await b.userApplyImportFile('zip', zip, 'keep_both')
    const ids = again.result.renamedIds
    const copy = get(b, ids[note.id])
    assert.equal(copy.blocks[0].target, ids[f.id])
    assert.equal(copy.blocks[1].columns![0][0].target, ids[f.id])
    assert.equal(get(b, ids[f.id]).parent, ids[folder.id])

    // 覆蓋時不更動已鎖定的檔案
    const lib = b.userLoad()
    b.userSave({ ...lib, items: change(lib.items, f.id, { locked: true, title: '鎖定' }) })
    const over = await b.userApplyImportFile('zip', zip, 'overwrite')
    assert.equal(get(b, f.id).title, '鎖定')
    assert.ok(over.result.warnings.some((w) => w.includes('已鎖定')))
  })
})

test('匯入: 內容與雜湊不符、檔案資訊無效或歸屬為檔案時安全處理', async () => {
  await withDirs(1, async ([core], dir) => {
    const good = sha('正確')
    const item = { ...entry('', false, '檔案'), blocks: [], file: { hash: good, name: '../../a.txt', mime: 'text/plain' } }
    const child = { ...entry(item.id, false, '子筆記'), blocks: [block('p', 'x')] }
    const bad = { ...entry('', false, '壞檔案'), blocks: [], file: { hash: '../../secret', name: 'x', mime: '' } }
    const path = join(dir, 'bad.zip')
    writeFileSync(
      path,
      createZip([
        { name: 'library.json', data: JSON.stringify({ items: [item, child, bad] }) },
        { name: `assets/${good}`, data: '偽造' },
      ]),
    )
    const { result } = await core.userApplyImportFile('zip', path)
    assert.equal(core.store.hasAssetFile(good), false)
    assert.ok(result.warnings.some((w) => w.includes('校驗失敗')))
    assert.equal(get(core, item.id).file!.name.includes('/'), false)
    assert.equal(get(core, child.id).parent, '')
    assert.equal(get(core, bad.id), undefined)
    assert.deepEqual(readdirSync(join(dir, 'core0', '.local', 'incoming')), [])
  })
})

test('Agent: 匯出不含私密檔案，匯入不能只憑雜湊取得私密原檔', async () => {
  await withDirs(1, async ([core], dir) => {
    const secret = add(core, '私密合約.pdf', '%PDF 私密合約內容')
    const open = add(core, '公開.txt', '公開內容')
    const hidden = fileOf(core, '', secret, { private: true, title: '私密合約標題' })
    const shown = fileOf(core, '', open, { description: '公開說明' })
    const note = entry('', false, '嵌入兩者')
    note.blocks = [{ ...block('embed'), target: hidden.id }, { ...block('embed'), target: shown.id }]
    save(core, note)
    const { token } = core.userCreateAgent({ name: '編輯者', role: 'editor' })
    const agent = core.authenticate(token)

    for (const format of ['markdown', 'json', 'zip'] as const) {
      const out = core.agentExport(agent, { format })
      const parts = format === 'zip' ? parseZip(out.data) : [{ name: '', data: out.data }]
      const text = parts.map((z) => z.name + z.data.toString('utf8')).join('\n')
      for (const s of ['私密合約', secret.hash, hidden.id]) assert.equal(text.includes(s), false, `${format} 洩漏 ${s}`)
      assert.ok(text.includes('[PRIVATE_FILE:') && text.includes('公開說明'), format)
    }

    // 以雜湊引用私密原檔或不存在的原檔，結果相同
    const claim = (hash: string) => {
      const file = { ...entry('', false, '竊取'), blocks: [], file: { hash, name: 'a.pdf', mime: 'application/pdf' } }
      const n = entry('', false, '附件')
      n.blocks = [{ ...block('file'), asset: { hash, name: 'a.pdf', mime: 'application/pdf' } }]
      return { ids: [file.id, n.id], json: JSON.stringify({ items: [file, n] }) }
    }
    const results = [secret.hash, 'f'.repeat(64)].map((hash) => {
      const { ids, json } = claim(hash)
      const dry = core.agentImport(agent, { format: 'json', data: json, dryRun: true })
      const real = core.agentImport(agent, { format: 'json', data: json })
      assert.equal(get(core, ids[0]), undefined)
      assert.equal(get(core, ids[1]).blocks[0].asset, undefined)
      assert.throws(() => core.agentReadAssetContent(agent, hash), /找不到/)
      return [dry.preview.missingRefs, !real.dryRun && [real.result.skipped, real.result.warnings]]
    })
    assert.deepEqual(results[0], results[1], '不可由回應分辨私密原檔是否存在')

    // ZIP 宣稱含有私密雜湊但內容不符
    const { ids, json } = claim(secret.hash)
    const zip = join(dir, 'claim.zip')
    writeFileSync(zip, createZip([{ name: 'library.json', data: json }, { name: `assets/${secret.hash}`, data: '猜測' }]))
    const http = await startCoreHttpServer(core, { port: 0 })
    try {
      const env = { ...process.env, EHOME_TOKEN: token }
      const cli = async (...args: string[]) => {
        const { stdout } = await run(
          process.execPath,
          ['--experimental-strip-types', resolve('src/cli.ts'), ...args, '--url', http.baseUrl, '--json'],
          { env, encoding: 'utf8' },
        )
        return JSON.parse(stdout)
      }
      await cli('import', 'zip', zip)
      assert.equal(get(core, ids[0]), undefined)
      assert.throws(() => core.agentReadAssetContent(agent, secret.hash), /找不到/)

      // CLI: 放入、取代、匯出與匯入大於 JSON 上限的檔案
      const big = join(dir, '大檔.bin')
      writeFileSync(big, randomBytes(30 * MB))
      const made = await cli('file', 'add', big, '--description', '由 CLI 放入', '--tags', '甲,乙')
      const id = made.file.id as string
      assert.deepEqual([get(core, id).file!.name, get(core, id).description, get(core, id).tags], ['大檔.bin', '由 CLI 放入', ['甲', '乙']])
      const exported = join(dir, 'agent.zip')
      const sum = await cli('export', 'zip', '--out', exported)
      assert.deepEqual([sum.fileCount, sum.assetCount, sum.missingCount], [2, 2, 0])
      assert.throws(() => core.agentExport(agent, { format: 'zip' }), /匯出內容過大/)
      const imported = await cli('import', 'zip', exported)
      assert.equal(imported.result.importedFiles, 2)
      const next = join(dir, '新版.txt')
      writeFileSync(next, '新版')
      await cli('file', 'replace', id, next)
      assert.equal(get(core, id).file!.hash, sha('新版'))
      assert.deepEqual(readdirSync(join(dir, 'core0', '.local', 'incoming')), [])

      // MCP: 上傳後放成檔案，再取代內容
      const mcp = spawn(process.execPath, ['--experimental-strip-types', resolve('src/mcp.ts'), '--url', http.baseUrl], {
        env,
        stdio: ['pipe', 'pipe', 'inherit'],
      })
      const lines = (async function* () {
        let buf = ''
        for await (const chunk of mcp.stdout) {
          buf += chunk
          const parts = buf.split('\n')
          buf = parts.pop()!
          yield* parts.filter(Boolean)
        }
      })()
      const call = async (name: string, args: Record<string, unknown>) => {
        mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n')
        return JSON.parse(JSON.parse((await lines.next()).value as string).result.content[0].text)
      }
      try {
        const up = (text: string) => call('upload_asset', { name: 'm.txt', data_base64: Buffer.from(text).toString('base64') })
        const created = await call('create_file', { asset_id: (await up('一')).id, title: 'MCP 檔案' })
        assert.equal(get(core, created.file.id).title, 'MCP 檔案')
        await call('replace_file', { file_id: created.file.id, asset_id: (await up('二')).id, revision: created.revision })
        assert.equal(get(core, created.file.id).file!.hash, sha('二'))
      } finally {
        mcp.kill()
      }
    } finally {
      await http.close()
    }
  })
})
