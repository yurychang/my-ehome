import { _electron } from 'playwright-core'
import electron from 'electron'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

mkdirSync('.test-data', { recursive: true })
const dir = mkdtempSync(resolve('.test-data/desktop-files-'))
const libDir = join(dir, 'Library')
const src = join(dir, 'src')
mkdirSync(src)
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
  w.on('console', (m) => m.type() === 'error' && console.error(m.text()))
  await w.waitForSelector('.title')
}
const clip = async (name) => {
  await w.waitForTimeout(500)
  // 隱藏視窗的第一次擷取可能是上一個畫面
  const png = await app.evaluate(async ({ BrowserWindow }) => {
    const { webContents } = BrowserWindow.getAllWindows()[0]
    await webContents.capturePage()
    await new Promise((r) => setTimeout(r, 200))
    return (await webContents.capturePage()).toPNG()
  })
  writeFileSync(`.test-data/${name}.png`, png)
}
const root = () => JSON.parse(readFileSync(join(libDir, 'root.json'), 'utf8'))
const items = () => root().ids.map((id) => JSON.parse(readFileSync(join(libDir, 'notes', id + '.json'), 'utf8')))
const until = async (check, what) => {
  for (let i = 0; i < 60; i++) {
    try {
      if (check()) return
    } catch {}
    await w.waitForTimeout(100)
  }
  throw Error('等待逾時: ' + what)
}
const node = (name) => w.locator('.node', { hasText: name }).first()
const menu = async (name, action) => {
  await node(name).click({ button: 'right' })
  await w.locator('.noteMenu button', { hasText: action }).click()
}
/** 模擬從檔案總管拖入。 */
const drop = (target, files) =>
  target.evaluate((el, list) => {
    const dt = new DataTransfer()
    for (const [name, bytes] of list) dt.items.add(new File([new Uint8Array(bytes)], name))
    for (const type of ['dragenter', 'dragover', 'drop'])
      el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }))
  }, files.map(([name, data]) => [name, [...data]]))

// 可正常顯示的最小 PDF，與一秒的 WAV
const pdf = (text) => {
  const body = `BT /F1 36 Tf 40 700 Td (${text}) Tj ET`
  const objs = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${body.length}>>stream\n${body}\nendstream`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
  ]
  let out = '%PDF-1.4\n'
  const at = objs.map((o, i) => {
    const pos = out.length
    out += `${i + 1} 0 obj${o}endobj\n`
    return pos
  })
  const xref = out.length
  out += `xref\n0 6\n0000000000 65535 f \n${at.map((n) => String(n).padStart(10, '0') + ' 00000 n \n').join('')}`
  return Buffer.from(out + `trailer<</Size 6/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`)
}
const wav = Buffer.alloc(44 + 16000)
wav.write('RIFF', 0)
wav.writeUInt32LE(36 + 16000, 4)
wav.write('WAVEfmt ', 8)
wav.writeUInt32LE(16, 16)
wav.writeUInt16LE(1, 20)
wav.writeUInt16LE(1, 22)
wav.writeUInt32LE(8000, 24)
wav.writeUInt32LE(16000, 28)
wav.writeUInt16LE(2, 32)
wav.writeUInt16LE(16, 34)
wav.write('data', 36)
wav.writeUInt32LE(16000, 40)
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAHklEQVR42mP8z4ADMLFIwwCjGoYajGoYajCqAVcGAD4fA/9q6r1BAAAAAElFTkSuQmCC',
  'base64',
)

try {
  await launch()
  await w.locator('.title').fill('東北角散步')
  await w.locator('.rich').first().fill('行程')
  await w.locator('button[title="在根目錄新增"]').click()
  await w.locator('.createMenu button', { hasText: '新增資料夾' }).click()
  await w.locator('.dialog input').fill('旅行')
  await w.locator('.dialog button.primary').click()

  // 放入: 選單、拖到資料夾、拖到空白處、重複略過
  writeFileSync(join(src, '機票.pdf'), pdf('TICKET V1'))
  writeFileSync(join(src, '腳本.ps1'), 'exit')
  await node('旅行').hover()
  await w.locator('.createChild').click()
  const chooser = w.waitForEvent('filechooser')
  await w.locator('.createMenu button', { hasText: '放入檔案' }).click()
  await (await chooser).setFiles([join(src, '機票.pdf'), join(src, '腳本.ps1')])
  await node('機票.pdf').waitFor()
  await drop(node('旅行'), [['海岸.png', png], ['機票副本.pdf', pdf('TICKET V1')]])
  await node('海岸.png').waitFor()
  await w.locator('.toast', { hasText: '已略過: 機票副本.pdf' }).waitFor()
  await drop(w.locator('nav[aria-label="筆記樹"]'), [['潮聲.wav', wav]])
  await node('潮聲.wav').waitFor()
  await until(() => items().filter((n) => n.file).length === 4, '四個檔案存檔')
  const folder = items().find((n) => n.folder)
  assert.equal(items().find((n) => n.title === '海岸.png').parent, folder.id)
  assert.equal(items().find((n) => n.title === '潮聲.wav').parent, '')

  // 預覽
  await node('海岸.png').click()
  await w.waitForFunction(() => document.querySelector('img.filePreview')?.naturalWidth === 16)
  await node('潮聲.wav').click()
  await w.waitForFunction(() => Math.round(document.querySelector('.fileView audio')?.duration) === 1)
  await w.evaluate(async () => {
    const a = document.querySelector('.fileView audio')
    a.currentTime = 0.6
    await new Promise((r) => (a.onseeked = r))
  })
  await node('腳本.ps1').click()
  assert.equal(await w.locator('.fileActions button', { hasText: '用預設程式開啟' }).isDisabled(), true)
  await node('機票.pdf').click()
  await w.waitForSelector('.fileView iframe')
  await w.locator('.fileDescription').fill('去程機票')
  await w.waitForTimeout(1500)
  await clip('files-pdf')

  // 用預設程式開啟唯讀副本
  await app.evaluate(({ shell }) => {
    globalThis.opened = ''
    shell.openPath = async (p) => ((globalThis.opened = p), '')
  })
  await w.locator('.fileActions button', { hasText: '用預設程式開啟' }).click()
  let opened = ''
  for (let i = 0; i < 40 && !opened; i++) {
    opened = await app.evaluate(() => globalThis.opened)
    await w.waitForTimeout(50)
  }
  assert.match(opened, /機票\.pdf$/)
  assert.throws(() => writeFileSync(opened, 'x'), '副本應為唯讀')

  // 從樹拖進筆記 = 嵌入
  await node('東北角散步').click()
  await w.waitForSelector('.rich')
  // 隱藏視窗中有 PDF 預覽時，每次拖曳會多等數秒
  await node('機票.pdf').dragTo(w.locator('main .addBlock'), { timeout: 20000 })
  await w.waitForSelector('.embedCard iframe')
  await until(() => items().some((n) => n.blocks.some((b) => b.type === 'embed' && b.targetFile)), '嵌入存檔')
  await w.waitForTimeout(1200)
  await clip('files-embed')

  // 分割檢視中仍可嵌入
  await w.locator('button[title="左右分割檢視"]').click()
  await node('海岸.png').dragTo(w.locator('main .addBlock'), { timeout: 20000 })
  await w.waitForSelector('main .embedCard img')
  await w.locator('button[title="關閉分割視窗"]').click()

  // 取代內容: 名稱、說明與嵌入保留
  writeFileSync(join(src, '新版.pdf'), pdf('TICKET V2'))
  const again = w.waitForEvent('filechooser')
  await menu('機票.pdf', '取代內容')
  await (await again).setFiles(join(src, '新版.pdf'))
  await w.locator('.toast', { hasText: '已取代檔案內容' }).waitFor()
  await until(() => items().find((n) => n.title === '機票.pdf').file.name === '新版.pdf', '取代存檔')
  const ticket = items().find((n) => n.title === '機票.pdf')
  assert.equal(ticket.description, '去程機票')
  await w.waitForFunction((h) => document.querySelector('.embedCard iframe')?.src.includes(h), ticket.file.hash)

  // 歷史: 刪除舊版原檔
  await node('機票.pdf').click()
  await w.locator('button[title="筆記資訊"]').click()
  await w.waitForSelector('.revItem button[title="刪除此舊版的原檔"]')
  await clip('files-history')
  const before = readdirSync(join(libDir, 'assets')).length
  w.once('dialog', (d) => d.accept())
  await w.locator('button[title="刪除此舊版的原檔"]').first().click()
  await until(() => readdirSync(join(libDir, 'assets')).length === before - 1, '舊版原檔清理')
  await w.locator('.revItem', { hasText: '原檔已刪除' }).first().waitFor()

  // 垃圾桶與永久刪除
  await menu('機票.pdf', '移至垃圾桶')
  await node('東北角散步').click()
  await w.locator('.embedCard', { hasText: '檔案在垃圾桶' }).waitFor()
  await w.locator('.embedCard button', { hasText: '還原' }).click()
  await w.waitForSelector('.embedCard iframe')
  await menu('機票.pdf', '移至垃圾桶')
  await w.locator('button[aria-label="垃圾桶"]').click()
  await w.locator('.deleted button[title="永久刪除"]').click()
  await w.locator('.purgeList li', { hasText: '東北角散步' }).waitFor()
  await clip('files-purge')
  await w.locator('.dialogActions .danger').click()
  await until(() => !existsSync(join(libDir, 'assets', ticket.file.hash)), '原檔清理')
  await w.locator('.embedCard', { hasText: '檔案已刪除' }).waitFor()

  // 附件另存為檔案
  await w.locator('button[title="返回筆記樹"]').click()
  await drop(w.locator('main .addBlock'), [['筆記附件.txt', Buffer.from('附件')]])
  const attached = w.locator('.block.file')
  await attached.waitFor()
  await attached.hover()
  await attached.locator('button[title="區塊操作，拖曳排序"]').click()
  await w.locator('.options button', { hasText: '另存為檔案' }).click()
  await node('筆記附件.txt').waitFor()
  assert.equal(await attached.count(), 1)
  await clip('files-tree')

  // 匯出 ZIP 後再匯入。缺少的原檔要列出來
  const zip = join(dir, 'out.zip')
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, zip)
  const lost = items().find((n) => n.file && !n.deletedAt)
  rmSync(join(libDir, 'assets', lost.file.hash))
  await w.locator('button.wide', { hasText: '設定' }).click()
  await w.locator('.wideDialog button', { hasText: '匯入匯出' }).click()
  await w.locator('button', { hasText: '匯出 ZIP' }).click()
  await w.locator('#export-missing li', { hasText: lost.file.name }).waitFor()
  assert.ok(existsSync(zip))
  await w.locator('button', { hasText: '選擇檔案並預覽' }).click()
  await w.locator('.tokenBox', { hasText: '遺失引用' }).waitFor()
  await clip('files-exchange')
  const files = items().filter((n) => n.file).length
  await w.locator('.tokenBox button', { hasText: '確認匯入' }).click()
  await until(() => items().filter((n) => n.file).length > files, '匯入檔案')
  console.log('獨立檔案: 放入、預覽、開啟、嵌入、取代、歷史、垃圾桶、附件轉存與匯出匯入驗證全部通過')
} catch (e) {
  if (app) await clip('files-failure').catch(() => {})
  throw e
} finally {
  await app?.close().catch(() => {})
}
