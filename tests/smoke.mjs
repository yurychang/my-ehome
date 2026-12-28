import { _electron } from 'playwright-core'
import electron from 'electron'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
mkdirSync('.test-data', { recursive: true })
const dir = mkdtempSync(resolve('.test-data/desktop-'))
let app, w
const launch = async () => {
  app = await _electron.launch({
    executablePath: process.env.PACKAGED ? resolve('release/My EHome/My EHome.exe') : electron,
    args: process.env.PACKAGED ? [] : ['.'],
    env: { ...process.env, EHOME_TEST_DIR: dir },
    timeout: 18000,
  })
  w = await app.firstWindow({ timeout: 12000 })
  w.setDefaultTimeout(4000)
  w.on('pageerror', (e) => console.error(e.message))
  w.on('console', (m) => {
    if (m.type() === 'error') console.log(m.text())
  })
  await w.waitForSelector('.title')
}
const click = (s) => w.locator(s).first().click()
const action = (s) => w.getByRole('button', { name: s, exact: true }).first().click()
const press = (s) => w.keyboard.press(s)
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
  const exited = app.waitForEvent('close', { timeout: 9000 })
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].close()
  })
  await exited
  app = undefined
}
try {
  await launch()
  await clip('empty')
  for (const selector of ['.templateNav', 'nav .sec']) {
    const row = w.locator(selector).first()
    await row.locator('button').first().hover()
    await w.waitForFunction(s => getComputedStyle(document.querySelector(s)).backgroundColor !== 'rgba(0, 0, 0, 0)', selector)
    assert.equal(await row.locator('button').first().evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)')
  }
  await w.locator('.title').fill('東北角散步')
  await w
    .locator('.rich')
    .first()
    .fill('週六早上從福隆出發，沿著海岸線騎到石城。回程在燈塔旁的草坡上坐一會兒。')
  await action('加入標籤')
  await w.locator('form input').fill('旅行')
  await press('Enter')
  await press('Escape')
  await action('新增區塊')
  await action('標題 2')
  await w.locator('.h2 .rich').fill('出發前')
  await action('新增區塊')
  await action('勾選框')
  await w.locator('.check .rich').fill('整理相機包')
  await press('End')
  await press('Enter')
  await press('Tab')
  await w.keyboard.insertText('充飽備用電池')
  await press('Enter')
  await w.keyboard.insertText('帶上底片')
  await w.locator('.check input').nth(1).click()
  assert(
    await w
      .locator('.check input')
      .first()
      .evaluate((e) => e.indeterminate),
  )
  await action('加入最愛')
  await clip('desk')
  await action('設定')
  await clip('settings')
  await w.locator('input[type=color]').fill('#915234')
  assert.equal(
    await w.locator('.app').evaluate((e) => e.style.getPropertyValue('--accent')),
    '#915234',
  )
  await action('玫瑰')
  await action('深色')
  await press('Escape')
  await clip('night')
  await press('Control+k')
  await w.locator('.dialog input').fill('草坡')
  await w.locator('.results button').first().click()
  await shutdown()
  await launch()
  assert.equal(await w.locator('.title').inputValue(), '東北角散步')
  assert.equal(await w.locator('.check').count(), 3)
  assert.equal(await w.locator('.app.dark').count(), 1)
  assert.equal(
    await w.locator('.app').evaluate((e) => e.style.getPropertyValue('--accent')),
    '#b5495c',
  )
  await action('筆記選單')
  await action('移至垃圾桶')
  await action('垃圾桶')
  await click('.deleted button')
  assert.equal(await w.locator('.title').inputValue(), '東北角散步')
  await action('在根目錄新增')
  await action('新增筆記')
  await w.locator('.title').fill('旅程紀錄')
  await action('新增區塊')
  await action('筆記連結')
  await click('.options button')
  await w.locator('main input[type=file]').setInputFiles(resolve('.test-data/desk.png'))
  await w.waitForFunction(() => document.querySelector('figure img')?.naturalWidth > 0)
  await action('新增區塊')
  await action('表格')
  await w.locator('td input').first().fill('福隆')
  await action('在根目錄新增')
  await action('新增資料夾')
  await w.locator('form input').fill('生活')
  await press('Enter')
  const selectedTreeRows = w.locator('nav .node.active .grow')
  assert.deepEqual(await selectedTreeRows.allTextContents(), ['旅程紀錄'])
  assert.equal(await w.locator('.title').inputValue(), '旅程紀錄')
  const editorWidth = await w.locator('main').evaluate(el => el.clientWidth)
  assert.equal(await w.locator('nav .node:has(.folderIcon) > button[aria-expanded]').count(), 1)
  assert.equal(await w.locator('nav .grow:first-child[title="生活"]').count(), 1)
  await click('nav .grow:has-text("生活")')
  assert.equal(await w.locator('.listing').count(), 0)
  await action('生活 的選單')
  await w.locator('.noteMenu button', { hasText: '摘要列表' }).click()
  await action('資料夾選單')
  const options = await w.locator('.noteMenu button').allTextContents()
  for (const label of ['重新命名', '置頂', '設為私密', '移至垃圾桶']) assert.ok(options.includes(label))
  await press('Escape')
  await action('返回筆記樹')
  await action('摘要列表')
  assert.equal(await w.locator('aside .listing').count(), 1)
  assert.equal(await w.locator('main').evaluate(el => el.clientWidth), editorWidth)
  await action('返回筆記樹')
  assert.deepEqual(await selectedTreeRows.allTextContents(), ['旅程紀錄'])
  await action('筆記選單')
  await action('移動')
  await click('.results button:has-text("生活")')
  const nestedNote = w.locator('nav .nested .grow[title="旅程紀錄"]')
  await nestedNote.waitFor()
  await action('筆記選單')
  assert.equal(await w.locator('.noteMenu button', { hasText: '前往' }).count(), 0)
  await press('Escape')
  await click('nav .grow:has-text("生活")')
  await nestedNote.waitFor({ state: 'hidden' })
  await click('nav .grow:has-text("生活")')
  await nestedNote.waitFor()
  await action('切換側邊欄')
  assert.equal(await w.locator('aside').count(), 0)
  await action('切換側邊欄')
  await nestedNote.waitFor()
  assert.equal(await w.locator('.brand').evaluate(el => el.offsetHeight), await w.locator('.work > header').evaluate(el => el.offsetHeight))
  await w.waitForTimeout(1050)
  await clip('sidebar-tree')
  await action('筆記選單')
  await action('新增子頁面')
  await w.locator('.title').fill('火車時刻')
  await press('Control+k')
  await w.locator('.dialog input').fill('desk.png')
  await click('.results button')
  assert.equal(await w.locator('.title').inputValue(), '旅程紀錄')
  await shutdown()
  await launch()
  await w.waitForFunction(() => document.querySelector('figure img')?.naturalWidth > 0)
  assert.equal(await w.locator('td input').first().inputValue(), '福隆')
  await click('.reference')
  assert.equal(await w.locator('.title').inputValue(), '東北角散步')
  const dimensions = await w.evaluate(() => {
    const nav = [...document.querySelectorAll('nav .sec, footer button')].map((e) => [
      e.textContent,
      e.getBoundingClientRect().left,
    ])
    return [
      document.querySelector('.brand').offsetHeight,
      document.querySelector('.search').offsetHeight,
      nav,
    ]
  })
  console.log('品牌列、搜尋列與標籤和垃圾桶位置', dimensions)
  assert.equal(new Set(dimensions[2].map(([, left]) => left)).size, 1)
  console.log(
    '視窗重開、主色與主題、搜尋、巢狀勾選、標籤、回收還原、附件、資料夾、子頁面與表格通過',
  )
  await shutdown()
} catch (e) {
  if (w && !w.isClosed()) {
    await clip('failed').catch(() => {})
    console.log(
      await w
        .locator('body')
        .innerText()
        .catch(() => ''),
    )
  }
  throw e
} finally {
  if (app) await app.close().catch(() => {})
}
