import { _electron } from 'playwright-core'
import electron from 'electron'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

mkdirSync('.test-data', { recursive: true })
const dir = mkdtempSync(resolve('.test-data/desktop-p3-'))
const syncDir = mkdtempSync(resolve('.test-data/desktop-p3-sync-'))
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
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setBackgroundThrottling(false))
  w.setDefaultTimeout(6000)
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
  await w.locator('.title').fill('東北角同步測試')
  await w.locator('.rich').first().fill('訂房代碼 SEA-2048，測試本機資料夾同步與索引重建。')
  await w.waitForTimeout(450)

  // Open Settings -> 同步 tab -> connect local folder with plaintext acknowledgement
  await action('設定')
  await w.locator('.tabs button', { hasText: '同步' }).click()
  await w.locator('.adminPane .choices button', { hasText: '本機資料夾' }).click()
  await w.locator('.adminPane input[placeholder*="同步資料夾"]').fill(syncDir)
  // Verify plaintext acknowledgement checkbox must be checked
  await w.locator('.warnBox input[type="checkbox"]').check()
  await w.locator('.adminPane button', { hasText: '預覽連接差異' }).click()
  await w.waitForSelector('.tokenBox')
  await clip('p3-sync-preview')

  await w.locator('.tokenBox button', { hasText: '以 ID 合併（預設）' }).click()
  await w.locator('.toast.success', { hasText: '已連接並完成首次同步' }).waitFor()
  assert.equal(existsSync(join(syncDir, 'sync-manifest.json')), true, '同步資料夾應產生 sync-manifest.json')
  await clip('p3-sync-connected')

  // Verify top-bar sync status pill shows 已同步
  await w.keyboard.press('Escape')
  await w.waitForSelector('.syncPill')
  assert.ok((await w.locator('.syncPill').innerText()).includes('已同步'))

  // Switch to Settings -> 匯入匯出 tab -> test Rebuild Index
  await action('設定')
  await w.locator('.tabs button', { hasText: '匯入匯出' }).click()
  const rebuild = w.locator('.adminPane button', { hasText: '重建索引' })
  await rebuild.scrollIntoViewIfNeeded()
  const before = await rebuild.boundingBox()
  await rebuild.click()
  const notice = w.locator('.toast.success', { hasText: '已重建 SQLite' })
  await notice.waitFor()
  assert.deepEqual(await rebuild.boundingBox(), before)
  await notice.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)).then(() => {}))
  const box = await notice.boundingBox()
  const viewport = await w.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  assert.ok(Math.abs(viewport.width - box.x - box.width - 16) < 1)
  assert.ok(Math.abs(viewport.height - box.y - box.height - 16) < 1)
  await clip('p3-exchange')
  await notice.locator('button').click()
  await notice.waitFor({ state: 'hidden' })
  await w.keyboard.press('Escape')

  // External JSON modification test while desktop window is running!
  const rootJson = JSON.parse(readFileSync(join(libDir, 'root.json'), 'utf8'))
  const noteId = rootJson.ids[0]
  const notePath = join(libDir, 'notes', `${noteId}.json`)
  const diskNote = JSON.parse(readFileSync(notePath, 'utf8'))
  diskNote.blocks[0].text = '外部 JSON 寫入後桌面端自動更新成功'
  writeFileSync(notePath, JSON.stringify(diskNote), 'utf8')

  // Wait for watcher + renderer poll (<= 4s) to pick up external edit
  await w.waitForFunction(
    () => (document.querySelector('.rich')?.textContent || '').includes('外部 JSON 寫入後桌面端自動更新成功'),
    { timeout: 7000 },
  )

  await shutdown()
  console.log('Phase 3 桌面 UI、本機資料夾同步預覽與連接、同步狀態列、匯入匯出與索引重建、外部 JSON 自動更新驗證全部通過')
} catch (e) {
  if (w && !w.isClosed()) await clip('p3-failed').catch(() => {})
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
