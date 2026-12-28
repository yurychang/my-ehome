import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ZIP_NAME, applyUpdate, downloadUpdate, findUpdate, isNewer, takeUpdateFailure } from '../src/updater.ts'

const temp = () => mkdtempSync(join(tmpdir(), 'ehome-update-'))
const windows = process.platform === 'win32'

test('版本比較', () => {
  assert.ok(isNewer('v0.10.0', '0.9.9'))
  assert.ok(isNewer('v0.6.0', '0.6.0-beta.1'))
  assert.ok(!isNewer('v0.5.0', '0.5.0'))
  assert.ok(!isNewer('v0.4.9', '0.5.0'))
  assert.ok(!isNewer('nightly', '0.5.0'))
})

test('查詢新版本', async () => {
  const release = (tag: string) => async () =>
    Response.json({
      tag_name: tag,
      assets: [ZIP_NAME, 'SHA256SUMS.txt'].map((name) => ({ name, browser_download_url: 'https://x/' + name })),
    })
  assert.equal((await findUpdate('0.5.0', release('v0.6.0')))?.version, '0.6.0')
  assert.equal(await findUpdate('0.6.0', release('v0.6.0')), null)
  assert.equal(await findUpdate('0.5.0', async () => new Response(null, { status: 404 })), null)
  await assert.rejects(findUpdate('0.5.0', async () => new Response(null, { status: 403 })), /403/)
})

/** 模擬發布檔: ZIP 內含 My EHome 資料夾。 */
function fakeRelease() {
  const root = temp()
  mkdirSync(join(root, 'My EHome', 'resources'), { recursive: true })
  writeFileSync(join(root, 'My EHome', 'My EHome.exe'), 'new exe')
  writeFileSync(join(root, 'My EHome', 'resources', 'app.txt'), 'new app')
  const zipPath = join(root, ZIP_NAME)
  execFileSync(join(process.env.SystemRoot!, 'System32/tar.exe'), ['-a', '-cf', zipPath, '-C', root, 'My EHome'])
  const zip = readFileSync(zipPath)
  const hash = createHash('sha256').update(zip).digest('hex')
  const fetcher = (sum: string) => async (url: string) =>
    url === 'sums' ? new Response(`${sum}  ${ZIP_NAME}\n`) : new Response(zip)
  return { fetcher, hash, release: { version: '9.0.0', zipUrl: 'zip', sumsUrl: 'sums' } }
}

test('下載後驗證 SHA-256 並解壓縮', { skip: !windows }, async () => {
  const { fetcher, hash, release } = fakeRelease()
  await assert.rejects(downloadUpdate(release, temp(), fetcher('0'.repeat(64))), /SHA-256 不符/)
  const source = await downloadUpdate(release, temp(), fetcher(hash))
  assert.equal(readFileSync(join(source, 'resources', 'app.txt'), 'utf8'), 'new app')
})

async function apply(source: string, install: string) {
  const scriptDir = temp()
  const log = join(scriptDir, 'failed.txt')
  const done = join(scriptDir, 'started.txt')
  // 以 cmd 檔代替新版程式，確認覆蓋後有重新啟動
  const exe = join(scriptDir, 'restart.cmd')
  writeFileSync(exe, `@echo off\r\necho ok> "${done}"\r\n`)
  const running = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'])
  await applyUpdate({ source, install, exe, waitFor: [running.pid!], log, scriptDir })
  for (let i = 0; i < 200 && !existsSync(done); i++) await new Promise((r) => setTimeout(r, 100))
  assert.ok(existsSync(done), '未重新啟動')
  assert.notEqual(running.exitCode, null, '未等程序結束就套用')
  return log
}

test('覆蓋安裝資料夾並保留其他檔案', { skip: !windows }, async () => {
  const source = temp(),
    install = join(temp(), '安裝 資料夾')
  mkdirSync(join(source, 'resources'))
  writeFileSync(join(source, 'resources', 'new.txt'), 'new')
  mkdirSync(join(install, 'resources'), { recursive: true })
  writeFileSync(join(install, 'resources', 'old.txt'), 'old')
  writeFileSync(join(install, 'mine.txt'), 'keep')
  // 安裝路徑含中文與空白
  const log = await apply(source, install)
  assert.equal(await takeUpdateFailure(log), undefined)
  assert.ok(existsSync(join(install, 'resources', 'new.txt')))
  assert.ok(!existsSync(join(install, 'resources', 'old.txt')))
  assert.ok(!existsSync(join(install, '.update-backup')))
  assert.equal(readFileSync(join(install, 'mine.txt'), 'utf8'), 'keep')
})
