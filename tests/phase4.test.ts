import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoreService } from '../src/core.ts'
import { coreStatePath, ensureCoreDaemon, stopCoreDaemon } from '../src/client.ts'
import { startCoreHttpServer } from '../src/http.ts'
import { parseZip } from '../src/zip.ts'
import {
  block,
  entry,
  resolveEmbedForUser,
  runsToHtml,
  trash,
  uid,
  type Block,
  type Entry,
  type SyncConfig,
} from '../src/model.ts'

const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)
const WAV_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.from('AUDIO_SAMPLE_DATA')])
const MP4_BYTES = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.from('VIDEO_SAMPLE_DATA')])
const PDF_BYTES = Buffer.from('%PDF-1.4\n% My EHome Phase 4 sample PDF\n')

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeNote(title: string, blocks: Block[], extra: Partial<Entry> = {}): Entry {
  return { ...entry('', false, title), ...extra, blocks }
}

// ============================================================================
// A18-1: Quick Note Draft Persistence across restarts + New / Append commit
// ============================================================================
test('A18 快速記事意外關閉保留草稿，支援新建與追加至既有筆記並於提交後清除草稿', () => {
  const dir = tempDir('ehome-p4-quick-')
  let core = new CoreService(dir, { watchExternal: false })

  try {
    const folder = entry('', true, '旅行')
    const target = makeNote('東北角散步', [block('p', '初始段落')], { parent: folder.id })
    core.userSave({ ...core.userLoad(), items: [folder, target] })
    const audioAsset = core.userAddAsset('quick-memo.wav', WAV_BYTES)

    // Save quick note draft and simulate unexpected close (reopen fresh CoreService)
    core.userQuickDraftSave({
      title: '臨時靈感',
      text: '記得帶防風外套\n順路買海石花凍',
      folderId: folder.id,
      tags: ['旅行/東北角'],
      mode: 'new',
      targetNoteId: '',
      assets: [{ kind: 'audio', asset: audioAsset }],
      updatedAt: Date.now(),
    })
    core.close()

    core = new CoreService(dir, { watchExternal: false })
    const restoredDraft = core.userQuickDraftLoad()
    assert.ok(restoredDraft, '重開後快速記事草稿應完整保留')
    assert.equal(restoredDraft.title, '臨時靈感')
    assert.equal(restoredDraft.assets.length, 1)

    // Commit as new note -> creates note and clears draft
    const res1 = core.userQuickCommit(restoredDraft)
    assert.equal(res1.entry.parent, folder.id)
    assert.equal(res1.entry.blocks.some((b) => b.type === 'audio' && b.asset?.hash === audioAsset.hash), true)
    const blank = core.userQuickDraftLoad()
    assert.equal(blank?.text, '', '提交後應清除草稿')
    assert.equal(blank?.assets.length, 0)
    assert.equal(blank?.folderId, folder.id, '下一則快速記事預設沿用上次的資料夾')

    // Commit in append mode -> appends blocks & merges tags onto target note
    const res2 = core.userQuickCommit({
      text: '追加的晚間行程',
      folderId: '',
      tags: ['夜景'],
      mode: 'append',
      targetNoteId: target.id,
      assets: [],
      updatedAt: Date.now(),
    })
    assert.equal(res2.entry.id, target.id)
    assert.equal(res2.entry.blocks.some((b) => b.text === '追加的晚間行程'), true)
    assert.equal(res2.entry.tags.includes('夜景'), true)

    // 追加模式不改變記住的資料夾，重開後仍保留
    core.close()
    core = new CoreService(dir, { watchExternal: false })
    assert.equal(core.userQuickDraftLoad()?.folderId, folder.id)

    // 記住的資料夾移入垃圾桶後退回根目錄
    const lib = core.userLoad()
    core.userSave({ ...lib, items: trash(lib.items, folder.id) })
    assert.equal(core.userQuickDraftLoad(), null)
  } finally {
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ============================================================================
// A18-2: Synced Embed vs Independent Copy, Privacy Inheritance, Deleted Source, Backlinks
// ============================================================================
test('A18 同步嵌入跟隨來源與權限、獨立副本不隨來源變動、來源刪除不顯示舊內容與反向連結', () => {
  const dir = tempDir('ehome-p4-embed-')
  const core = new CoreService(dir, { watchExternal: false })

  try {
    const runs = [{ text: '集合地點 ' }, { text: 'SEA-2048', privateId: 'p_embed' }]
    const srcBlock: Block = {
      ...block('p', '集合地點 SEA-2048'),
      runs,
      html: runsToHtml(runs),
    }
    const sourceNote = makeNote('來源行程', [srcBlock])
    const embedBlock: Block = { ...block('embed'), target: sourceNote.id, targetBlockId: srcBlock.id }
    const copyBlock: Block = { ...structuredClone(srcBlock), id: uid(), revision: uid() }
    const hostNote = makeNote('彙整筆記', [embedBlock, copyBlock], {
      typedProperties: {
        參考來源: { type: 'relation', value: sourceNote.id },
      },
    })

    core.userSave({ ...core.userLoad(), items: [sourceNote, hostNote] })
    const { token: editorToken } = core.userCreateAgent({ name: 'EmbedEditor', role: 'editor' })
    const editor = core.authenticate(editorToken)

    // 1. Backlinks include embed & relation property
    const bl = core.userBacklinks(sourceNote.id)
    assert.ok(bl.some((b) => b.sourceNoteId === hostNote.id && b.kind === 'embed'))
    assert.ok(bl.some((b) => b.sourceNoteId === hostNote.id && b.kind === 'relation'))

    // 2. Modify source note -> synced embed reflects new text, independent copy stays unchanged!
    const lib2 = core.userLoad()
    const s2 = lib2.items.find((x) => x.id === sourceNote.id)!
    s2.blocks[0] = {
      ...s2.blocks[0],
      runs: [{ text: '更新後集合地點 ' }, { text: 'SEA-2048', privateId: 'p_embed' }],
      text: '更新後集合地點 SEA-2048',
      revision: uid(),
    }
    s2.revision = uid()
    core.userSave(lib2)

    const resolvedUser = resolveEmbedForUser(core.userLoad().items, sourceNote.id, srcBlock.id)
    assert.equal(resolvedUser.status, 'ok')
    assert.equal(resolvedUser.blocks[0].text, '更新後集合地點 SEA-2048')
    const curHost = core.userLoad().items.find((x) => x.id === hostNote.id)!
    assert.equal(curHost.blocks[1].text, '集合地點 SEA-2048', '獨立副本不應隨來源變動')

    // 3. Agent reads hostNote -> embedded block inherits source privacy (NO SEA-2048!)
    const agentView = JSON.stringify(core.agentReadNote(editor, hostNote.id, 'json'))
    assert.equal(agentView.includes('更新後集合地點'), true, 'Agent 應可見嵌入中的公開更新文字')
    assert.equal(agentView.includes('SEA-2048'), false, 'Agent 讀取嵌入絕不可洩露來源私密原文')
    assert.equal(agentView.includes('[PRIVATE:p'), true)

    // 4. Delete source note (move to trash) -> embed shows deleted, NEVER old content!
    const lib3 = core.userLoad()
    core.userSave({ ...lib3, items: trash(lib3.items, sourceNote.id) })

    const resolvedAfterDel = resolveEmbedForUser(core.userLoad().items, sourceNote.id, srcBlock.id)
    assert.equal(resolvedAfterDel.status, 'deleted', '來源刪除後嵌入應為失效狀態')

    const agentViewAfterDel = JSON.stringify(core.agentReadNote(editor, hostNote.id, 'json'))
    assert.equal(agentViewAfterDel.includes('"status":"deleted"'), true)
    assert.equal(agentViewAfterDel.includes('更新後集合地點'), false, '來源刪除後絕不顯示舊內容')
  } finally {
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ============================================================================
// A18-3: Structured Table Filtering & OCR / Transcript Search Obey Privacy
// ============================================================================
test('A18 結構化表格篩選與圖片 OCR / 音訊逐字稿搜尋嚴格遵守私密限制', () => {
  const dir = tempDir('ehome-p4-search-priv-')
  const core = new CoreService(dir, { watchExternal: false })

  try {
    const pubImg = core.userAddAsset('coast.png', PNG_BYTES)
    const privImg = core.userAddAsset('passport.png', PNG_BYTES)
    const privAudio = core.userAddAsset('secret-call.wav', WAV_BYTES)
    const pubAudio = core.userAddAsset('ambient.wav', WAV_BYTES)

    const tableBlk: Block = {
      ...block('table'),
      cells: [
        ['項目', '代號'],
        ['一般訂位', 'PUB-1001'],
        ['私密密碼', 'SECRET_CELL_777'],
      ],
      privateCells: { '2:1': 'c_priv_1' },
    }
    const pubImgBlk: Block = { ...block('image'), asset: pubImg, ocrText: 'PUBLIC_OCR_LIGHTHOUSE' }
    const privImgBlk: Block = {
      ...block('image'),
      asset: privImg,
      private: true,
      ocrText: 'PRIVATE_OCR_SEA2048',
    }
    const pubAudioBlk: Block = { ...block('audio'), asset: pubAudio, transcript: 'PUBLIC_WAVE_SOUND' }
    const privAudioBlk: Block = {
      ...block('audio'),
      asset: privAudio,
      private: true,
      transcript: 'PRIVATE_VOICE_PASSCODE',
    }
    const checkBlk: Block = { ...block('check', '準備車票'), checked: false }

    const note = makeNote('東北角完整資料', [tableBlk, pubImgBlk, privImgBlk, pubAudioBlk, privAudioBlk, checkBlk], {
      tags: ['旅行/東北角'],
      typedProperties: { 預算: { type: 'number', value: 3500 } },
    })
    const otherNote = makeNote('取消行程', [block('p', '東北角 取消')], { tags: ['旅行/宜蘭'] })

    core.userSave({ ...core.userLoad(), items: [note, otherNote] })
    const { token: readerToken } = core.userCreateAgent({ name: 'SearchReader', role: 'reader' })
    const { token: privReaderToken } = core.userCreateAgent({
      name: 'PrivReader',
      role: 'reader',
      permissions: { readPrivate: true },
    })
    const reader = core.authenticate(readerToken)
    const privReader = core.authenticate(privReaderToken)

    // 1. User (owner) CAN search private OCR, private transcript, private table cells
    assert.equal(core.userCompoundSearch('PRIVATE_OCR_SEA2048').length, 1)
    assert.equal(core.userCompoundSearch('PRIVATE_VOICE_PASSCODE').length, 1)
    assert.equal(
      core.userCompoundSearch('', { tableFilter: { query: 'SECRET_CELL_777' } }).length,
      1,
    )

    // 2. General Agent (no readPrivate) CANNOT match private OCR, private transcript, or private table cell!
    assert.equal(core.agentSearch(reader, { query: 'PRIVATE_OCR_SEA2048' }).total, 0, '私密圖片 OCR 不可被未授權 Agent 搜到')
    assert.equal(core.agentSearch(reader, { query: 'PRIVATE_VOICE_PASSCODE' }).total, 0, '私密音訊逐字稿不可被未授權 Agent 搜到')
    assert.equal(
      core.agentSearch(reader, { filter: { tableFilter: { query: 'SECRET_CELL_777' } } }).total,
      0,
      '表格篩選不可透過私密儲存格命中',
    )

    // General Agent CAN still match public OCR, public transcript, public table cell!
    assert.equal(core.agentSearch(reader, { query: 'PUBLIC_OCR_LIGHTHOUSE' }).total, 1)
    assert.equal(core.agentSearch(reader, { query: 'PUBLIC_WAVE_SOUND' }).total, 1)
    assert.equal(
      core.agentSearch(reader, { filter: { tableFilter: { query: 'PUB-1001' } } }).total,
      1,
    )

    // Authorized readPrivate Agent CAN search private OCR & table cells
    assert.equal(core.agentSearch(privReader, { query: 'PRIVATE_OCR_SEA2048' }).total, 1)
    assert.equal(
      core.agentSearch(privReader, { filter: { tableFilter: { query: 'SECRET_CELL_777' } } }).total,
      1,
    )

    // 3. Compound boolean search (AND / OR / NOT), hierarchical tag, blockType, hasUnchecked, property
    const boolHits = core.userCompoundSearch('(東北角 OR 宜蘭) AND NOT 取消')
    assert.equal(boolHits.length, 1)
    assert.equal(boolHits[0].id, note.id)

    const parentTagHits = core.userCompoundSearch('', { tag: '旅行' })
    assert.equal(parentTagHits.length, 2, '父標籤「旅行」應包含「旅行/東北角」與「旅行/宜蘭」')

    const uncheckedHits = core.userCompoundSearch('', { hasUnchecked: true, blockType: 'audio' })
    assert.equal(uncheckedHits.length, 1)
    assert.equal(uncheckedHits[0].id, note.id)

    const propHits = core.userCompoundSearch('', { property: { key: '預算', value: '3500', op: 'eq' } })
    assert.equal(propHits.length, 1)

    // 4. Tag merge (hierarchical)
    core.userMergeTags('旅行/宜蘭', '旅行/花東')
    const mergedTarget = core.userLoad().items.find((x) => x.id === otherNote.id)!
    assert.deepEqual(mergedTarget.tags, ['旅行/花東'])
  } finally {
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ============================================================================
// P4 Roadmap Mandate: Every new content type MUST pass Authorization, Agent Access,
//                     Cross-Device Sync, and Markdown/JSON/ZIP Exchange tests!
// ============================================================================
test('P4 所有新增內容類型（音訊/影片/PDF/進階圖片/日期/地點/多欄/嵌入/範本/已儲存搜尋）皆通過授權、Agent、同步與交換驗證', async () => {
  const dirA = tempDir('ehome-p4-full-a-')
  const dirB = tempDir('ehome-p4-full-b-')
  const dirImp = tempDir('ehome-p4-full-imp-')
  const syncFolder = tempDir('ehome-p4-full-sync-')

  const coreA = new CoreService(dirA, { watchExternal: false })
  const coreB = new CoreService(dirB, { watchExternal: false })
  const coreImp = new CoreService(dirImp, { watchExternal: false })
  const httpServer = await startCoreHttpServer(coreA, { host: '127.0.0.1', port: 0 })

  try {
    const imgAsset = coreA.userAddAsset('view.png', PNG_BYTES)
    const audioAsset = coreA.userAddAsset('memo.wav', WAV_BYTES)
    const privVideoAsset = coreA.userAddAsset('private-clip.mp4', MP4_BYTES)
    const pdfAsset = coreA.userAddAsset('map.pdf', PDF_BYTES)

    const refNote = makeNote('參考地點', [block('p', '鼻頭角步道')])
    const richNote = makeNote(
      'P4 全功能筆記',
      [
        {
          ...block('image'),
          asset: imgAsset,
          imageMeta: { rotate: 90, width: 75, align: 'center', caption: '海岸夕陽', sideBySide: true },
        },
        { ...block('audio'), asset: audioAsset, transcript: '海浪聲錄音' },
        { ...block('video'), asset: privVideoAsset, private: true },
        { ...block('pdf'), asset: pdfAsset },
        { ...block('date', '出發日'), dateValue: '2026-12-28' },
        {
          ...block('location', '鼻頭角'),
          location: { name: '鼻頭角', address: '新北市瑞芳區', url: 'https://maps.example.com' },
        },
        {
          ...block('columns'),
          columns: [[block('p', '左欄筆記')], [block('p', '右欄筆記')]],
        },
        { ...block('embed'), target: refNote.id },
      ],
      {
        tags: ['旅行/東北角'],
        pageMeta: { icon: '🌊', cover: { type: 'color', value: '#bc5834' }, showToc: true, fullWidth: true },
        typedProperties: {
          人數: { type: 'number', value: 2 },
          完成: { type: 'boolean', value: false },
          備註JSON: { type: 'json', value: { transport: 'train' } },
        },
      },
    )

    coreA.userSave({ ...coreA.userLoad(), items: [refNote, richNote] })

    // Templates (date/time expansion) & Saved Searches
    const tpl = coreA.userTemplatesCreate({
      name: '每日散步範本',
      scope: 'note',
      titleTemplate: '{{date}} 散步紀錄',
      blocks: [block('p', '記錄時間: {{datetime}}'), { ...block('date'), dateValue: '{{date}}' }],
    })
    const applied = coreA.userTemplatesApply(tpl.id)
    assert.match(applied.entry.title, /^\d{4}-\d{2}-\d{2} 散步紀錄$/)
    assert.equal(applied.entry.blocks[0].text.includes('{{datetime}}'), false, '範本時間標記應展開')

    coreA.userSavedSearchesSave({
      name: '東北角音訊',
      query: '海浪',
      filter: { tag: '旅行', blockType: 'audio' },
    })

    // 1. Agent REST API access + privacy enforcement on new media types
    const { token: editorToken } = coreA.userCreateAgent({ name: 'P4Bot', role: 'editor' })
    const noteRes = await fetch(`${httpServer.baseUrl}/api/v1/notes/${richNote.id}?format=json`, {
      headers: { authorization: `Bearer ${editorToken}` },
    })
    assert.equal(noteRes.status, 200)
    const noteJson = await noteRes.text()
    assert.ok(noteJson.includes('海岸夕陽'), '進階圖片說明應對授權 Agent 可見')
    assert.ok(noteJson.includes('2026-12-28'), '日期區塊應對授權 Agent 可見')
    assert.ok(noteJson.includes('新北市瑞芳區'), '地點區塊應對授權 Agent 可見')
    assert.ok(noteJson.includes('左欄筆記'), '多欄區塊應對授權 Agent 可見')
    assert.ok(noteJson.includes('鼻頭角步道'), '同步嵌入來源公開內容應可見')
    assert.equal(noteJson.includes('private-clip.mp4'), false, '私密影片檔名不可洩露給無 readPrivate 的 Agent')

    // Private video asset download MUST be 404 for unauthorized Agent
    const privVidDl = await fetch(`${httpServer.baseUrl}/api/v1/assets/${privVideoAsset.hash}/content`, {
      headers: { authorization: `Bearer ${editorToken}` },
    })
    assert.equal(privVidDl.status, 404, '私密影片原檔禁止未授權 Agent 下載')

    // Backlinks & Templates REST endpoints
    const blRes = await fetch(`${httpServer.baseUrl}/api/v1/notes/${refNote.id}/backlinks`, {
      headers: { authorization: `Bearer ${editorToken}` },
    })
    assert.equal(blRes.status, 200)
    const blData = (await blRes.json()) as { items: Array<{ sourceNoteId: string }> }
    assert.ok(blData.items.some((x) => x.sourceNoteId === richNote.id))

    const tplRes = await fetch(`${httpServer.baseUrl}/api/v1/templates`, {
      headers: { authorization: `Bearer ${editorToken}` },
    })
    assert.equal(tplRes.status, 200)
    assert.equal(((await tplRes.json()) as { items: unknown[] }).items.length, 1)

    // 2. Cross-device Sync (Device A -> Device B) preserves ALL P4 blocks, media, templates & saved searches!
    const syncCfg: SyncConfig = {
      provider: 'folder',
      autoSync: false,
      paused: false,
      downloadMode: 'full',
      pinnedOfflineIds: [],
      plaintextAcknowledged: true,
      folder: { path: syncFolder },
    }
    await coreA.userSyncConnect(syncCfg, 'push_overwrite')
    await coreB.userSyncConnect(syncCfg, 'pull_overwrite')

    const syncedRich = coreB.userLoad().items.find((x) => x.id === richNote.id)!
    assert.ok(syncedRich)
    assert.equal(syncedRich.blocks[0].imageMeta?.rotate, 90)
    assert.equal(syncedRich.blocks[4].dateValue, '2026-12-28')
    assert.equal(syncedRich.blocks[5].location?.address, '新北市瑞芳區')
    assert.equal(syncedRich.blocks[6].columns?.[1][0].text, '右欄筆記')
    assert.equal(syncedRich.pageMeta?.icon, '🌊')
    assert.deepEqual(coreB.store.readAssetBytes(audioAsset.hash), WAV_BYTES)
    assert.deepEqual(coreB.store.readAssetBytes(pdfAsset.hash), PDF_BYTES)
    assert.equal(coreB.userTemplatesList().length, 1, '範本應跨裝置同步')
    const updated = coreA.userTemplatesUpdate(tpl.id, {
      ...tpl, name: '修改後的範本', blocks: [block('p', '新的範本內容')],
    })
    assert.equal(updated.createdAt, tpl.createdAt)
    assert.throws(() => coreA.userTemplatesUpdate(tpl.id, tpl), /範本已/)
    assert.notEqual(coreA.userLoad().items.find(x => x.id === applied.entry.id)?.blocks[0].text, '新的範本內容')
    await coreA.userSyncRun()
    await coreB.userSyncRun()
    assert.equal(coreB.userTemplatesList()[0].blocks[0].text, '新的範本內容')
    assert.equal(coreB.userSavedSearchesList().length, 1, '已儲存搜尋應跨裝置同步')

    // 3. Exchange (Markdown / JSON / ZIP) roundtrip + Agent ZIP strips private video!
    const mdOut = coreA.userExport('markdown').data.toString('utf8')
    assert.ok(mdOut.includes('2026-12-28') && mdOut.includes('鼻頭角'))

    const userZip = coreA.userExport('zip').data
    coreImp.userApplyImport('zip', userZip, 'keep_both')
    const impRich = coreImp.userLoad().items.find((x) => x.id === richNote.id)!
    assert.equal(impRich.blocks[0].imageMeta?.caption, '海岸夕陽')
    assert.equal(impRich.blocks[6].columns?.[0][0].text, '左欄筆記')
    assert.deepEqual(coreImp.store.readAssetBytes(audioAsset.hash), WAV_BYTES)
    assert.deepEqual(coreImp.store.readAssetBytes(pdfAsset.hash), PDF_BYTES)

    // Agent ZIP export must exclude private video binary!
    const agentZipRes = await fetch(`${httpServer.baseUrl}/api/v1/exports`, {
      method: 'POST',
      headers: { authorization: `Bearer ${editorToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'zip' }),
    })
    const agentZipBody = (await agentZipRes.json()) as { dataBase64: string }
    const agentZipEntries = parseZip(Buffer.from(agentZipBody.dataBase64, 'base64'))
    assert.equal(
      agentZipEntries.some((z) => z.name === `assets/${privVideoAsset.hash}`),
      false,
      'Agent ZIP 匯出不可打包私密影片原檔',
    )
    assert.equal(
      agentZipEntries.some((z) => z.name === `assets/${pdfAsset.hash}`),
      true,
      'Agent ZIP 匯出應包含已授權公開 PDF',
    )
  } finally {
    await httpServer.close()
    coreA.close()
    coreB.close()
    coreImp.close()
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
    rmSync(dirImp, { recursive: true, force: true })
    rmSync(syncFolder, { recursive: true, force: true })
  }
})

// ============================================================================
// Regression: Stale core.json secret MUST NEVER cause 401 on daemon startup
// ============================================================================
test('回歸測試: 殘留過期 core.json 時啟動核心必驗證新內部金鑰，不發生 401 未授權錯誤', async () => {
  const dir = tempDir('ehome-stale-core-')
  try {
    mkdirSync(join(dir, '.local'), { recursive: true })
    // Write a stale core.json with dead PID and old secret
    writeFileSync(
      coreStatePath(dir),
      JSON.stringify({
        pid: 999999,
        host: '127.0.0.1',
        port: 47831,
        baseUrl: 'http://127.0.0.1:47831',
        internalSecret: 'stale-old-secret-that-must-not-be-returned',
        dataDir: dir,
        startedAt: Date.now() - 60000,
      }),
      'utf8',
    )

    const state = await ensureCoreDaemon(dir, { port: 0 })
    assert.notEqual(state.internalSecret, 'stale-old-secret-that-must-not-be-returned')
    const res = await fetch(`${state.baseUrl}/internal/library`, {
      headers: { 'x-ehome-internal': state.internalSecret },
    })
    assert.equal(res.status, 200, '啟動後應立刻能以新金鑰讀取筆記庫')
  } finally {
    await stopCoreDaemon(dir).catch(() => {})
    await new Promise((r) => setTimeout(r, 200))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
