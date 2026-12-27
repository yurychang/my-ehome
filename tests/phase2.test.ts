import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { CoreService } from '../src/core.ts'
import { startCoreHttpServer } from '../src/http.ts'
import { ensureCoreDaemon, stopCoreDaemon } from '../src/client.ts'
import { block, change, entry, runsToHtml, runsToText, uid, type Run } from '../src/model.ts'

function tempDir() {
  mkdirSync('.test-data', { recursive: true })
  return mkdtempSync(resolve('.test-data/p2-'))
}

async function req(
  baseUrl: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const ct = res.headers.get('content-type') || ''
  const data = ct.includes('application/json') ? await res.json() : await res.text()
  return { status: res.status, data }
}

function setupFixture(core: CoreService) {
  const lib = core.userLoad()
  const folder = entry('', true, '旅行')
  const secretFolder = entry('', true, '財務私密')
  secretFolder.private = true

  const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])
  const privImg = core.userAddAsset('私密合約_SEA.png', pngBytes)
  const pubImg = core.userAddAsset('海岸風景.png', Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 9, 9]))

  const runs: Run[] = [
    { text: '週六入住東北角民宿，訂房代碼 ' },
    { text: 'SEA-2048', privateId: 's1' },
    { text: '，中午入住，備用門禁密碼 ' },
    { text: 'DOOR-9911', privateId: 's2' },
    { text: '，請準時報到。' },
  ]
  const b1 = {
    ...block('p', runsToText(runs)),
    runs,
    html: runsToHtml(runs),
  }
  const b2 = block('p', '集合地點在福隆火車站前廣場。')
  const bPrivImg = { ...block('image'), asset: privImg, private: true }
  const bPubImg = { ...block('image'), asset: pubImg }

  const note = entry(folder.id, false, '東北角散步')
  note.tags = ['海岸', '旅行']
  note.blocks = [b1, b2, bPrivImg, bPubImg]

  const otherNote = entry(folder.id, false, '另一篇筆記')
  const otherRuns: Run[] = [{ text: '帳號 ' }, { text: 'ACCT-5555', privateId: 's9' }]
  otherNote.blocks = [{ ...block('p', runsToText(otherRuns)), runs: otherRuns, html: runsToHtml(otherRuns) }]

  const hiddenNote = entry(secretFolder.id, false, '銀行清單')
  hiddenNote.blocks = [block('p', '帳號 123456789')]

  lib.items = [folder, secretFolder, note, otherNote, hiddenNote]
  lib.prefs.current = note.id
  core.userSave(lib)
  return { folder, secretFolder, note, otherNote, hiddenNote, b1, b2, bPrivImg, bPubImg, privImg, pubImg }
}

test('A05 兩處行內私密、本人搜尋原文、Agent 全格式與搜尋與日誌完全無原文', async () => {
  const core = new CoreService(tempDir())
  const fx = setupFixture(core)
  const { token } = core.userCreateAgent({ name: 'EditorBot', role: 'editor' })
  const srv = await startCoreHttpServer(core)

  try {
    // 1. 本人搜尋找到 SEA-2048 原文
    const userHits = core.userSearch('SEA-2048')
    assert.equal(userHits.length, 1)
    assert.equal(userHits[0].id, fx.note.id)
    assert.equal(userHits[0].hasPrivate, true)

    // 2. 一般 Agent 讀取 JSON / markdown / text / outline 均無原文或敏感檔名
    for (const fmt of ['json', 'markdown', 'text', 'outline']) {
      const r = await req(srv.baseUrl, token, 'GET', `/api/v1/notes/${fx.note.id}?format=${fmt}`)
      assert.equal(r.status, 200)
      const serialized = JSON.stringify(r.data)
      assert(!serialized.includes('SEA-2048'), `format=${fmt} 洩露 SEA-2048`)
      assert(!serialized.includes('DOOR-9911'), `format=${fmt} 洩露 DOOR-9911`)
      assert(!serialized.includes('私密合約_SEA.png'), `format=${fmt} 洩露私密檔名`)
      assert(serialized.includes('[PRIVATE:p'), `format=${fmt} 應含私密佔位符`)
    }

    // 3. 一般 Agent 搜尋 SEA-2048 / DOOR-9911 / 私密合約 -> 0 筆，不影響筆數
    for (const secret of ['SEA-2048', 'DOOR-9911', '私密合約']) {
      const s = await req(srv.baseUrl, token, 'POST', '/api/v1/search', { query: secret })
      assert.equal(s.status, 200)
      assert.equal(s.data.total, 0)
      assert.deepEqual(s.data.items, [])
    }

    // 4. 一般 Agent 搜尋公開關鍵字「東北角」可以找到，且摘要無原文
    const pubSearch = await req(srv.baseUrl, token, 'POST', '/api/v1/search', { query: '東北角' })
    assert.equal(pubSearch.status, 200)
    assert.equal(pubSearch.data.total, 1)
    assert(!JSON.stringify(pubSearch.data).includes('SEA-2048'))

    // 5. 私密圖片中繼資料與原圖下載均回傳 404，公開圖片可下載
    const privMeta = await req(srv.baseUrl, token, 'GET', `/api/v1/assets/${fx.privImg.hash}`)
    assert.equal(privMeta.status, 404)
    const privDl = await req(srv.baseUrl, token, 'GET', `/api/v1/assets/${fx.privImg.hash}/content`)
    assert.equal(privDl.status, 404)
    const pubDl = await req(srv.baseUrl, token, 'GET', `/api/v1/assets/${fx.pubImg.hash}/content`)
    assert.equal(pubDl.status, 200)

    // 6. Audit logs 不可含任何敏感原文或檔名
    const auditText = JSON.stringify(core.userListAudit(200))
    assert(!auditText.includes('SEA-2048'))
    assert(!auditText.includes('DOOR-9911'))
    assert(!auditText.includes('私密合約_SEA.png'))
  } finally {
    await srv.close()
    core.close()
  }
})

test('A06 保留雙佔位符修改周圍文字；遺漏、複製與跨筆記交換佔位符皆拒且無新修訂', async () => {
  const core = new CoreService(tempDir())
  const fx = setupFixture(core)
  const { token } = core.userCreateAgent({ name: 'EditorBot', role: 'editor' })
  const srv = await startCoreHttpServer(core)

  try {
    const b1Res = await req(srv.baseUrl, token, 'GET', `/api/v1/notes/${fx.note.id}/blocks/${fx.b1.id}`)
    assert.equal(b1Res.status, 200)
    const phs: string[] = b1Res.data.text.match(/\[PRIVATE:p[0-9a-f]{8}\]/g) || []
    assert.equal(phs.length, 2)
    const origRev = b1Res.data.revision

    // 1. 合法修改周圍文字（「中午」->「下午三點」）
    const okEdit = await req(
      srv.baseUrl,
      token,
      'PATCH',
      `/api/v1/notes/${fx.note.id}/blocks/${fx.b1.id}`,
      { action: 'replace_text', match: '中午', replacement: '下午三點' },
      { 'if-match': `"${origRev}"` },
    )
    assert.equal(okEdit.status, 200)
    assert(!JSON.stringify(okEdit.data).includes('SEA-2048'))
    assert(!JSON.stringify(okEdit.data).includes('DOOR-9911'))

    // 檢查底層原文兩段皆原封不動，周圍文字已更新
    const savedB1 = core.userLoad().items.find((n) => n.id === fx.note.id)!.blocks[0]
    assert.equal(savedB1.text, '週六入住東北角民宿，訂房代碼 SEA-2048，下午三點入住，備用門禁密碼 DOOR-9911，請準時報到。')
    const revAfterOk = savedB1.revision

    // 重新讀取新修訂下的佔位符
    const b1New = await req(srv.baseUrl, token, 'GET', `/api/v1/notes/${fx.note.id}/blocks/${fx.b1.id}`)
    const newPhs: string[] = b1New.data.text.match(/\[PRIVATE:p[0-9a-f]{8}\]/g) || []
    assert.equal(newPhs.length, 2)

    // 2. 遺漏一個佔位符 -> 422 且修訂不變
    const missing = await req(
      srv.baseUrl,
      token,
      'PATCH',
      `/api/v1/notes/${fx.note.id}/blocks/${fx.b1.id}`,
      { action: 'replace_block', text: `只留一個 ${newPhs[0]}` },
      { 'if-match': `"${revAfterOk}"` },
    )
    assert.equal(missing.status, 422)
    assert.equal(missing.data.error.code, 'PLACEHOLDER_MISSING')
    assert.equal(core.userLoad().items.find((n) => n.id === fx.note.id)!.blocks[0].revision, revAfterOk)

    // 3. 複製一個佔位符 -> 422 且修訂不變
    const dup = await req(
      srv.baseUrl,
      token,
      'PATCH',
      `/api/v1/notes/${fx.note.id}/blocks/${fx.b1.id}`,
      { action: 'replace_block', text: `重複 ${newPhs[0]} ${newPhs[0]} ${newPhs[1]}` },
      { 'if-match': `"${revAfterOk}"` },
    )
    assert.equal(dup.status, 422)
    assert.equal(dup.data.error.code, 'PLACEHOLDER_DUPLICATED')
    assert.equal(core.userLoad().items.find((n) => n.id === fx.note.id)!.blocks[0].revision, revAfterOk)

    // 4. 跨筆記交換佔位符 -> 422 且修訂不變
    const otherB = await req(
      srv.baseUrl,
      token,
      'GET',
      `/api/v1/notes/${fx.otherNote.id}/blocks/${fx.otherNote.blocks[0].id}`,
    )
    const foreignPh: string = (otherB.data.text.match(/\[PRIVATE:p[0-9a-f]{8}\]/g) || [])[0]
    assert(foreignPh)
    const swapped = await req(
      srv.baseUrl,
      token,
      'PATCH',
      `/api/v1/notes/${fx.note.id}/blocks/${fx.b1.id}`,
      { action: 'replace_block', text: `偷換 ${foreignPh} 與 ${newPhs[1]}` },
      { 'if-match': `"${revAfterOk}"` },
    )
    assert.equal(swapped.status, 422)
    assert.equal(swapped.data.error.code, 'PLACEHOLDER_MISMATCH')
    assert.equal(core.userLoad().items.find((n) => n.id === fx.note.id)!.blocks[0].revision, revAfterOk)
  } finally {
    await srv.close()
    core.close()
  }
})

test('A07 原本公開文字事後設私密，歷史版本、搜尋索引、引用與還原均不得洩露原文', async () => {
  const core = new CoreService(tempDir())
  const lib = core.userLoad()
  const note = entry('', false, '行程表')
  const pubBlock = block('p', '報到通關密語 PUBLIC-TO-SECRET-888，記得帶證件')
  note.blocks = [pubBlock]
  lib.items = [note]
  lib.prefs.current = note.id
  core.userSave(lib)
  const firstRevision = note.revision

  // 使用者將原公開文字設為私密
  const runs: Run[] = [
    { text: '報到通關密語 ' },
    { text: 'PUBLIC-TO-SECRET-888', privateId: 'retro1' },
    { text: '，記得帶證件' },
  ]
  const nextLib = core.userLoad()
  nextLib.items = change(nextLib.items, note.id, {
    blocks: [{ ...pubBlock, runs, text: runsToText(runs), html: runsToHtml(runs), revision: uid() }],
  })
  core.userSave(nextLib)

  const { token } = core.userCreateAgent({
    name: 'HistEditor',
    role: 'editor',
    permissions: { readHistory: true },
  })
  const srv = await startCoreHttpServer(core)

  try {
    // 1. 搜尋索引不可搜到
    const s = await req(srv.baseUrl, token, 'POST', '/api/v1/search', { query: 'PUBLIC-TO-SECRET-888' })
    assert.equal(s.status, 200)
    assert.equal(s.data.total, 0)

    // 2. 讀取舊歷史版本（當時是公開的！）-> 必須已被溯及遮蔽
    const revRead = await req(
      srv.baseUrl,
      token,
      'GET',
      `/api/v1/notes/${note.id}/revisions/${firstRevision}`,
    )
    assert.equal(revRead.status, 200)
    assert(!JSON.stringify(revRead.data).includes('PUBLIC-TO-SECRET-888'))
    assert(JSON.stringify(revRead.data).includes('[PRIVATE:p'))

    // 3. 嘗試透過還原舊版本移除後加的私密保護 -> 403 拒絕
    const restoreRes = await req(srv.baseUrl, token, 'POST', `/api/v1/notes/${note.id}/restore`, {
      revision: firstRevision,
    })
    assert.equal(restoreRes.status, 403)
    assert.equal(restoreRes.data.error.code, 'PRIVACY_DOWNGRADE_FORBIDDEN')
  } finally {
    await srv.close()
    core.close()
  }
})

test('A08 只寫私密者回應無原文、唯讀者寫入遭拒、越界如同不存在、撤銷立即失效', async () => {
  const core = new CoreService(tempDir())
  const fx = setupFixture(core)
  const writeOnly = core.userCreateAgent({
    name: 'WriteOnlyPrivate',
    role: 'recorder',
    permissions: { createPrivate: true, readPrivate: false },
  })
  const reader = core.userCreateAgent({
    name: 'ReadOnly',
    role: 'reader',
    allowedFolders: [fx.folder.id],
  })
  const srv = await startCoreHttpServer(core)

  try {
    // 1. 只寫私密者建立含私密區段筆記，回應無原文，但本人讀得到原文
    const created = await req(srv.baseUrl, writeOnly.token, 'POST', '/api/v1/notes', {
      title: '合約摘要',
      parent: fx.folder.id,
      blocks: [
        {
          type: 'p',
          runs: [{ text: '身分證字號 ' }, { text: 'A123456789', private: true }],
        },
      ],
    })
    assert.equal(created.status, 201)
    assert(!JSON.stringify(created.data).includes('A123456789'))
    assert(JSON.stringify(created.data).includes('[PRIVATE:p'))
    const stored = core.userLoad().items.find((n) => n.id === created.data.note.id)!
    assert(stored.blocks[0].text.includes('A123456789'))

    // 2. 唯讀者寫入遭拒 (403)
    const denyCreate = await req(srv.baseUrl, reader.token, 'POST', '/api/v1/notes', { title: '偷寫' })
    assert.equal(denyCreate.status, 403)

    // 3. 越界/私密資料夾內的筆記查詢與不存在相同 (404)
    const outOfScope = await req(srv.baseUrl, reader.token, 'GET', `/api/v1/notes/${fx.hiddenNote.id}`)
    const nonexistent = await req(srv.baseUrl, reader.token, 'GET', `/api/v1/notes/${uid()}`)
    assert.equal(outOfScope.status, 404)
    assert.equal(nonexistent.status, 404)
    assert.equal(outOfScope.data.error.code, nonexistent.data.error.code)

    // 4. 撤銷憑證後下一次請求立即失敗 (401)
    core.userRevokeAgent(reader.agent.id)
    const afterRevoke = await req(srv.baseUrl, reader.token, 'GET', '/api/v1/capabilities')
    assert.equal(afterRevoke.status, 401)
    assert.equal(afterRevoke.data.error.code, 'TOKEN_REVOKED')
  } finally {
    await srv.close()
    core.close()
  }
})

test('A09 鎖定防寫刪解鎖、封存仍可搜尋、僅重大事件產生通知', async () => {
  const core = new CoreService(tempDir())
  const fx = setupFixture(core)
  const lib = core.userLoad()
  lib.items = change(lib.items, fx.note.id, { locked: true, archived: true })
  core.userSave(lib)

  const { token } = core.userCreateAgent({ name: 'AdminBot', role: 'admin' })
  const srv = await startCoreHttpServer(core)

  try {
    // 1. 封存後仍可搜尋，且正常讀取不產生通知
    const beforeNotifs = core.userListNotifications().length
    const s = await req(srv.baseUrl, token, 'POST', '/api/v1/search', { query: '東北角' })
    assert.equal(s.status, 200)
    assert.equal(s.data.total, 1)
    assert.equal(s.data.items[0].archived, true)
    assert.equal(core.userListNotifications().length, beforeNotifs)

    // 2. 鎖定後無法寫入、刪除或解鎖，且觸發未授權通知
    const w = await req(srv.baseUrl, token, 'PATCH', `/api/v1/notes/${fx.note.id}`, { title: '偷改' })
    assert.equal(w.status, 403)
    const del = await req(srv.baseUrl, token, 'DELETE', `/api/v1/notes/${fx.note.id}`)
    assert.equal(del.status, 403)
    const unlock = await req(srv.baseUrl, token, 'PATCH', `/api/v1/notes/${fx.note.id}`, { locked: false })
    assert.equal(unlock.status, 403)

    const notifs = core.userListNotifications()
    assert(notifs.length > beforeNotifs)
    assert(notifs.some((n) => n.kind === 'unauthorized'))
  } finally {
    await srv.close()
    core.close()
  }
})

test('A10 不同區塊並行保留、過期修訂衝突、冪等鍵、批次預覽/原子/部分成功/大量確認與群組復原保留後續修改', async () => {
  const core = new CoreService(tempDir())
  const fx = setupFixture(core)
  const { token } = core.userCreateAgent({ name: 'BatchBot', role: 'editor' })
  const srv = await startCoreHttpServer(core)

  try {
    // 1. 不同區塊交替編輯均保留（以各別區塊修訂提交）
    const r1 = fx.b1.revision
    const r2 = fx.b2.revision
    const e1 = await req(
      srv.baseUrl,
      token,
      'PATCH',
      `/api/v1/notes/${fx.note.id}/blocks/${fx.b1.id}`,
      { action: 'replace_text', match: '中午', replacement: '下午兩點' },
      { 'if-match': `"${r1}"`, 'idempotency-key': 'idem-1' },
    )
    assert.equal(e1.status, 200)
    const e2 = await req(
      srv.baseUrl,
      token,
      'PATCH',
      `/api/v1/notes/${fx.note.id}/blocks/${fx.b2.id}`,
      { action: 'replace_text', match: '福隆', replacement: '貢寮' },
      { 'if-match': `"${r2}"` },
    )
    assert.equal(e2.status, 200)
    const curBlocks = core.userLoad().items.find((n) => n.id === fx.note.id)!.blocks
    assert(curBlocks[0].text.includes('下午兩點'))
    assert(curBlocks[1].text.includes('貢寮'))

    // 2. 重送相同 Idempotency-Key 只套用一次
    const e1Replay = await req(
      srv.baseUrl,
      token,
      'PATCH',
      `/api/v1/notes/${fx.note.id}/blocks/${fx.b1.id}`,
      { action: 'replace_text', match: '中午', replacement: '下午兩點' },
      { 'if-match': `"${r1}"`, 'idempotency-key': 'idem-1' },
    )
    assert.equal(e1Replay.status, 200)
    assert.equal(e1Replay.data.batchId, e1.data.batchId)

    // 3. 過期修訂收到 412 衝突
    const stale = await req(
      srv.baseUrl,
      token,
      'PATCH',
      `/api/v1/notes/${fx.note.id}/blocks/${fx.b2.id}`,
      { action: 'replace_text', match: '貢寮', replacement: '瑞芳' },
      { 'if-match': `"${r2}"` },
    )
    assert.equal(stale.status, 412)

    // 4. 批次 dry_run 零變更
    const revBeforeDry = core.userLoad().items.find((n) => n.id === fx.note.id)!.revision
    const dry = await req(srv.baseUrl, token, 'POST', '/api/v1/batches', {
      mode: 'dry_run',
      operations: [{ op: 'add_tags', noteId: fx.note.id, payload: { tags: ['預覽標籤'] } }],
    })
    assert.equal(dry.status, 200)
    assert.equal(dry.data.affectedCount, 1)
    assert.equal(core.userLoad().items.find((n) => n.id === fx.note.id)!.revision, revBeforeDry)

    // 5. 原子批次一失敗 -> 零寫入
    const atomicFail = await req(srv.baseUrl, token, 'POST', '/api/v1/batches', {
      mode: 'atomic',
      operations: [
        { op: 'add_tags', noteId: fx.note.id, payload: { tags: ['不該寫入'] } },
        { op: 'update_note', noteId: uid(), payload: { title: '不存在' } },
      ],
    })
    assert.equal(atomicFail.status, 404)
    assert(!core.userLoad().items.find((n) => n.id === fx.note.id)!.tags.includes('不該寫入'))

    // 6. best_effort 部分成功逐項可見
    const partial = await req(srv.baseUrl, token, 'POST', '/api/v1/batches', {
      mode: 'best_effort',
      operations: [
        { op: 'add_tags', noteId: fx.note.id, payload: { tags: ['部分成功標籤'] } },
        { op: 'update_note', noteId: uid(), payload: { title: '不存在' } },
      ],
    })
    assert.equal(partial.status, 207)
    assert.equal(partial.data.items[0].ok, true)
    assert.equal(partial.data.items[1].ok, false)
    assert(core.userLoad().items.find((n) => n.id === fx.note.id)!.tags.includes('部分成功標籤'))

    // 7. 群組復原保留後續對其他區塊的修改
    const batchCommit = await req(srv.baseUrl, token, 'POST', '/api/v1/batches', {
      mode: 'atomic',
      operations: [
        {
          op: 'edit_block',
          noteId: fx.note.id,
          blockId: fx.b2.id,
          payload: { action: 'replace_text', match: '貢寮', replacement: '雙溪' },
        },
      ],
    })
    assert.equal(batchCommit.status, 200)
    const batchId = batchCommit.data.batchId

    // 後續修改另一個區塊 b1
    const curB1Rev = core.userLoad().items.find((n) => n.id === fx.note.id)!.blocks[0].revision
    const subseq = await req(
      srv.baseUrl,
      token,
      'PATCH',
      `/api/v1/notes/${fx.note.id}/blocks/${fx.b1.id}`,
      { action: 'replace_text', match: '下午兩點', replacement: '晚上六點' },
      { 'if-match': `"${curB1Rev}"` },
    )
    assert.equal(subseq.status, 200)

    // 復原 batchId -> b2 回到「貢寮」，但後續對 b1 的「晚上六點」必須保留！
    const undo = await req(srv.baseUrl, token, 'POST', `/api/v1/batches/${batchId}/undo`)
    assert.equal(undo.status, 200)
    const afterUndo = core.userLoad().items.find((n) => n.id === fx.note.id)!.blocks
    assert(afterUndo[1].text.includes('貢寮'), 'b2 應被復原回貢寮')
    assert(afterUndo[0].text.includes('晚上六點'), '後續對 b1 的修改應保留')

    // 8. 達大量確認門檻 (>=5) -> 202 pending_approval，僅本人核准後生效
    const bulkOps = Array.from({ length: 5 }, (_, i) => ({
      op: 'create_note',
      payload: { title: `大量筆記 ${i + 1}`, parent: fx.folder.id },
    }))
    const bulkPending = await req(srv.baseUrl, token, 'POST', '/api/v1/batches', {
      mode: 'atomic',
      operations: bulkOps,
    })
    assert.equal(bulkPending.status, 202)
    assert.equal(bulkPending.data.status, 'pending_approval')
    const countBeforeApprove = core.userLoad().items.length
    const approved = core.userApproveBatch(bulkPending.data.batchId)
    assert.equal(approved.batch.status, 'committed')
    assert.equal(core.userLoad().items.length, countBeforeApprove + 5)
  } finally {
    await srv.close()
    core.close()
  }
})

test('A11 獨立核心常駐，REST、MCP 與 CLI 三通道授權投影一致且能力探索吻合', async () => {
  const dataDir = tempDir()
  // 先初始化資料與 Agent
  const bootstrap = new CoreService(dataDir)
  const fx = setupFixture(bootstrap)
  const { token } = bootstrap.userCreateAgent({ name: 'TriChannelBot', role: 'editor' })
  bootstrap.close()

  // 啟動獨立核心 Daemon（模擬桌面視窗已關閉後核心仍運作）
  const daemon = await ensureCoreDaemon(dataDir, { port: 0 })

  try {
    // 1. OpenAPI 3.1 規格可用
    const specRes = await fetch(`${daemon.baseUrl}/api/v1/openapi.json`)
    assert.equal(specRes.status, 200)
    const spec = (await specRes.json()) as { openapi: string; paths: Record<string, unknown> }
    assert.equal(spec.openapi, '3.1.0')
    assert('/capabilities' in spec.paths)

    // 2. REST 讀取 capabilities 與筆記投影
    const restCaps = await req(daemon.baseUrl, token, 'GET', '/api/v1/capabilities')
    const restNote = await req(daemon.baseUrl, token, 'GET', `/api/v1/notes/${fx.note.id}?format=json`)
    assert.equal(restCaps.status, 200)
    assert.equal(restNote.status, 200)

    // 3. CLI 讀取 capabilities 與同一筆記，驗證輸出投影與 REST 一致，並驗證結束碼
    const cliEnv = { ...process.env, EHOME_TOKEN: token, EHOME_DATA_DIR: dataDir }
    const cliCapsRun = spawnSync(process.execPath, [resolve('build/cli.cjs'), 'capabilities', '--json'], {
      env: cliEnv,
      encoding: 'utf8',
    })
    assert.equal(cliCapsRun.status, 0)
    assert.deepEqual(JSON.parse(cliCapsRun.stdout), restCaps.data)

    const cliNoteRun = spawnSync(
      process.execPath,
      [resolve('build/cli.cjs'), 'note', 'read', fx.note.id, '--format', 'json', '--json'],
      { env: cliEnv, encoding: 'utf8' },
    )
    assert.equal(cliNoteRun.status, 0)
    assert.deepEqual(JSON.parse(cliNoteRun.stdout), restNote.data)

    // CLI 授權失敗結束碼應為 3（刪除未授權 -> 403 -> exit 3）
    const cliDeny = spawnSync(
      process.execPath,
      [resolve('build/cli.cjs'), 'note', 'delete', fx.note.id, '--json'],
      { env: cliEnv, encoding: 'utf8' },
    )
    assert.equal(cliDeny.status, 3)

    // CLI 批次待確認結束碼應為 5
    const bulkFile = join(dataDir, 'bulk.json')
    writeFileSync(
      bulkFile,
      JSON.stringify(Array.from({ length: 5 }, (_, i) => ({ op: 'create_note', payload: { title: `CLI ${i}` } }))),
    )
    const cliPending = spawnSync(
      process.execPath,
      [resolve('build/cli.cjs'), 'batch', 'apply', bulkFile, '--mode', 'atomic', '--json'],
      { env: cliEnv, encoding: 'utf8' },
    )
    assert.equal(cliPending.status, 5)

    // 4. MCP stdio 伺服器讀取 capabilities、read_note 與 ehome://notes/{id} 資源
    const mcp = spawn(process.execPath, [resolve('build/mcp.cjs'), '--dir', dataDir], {
      env: cliEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const responses: Array<Record<string, unknown>> = []
    let buf = ''
    const waitCount = (n: number) =>
      new Promise<void>((resolveWait, rejectWait) => {
        const timer = setTimeout(() => rejectWait(new Error('MCP 回應逾時')), 5000)
        const check = () => {
          if (responses.length >= n) {
            clearTimeout(timer)
            resolveWait()
          }
        }
        mcp.stdout.on('data', (chunk) => {
          buf += chunk.toString('utf8')
          let nl: number
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim()
            buf = buf.slice(nl + 1)
            if (line) responses.push(JSON.parse(line))
          }
          check()
        })
        check()
      })

    const sendRpc = (obj: Record<string, unknown>) => mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n')
    sendRpc({ id: 1, method: 'initialize', params: {} })
    sendRpc({ id: 2, method: 'tools/call', params: { name: 'capabilities', arguments: {} } })
    sendRpc({
      id: 3,
      method: 'tools/call',
      params: { name: 'read_note', arguments: { note_id: fx.note.id, format: 'json' } },
    })
    sendRpc({ id: 4, method: 'resources/read', params: { uri: `ehome://notes/${fx.note.id}` } })

    await waitCount(4)
    mcp.kill()

    const byId = new Map(responses.map((r) => [r.id, r]))
    const mcpCapsText = ((byId.get(2)!.result as { content: Array<{ text: string }> }).content[0].text)
    const mcpNoteText = ((byId.get(3)!.result as { content: Array<{ text: string }> }).content[0].text)
    const mcpResText = ((byId.get(4)!.result as { contents: Array<{ text: string }> }).contents[0].text)

    assert.deepEqual(JSON.parse(mcpCapsText), restCaps.data)
    assert.deepEqual(JSON.parse(mcpNoteText), restNote.data)
    assert.deepEqual(JSON.parse(mcpResText), restNote.data)
    assert(!mcpNoteText.includes('SEA-2048'))
    assert(!mcpNoteText.includes('DOOR-9911'))
  } finally {
    await stopCoreDaemon(dataDir)
  }
})
