import { _electron } from 'playwright-core'
import electron from 'electron'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

mkdirSync('.test-data', { recursive: true })
const dir = mkdtempSync(resolve('.test-data/desktop-p2-'))
const libDir = join(dir, 'Library')
let app, w

const launch = async () => {
  app = await _electron.launch({
    executablePath: process.env.PACKAGED ? resolve('release/My EHome/My EHome.exe') : electron,
    args: process.env.PACKAGED ? [] : ['.'],
    env: { ...process.env, EHOME_TEST_DIR: dir, EHOME_KEEP_DAEMON: '1' },
    timeout: 18000,
  })
  w = await app.firstWindow({ timeout: 12000 })
  w.setDefaultTimeout(5000)
  w.on('pageerror', (e) => console.error(e.message))
  await w.waitForSelector('.title')
}

const action = (s) => w.getByRole('button', { name: s, exact: true }).first().click()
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
  await w.locator('.title').fill('東北角散步')
  await w.locator('.rich').first().fill('訂房代碼 SEA-2048，中午入住。')
  await w.waitForTimeout(400)

  // Select "SEA-2048" in the first .rich editor and mark private via floating toolbar
  await w.evaluate(() => {
    const rich = document.querySelector('.rich')
    const node = rich.firstChild
    const text = node.textContent
    const start = text.indexOf('SEA-2048')
    const r = document.createRange()
    r.setStart(node, start)
    r.setEnd(node, start + 'SEA-2048'.length)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(r)
    rich.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  })
  await w.waitForSelector('.formatting')
  await w.locator('.formatting button', { hasText: '設為私密' }).click()
  assert.equal(await w.locator('mark[data-private]').count(), 1)

  // Enable Privacy Mode and verify UI masking & masked search snippet
  await w.getByRole('button', { name: '隱私模式' }).click()
  assert.equal(await w.locator('.blocks.privacy-mode').count(), 1)
  await w.keyboard.press('Control+k')
  await w.locator('.dialog input').fill('SEA-2048')
  await w.waitForSelector('.results button')
  const searchText = await w.locator('.results button').first().innerText()
  assert(searchText.includes('私密內容已遮蔽'), '隱私模式搜尋摘要應遮蔽')
  assert(!searchText.includes('SEA-2048'), '隱私模式搜尋摘要不應顯示原文')
  await clip('p2-privacy')
  await w.keyboard.press('Escape')

  // Turn off Privacy Mode, open Info panel, check Version History & lock note
  await w.getByRole('button', { name: '隱私模式' }).click()
  await action('筆記資訊')
  await w.waitForSelector('.revItem')
  assert((await w.locator('.revItem').count()) >= 1)
  await action('鎖定筆記')
  assert.equal(await w.locator('.pill', { hasText: '已鎖定' }).count(), 1)
  await clip('p2-info')

  // Open Settings -> Agent 權限 -> create Agent and capture one-time token
  await action('設定')
  await w.locator('.tabs button', { hasText: 'Agent 權限' }).click()
  await w.locator('.agentForm input:not([type=checkbox])').fill('SmokeBot')
  await w.locator('.agentForm button.primary').click()
  await w.waitForSelector('.tokenBox code')
  const token = (await w.locator('.tokenBox code').innerText()).trim()
  assert(token.startsWith('ehome_'))
  await clip('p2-agents')

  // Check API 服務 tab shows running
  await w.locator('.tabs button', { hasText: 'API 服務' }).click()
  assert(await w.locator('.adminPane', { hasText: '運行中' }).isVisible())
  await w.keyboard.press('Escape')

  // Close desktop window while core daemon remains alive (A11)
  await shutdown()

  const state = JSON.parse(readFileSync(join(libDir, '.local', 'core.json'), 'utf8'))
  const searchRes = await fetch(`${state.baseUrl}/api/v1/search`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query: '東北角' }),
  })
  assert.equal(searchRes.status, 200)
  const searchData = await searchRes.json()
  assert.equal(searchData.total, 1)
  const noteId = searchData.items[0].noteId

  // Verify Agent cannot see SEA-2048 after desktop window closed
  const noteRes = await fetch(`${state.baseUrl}/api/v1/notes/${noteId}?format=json`, {
    headers: { authorization: `Bearer ${token}` },
  })
  assert.equal(noteRes.status, 200)
  const noteText = await noteRes.text()
  assert(!noteText.includes('SEA-2048'), '關閉視窗後核心仍須遮蔽私密原文')
  assert(noteText.includes('[PRIVATE:p'), '關閉視窗後核心應回傳私密佔位符')

  // Verify Agent cannot modify locked note
  const lockEdit = await fetch(`${state.baseUrl}/api/v1/notes/${noteId}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: '企圖改寫鎖定筆記' }),
  })
  assert.equal(lockEdit.status, 403)

  console.log('Phase 2 桌面 UI、行內私密、隱私模式遮蔽、版本歷史、鎖定、Agent 建立與關閉視窗後常駐核心驗證全部通過')
} catch (e) {
  if (w && !w.isClosed()) await clip('p2-failed').catch(() => {})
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
