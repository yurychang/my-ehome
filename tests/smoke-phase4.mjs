import { _electron } from 'playwright-core'
import electron from 'electron'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

mkdirSync('.test-data', { recursive: true })
const dir = mkdtempSync(resolve('.test-data/desktop-p4-'))
const libDir = join(dir, 'Library')
let app, w

const launch = async () => {
  app = await _electron.launch({
    executablePath: process.env.PACKAGED ? resolve('release/My EHome/My EHome.exe') : electron,
    args: process.env.PACKAGED ? [] : ['.'],
    env: { ...process.env, EHOME_TEST_DIR: dir },
    timeout: 18000,
  })
  w = await app.firstWindow({ timeout: 12000 })
  w.setDefaultTimeout(6000)
  w.on('pageerror', (e) => console.error(e.message))
  await w.waitForSelector('.title')
}

const clip = async (name) => {
  await w.waitForTimeout(440)
  writeFileSync(
    '.test-data/' + name + '.png',
    await app.evaluate(async ({ BrowserWindow }) =>
      (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG(),
    ),
  )
}
const shutdown = async () => {
  const winClosed = w.waitForEvent('close', { timeout: 9000 })
  const procExited = new Promise((res) => {
    const proc = app.process()
    if (proc.exitCode !== null) res(proc.exitCode)
    else proc.once('exit', (code) => res(code))
  })
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].close()
  })
  await winClosed
  await Promise.race([procExited, new Promise((r) => setTimeout(r, 4000))])
  app = undefined
}

try {
  await launch()

  // 1. Source note with text & Page Personalization (icon, cover, toc)
  await w.locator('.title').fill('來源筆記')
  await w.locator('.rich').first().fill('初始來源內容')
  const writingPositions = () => w.evaluate(() =>
    ['main .title', 'main .rich'].map(selector => {
      const { x, y } = document.querySelector(selector).getBoundingClientRect()
      return [x, y]
    }),
  )
  const originalPositions = await writingPositions()
  await w.locator('button', { hasText: '頁面樣式' }).click()
  assert.deepEqual(await writingPositions(), originalPositions)
  await w.locator('.pageStyleBar button', { hasText: '加入圖示' }).click()
  await w.locator('.pageStyleBar button', { hasText: '加入封面' }).click()
  await w.waitForSelector('.pageCover')
  await w.waitForSelector('.pageIcon')
  assert.deepEqual(await writingPositions(), originalPositions)
  await w.locator('.coverChoice').nth(1).click()
  assert.deepEqual(await writingPositions(), originalPositions)
  await w.locator('.pageStyleBar button', { hasText: '移除封面' }).click()
  assert.deepEqual(await writingPositions(), originalPositions)
  await w.locator('.pageStyleBar button', { hasText: '加入封面' }).click()
  await w.keyboard.press('Escape')
  assert.deepEqual(await writingPositions(), originalPositions)

  // 2. Quick Note draft persistence test (A18): type -> temp close -> reopen -> still there -> Ctrl+Enter commit
  await w.locator('header button[title*="快速記事"]').click()
  await w.waitForSelector('textarea[aria-label="快速記事內容"]')
  await w.locator('input[aria-label="快速記事標題"]').fill('快速草稿筆記')
  await w.locator('textarea[aria-label="快速記事內容"]').fill('草稿不會因為關閉而遺失')
  await w.locator('.dialog button', { hasText: '暫存並關閉' }).click()
  await w.waitForTimeout(250)

  // Reopen Quick Note -> draft MUST still be present!
  await w.locator('header button[title*="快速記事"]').click()
  await w.waitForSelector('textarea[aria-label="快速記事內容"]')
  assert.equal(
    await w.locator('textarea[aria-label="快速記事內容"]').inputValue(),
    '草稿不會因為關閉而遺失',
    '快速記事關閉後重開應完整保留草稿',
  )
  await clip('p4-quick')
  await w.locator('textarea[aria-label="快速記事內容"]').press('Control+Enter')
  await w.waitForTimeout(450)
  assert.equal(await w.locator('.title').inputValue(), '快速草稿筆記')

  // 3. Insert synced Embed of '來源筆記' inside current note & open Split View (A18)!
  await w.locator('.addBlock').click()
  await w.locator('.options input').fill('同步嵌入')
  await w.locator('.options button', { hasText: '同步嵌入' }).click()
  await w.locator('.options button', { hasText: '來源筆記' }).click()
  await w.waitForSelector('.embedCard')
  assert.ok((await w.locator('.embedCard').innerText()).includes('初始來源內容'))

  // Open Split View -> right pane shows 來源筆記; edit right pane & watch left embed update live!
  await w.locator('header button[title*="左右分割"]').click()
  await w.waitForSelector('.splitPane')
  const rightRich = w.locator('.splitPane .rich').first()
  await rightRich.fill('分割視窗即時更新後的來源內容')
  await w.waitForTimeout(350)
  assert.ok(
    (await w.locator('main .embedCard').innerText()).includes('分割視窗即時更新後的來源內容'),
    '分割視窗修改來源後同步嵌入應即時跟隨更新',
  )
  await clip('p4-split-embed')

  // Convert embed to independent copy & verify subsequent source edit does NOT change independent copy
  await w.locator('main .embedCard button', { hasText: '轉獨立副本' }).click()
  await w.waitForTimeout(250)
  await rightRich.fill('來源再次變更不影響副本')
  await w.waitForTimeout(350)
  const mainText = await w.locator('main').innerText()
  assert.ok(mainText.includes('分割視窗即時更新後的來源內容'), '獨立副本應保留複製當時的內容')
  assert.equal(mainText.includes('來源再次變更不影響副本'), false, '獨立副本不應隨來源再次變動')

  // 4. Compound Search dialog (AND/OR/NOT + Saved Search)
  await w.keyboard.press('Control+k')
  await w.locator('.dialog button[title="複合條件篩選"]').click()
  await w.locator('.dialog input[placeholder*="搜尋正文"]').fill('來源 AND NOT 絕對不存在')
  await w.waitForSelector('.results button')
  assert.ok((await w.locator('.results button').count()) >= 1)
  await clip('p4-search')
  await w.keyboard.press('Escape')

  // 分頁和最近開啟都應保留新增前的筆記，並可用鍵盤切換。
  await w.locator('button[title="關閉分割視窗"]').click()
  await w.keyboard.press('Control+n')
  await w.locator('.title').fill('分頁測試')
  await w.keyboard.press('Control+k')
  await w.locator('#searchResults button').nth(1).waitFor()
  await w.keyboard.press('ArrowDown')
  await w.keyboard.press('Enter')
  assert.equal(await w.locator('.title').inputValue(), '快速草稿筆記')
  await w.locator('.tabChip.active .tabClose').click()
  assert.equal(await w.locator('.title').inputValue(), '分頁測試')
  // 關到只剩一個分頁時，分頁列仍要顯示目前筆記。
  while ((await w.locator('.tabChip').count()) > 1) await w.locator('.tabChip:not(.active) .tabClose').first().click()
  assert.equal(await w.locator('.tabChip').count(), 1)
  await w.locator('.tabChip.active', { hasText: '分頁測試' }).waitFor()
  await clip('p4-single-tab')
  // 最後一個分頁也能關閉，之後可重新開啟筆記。
  await w.locator('.tabClose').click()
  await w.locator('.work > .empty').waitFor()
  assert.equal(await w.locator('.tabChip').count(), 0)
  await clip('p4-no-tab')
  await w.locator('nav .grow[title="分頁測試"]').click()
  await w.locator('.tabChip.active', { hasText: '分頁測試' }).waitFor()

  // 不需先建立一篇來源筆記即可新增範本。修改後仍是同一份範本。
  await w.locator('button[title="新增範本"]').click()
  await w.locator('.templateName').fill('讀書摘要')
  await w.locator('.templateEditor .rich').first().fill('閱讀重點')
  await w.locator('.saveTemplate').click()
  await w.locator('.editTemplate').first().click()
  await w.locator('.templateName').fill('讀書筆記')
  await w.locator('.templateEditor .rich').first().fill('本週閱讀重點')
  await clip('p4-template')
  await w.keyboard.press('Control+s')
  await w.locator('.editTemplate', { hasText: '讀書筆記' }).waitFor()
  assert.equal(await w.locator('.editTemplate').count(), 1)
  await w.locator('.templateRow button', { hasText: '建立新筆記' }).click()
  await w.locator('.templateList').waitFor({ state: 'hidden' })
  assert.equal(await w.locator('main .title').inputValue(), '讀書筆記')
  assert.equal(await w.locator('main .rich').first().innerText(), '本週閱讀重點')

  await w.locator('button[title*="左右分割"]').click()
  const secondary = w.locator('.splitPaneHead')
  const leftHeader = await w.locator('.mainPaneHead').boundingBox()
  const rightHeader = await secondary.boundingBox()
  assert.equal(leftHeader.y, rightHeader.y)
  assert.equal(leftHeader.height, rightHeader.height)
  assert.equal(rightHeader.x, (await w.locator('.splitPane').boundingBox()).x)
  await w.locator('.mainPaneHead .tabLabel', { hasText: '分頁測試' }).dragTo(w.locator('.splitPane'), { force: true, timeout: 15000 })
  await secondary.locator('.tabChip.active', { hasText: '分頁測試' }).waitFor()
  assert.equal(await w.locator('main .title').inputValue(), '讀書筆記')
  await w.locator('nav .grow[title="快速草稿筆記"]').dragTo(w.locator('.splitPane'), { force: true, timeout: 15000 })
  await secondary.locator('.tabChip.active', { hasText: '快速草稿筆記' }).waitFor()
  // 視窗較窄時只顯示部分分頁，其餘用箭頭切換。
  const hiddenTab = secondary.locator('.tabLabel', { hasText: '分頁測試' })
  for (let i = 0; i < 8 && !(await hiddenTab.count()); i++) await secondary.locator('button[title="上一個分割分頁"]').click()
  await hiddenTab.click()
  await secondary.locator('.tabChip.active', { hasText: '分頁測試' }).waitFor()
  await w.waitForTimeout(1050)
  await clip('p4-tabs')
  await secondary.locator('.tabChip.active .tabClose').click()
  assert.equal(await w.locator('.splitPane .title').inputValue(), '快速草稿筆記')
  assert.equal(await w.locator('main .title').inputValue(), '讀書筆記')

  // 分割區關掉最後一個分頁即結束分割。
  const closeAll = async (pane) => {
    for (let i = 0; i < 8 && (await w.locator('.splitPane').count()); i++) await pane.locator('.tabChip.active .tabClose').click()
  }
  await closeAll(secondary)
  await w.locator('.splitPane').waitFor({ state: 'detached' })
  assert.equal(await w.locator('main .title').inputValue(), '讀書筆記')

  // 主區關掉最後一個分頁時，分割區的筆記接手。
  await w.locator('button[title*="左右分割"]').click()
  const splitTitle = await w.locator('.splitPane .title').inputValue()
  await closeAll(w.locator('.mainPaneHead'))
  await w.locator('.splitPane').waitFor({ state: 'detached' })
  assert.equal(await w.locator('main .title').inputValue(), splitTitle)
  assert.equal(await w.locator('.tabChip').count(), 1)

  await shutdown()
  console.log('Phase 4 桌面 UI、快速記事草稿保留、頁面封面圖示、左右分割同步嵌入與獨立副本、複合搜尋驗證全部通過')
} catch (e) {
  if (w && !w.isClosed()) await clip('p4-failed').catch(() => {})
  throw e
} finally {
  if (app) {
    try {
      app.process().kill()
    } catch {}
  }
  const statePath = join(libDir, '.local', 'core.json')
  if (existsSync(statePath)) {
    try {
      const s = JSON.parse(readFileSync(statePath, 'utf8'))
      await fetch(`${s.baseUrl}/internal/shutdown`, {
        method: 'POST',
        headers: { 'x-ehome-internal': s.internalSecret },
      }).catch(() => {})
    } catch {}
  }
}
