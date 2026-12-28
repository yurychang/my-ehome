// 版本更新: 查詢 GitHub Releases、下載並驗證 ZIP，程式結束後由 PowerShell 覆蓋安裝資料夾。
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

export const RELEASE_API = 'https://api.github.com/repos/yurychang/my-ehome/releases/latest'
export const ZIP_NAME = 'My-EHome-win-x64.zip'
const SUMS_NAME = 'SHA256SUMS.txt'

export type Release = { version: string; zipUrl: string; sumsUrl: string }
type Fetch = (url: string, init?: RequestInit) => Promise<Response>

export function isNewer(candidate: string, current: string): boolean {
  const parse = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(v)
  const a = parse(candidate),
    b = parse(current)
  if (!a || !b) return false
  for (let i = 1; i <= 3; i++) if (a[i] !== b[i]) return Number(a[i]) > Number(b[i])
  // 核心版號相同時，正式版比預先發布版新
  return !a[4] && !!b[4]
}

/** 回傳比 current 新的正式版本。預先發布版不在 releases/latest 內。 */
export async function findUpdate(current: string, fetcher: Fetch, api = RELEASE_API): Promise<Release | null> {
  const res = await fetcher(api, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'My-EHome' },
    signal: AbortSignal.timeout(15_000),
  })
  // 尚未發布任何版本
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`無法查詢新版本 (${res.status})`)
  const body = (await res.json()) as {
    tag_name: string
    assets: { name: string; browser_download_url: string }[]
  }
  if (!isNewer(body.tag_name, current)) return null
  const url = (name: string) => body.assets.find((a) => a.name === name)?.browser_download_url
  const zipUrl = url(ZIP_NAME),
    sumsUrl = url(SUMS_NAME)
  if (!zipUrl || !sumsUrl) throw new Error(`版本 ${body.tag_name} 缺少下載檔`)
  return { version: body.tag_name.replace(/^v/, ''), zipUrl, sumsUrl }
}

/** 下載、比對 SHA-256 並解壓縮到 workDir，回傳解壓縮後的程式資料夾。 */
export async function downloadUpdate(
  release: Release,
  workDir: string,
  fetcher: Fetch,
  onProgress: (percent: number) => void = () => {},
): Promise<string> {
  await rm(workDir, { recursive: true, force: true })
  await mkdir(workDir, { recursive: true })
  const signal = AbortSignal.timeout(30 * 60_000)
  const get = async (url: string) => {
    const res = await fetcher(url, { headers: { 'user-agent': 'My-EHome' }, signal })
    if (!res.ok || !res.body) throw new Error(`下載失敗 (${res.status})`)
    return res
  }
  const sums = await (await get(release.sumsUrl)).text()
  const expected = sums
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+\*?/))
    .find(([, name]) => name === ZIP_NAME)?.[0]
  if (!expected) throw new Error('缺少下載檔的 SHA-256')

  const res = await get(release.zipUrl)
  const total = Number(res.headers.get('content-length')) || 0
  const hash = createHash('sha256')
  let received = 0,
    reported = -1
  const zip = join(workDir, ZIP_NAME)
  await pipeline(
    Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
    new Transform({
      transform(chunk: Buffer, _, done) {
        hash.update(chunk)
        received += chunk.length
        const percent = total ? Math.floor((received / total) * 100) : 0
        if (percent !== reported) onProgress((reported = percent))
        done(null, chunk)
      },
    }),
    createWriteStream(zip),
  )
  if (hash.digest('hex') !== expected.toLowerCase()) throw new Error('下載檔的 SHA-256 不符，已停止更新')

  // 指定 Windows 內建的 bsdtar，Git 的 GNU tar 無法解壓縮 ZIP。
  const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  await promisify(execFile)(tar, ['-xf', zip, '-C', workDir], { windowsHide: true, timeout: 5 * 60_000 })
  await rm(zip, { force: true })
  const source = join(workDir, 'My EHome')
  if (!existsSync(join(source, 'My EHome.exe'))) throw new Error('下載檔內容不完整')
  return source
}

// 只處理新版本帶有的項目，安裝資料夾內的其他檔案不動。任一步失敗就還原舊版。
const SCRIPT = `param([switch]$Relay)
$ErrorActionPreference = 'Stop'
if ($Relay) {
  $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $PSCommandPath + '"'
  Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $arguments -WindowStyle Hidden -WorkingDirectory $PSScriptRoot
  exit
}
$plan = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'apply-update.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$Source = $plan.source
$Install = $plan.install
$Exe = $plan.exe
$Log = $plan.log
function Retry($action) {
  for ($i = 1; ; $i++) {
    try { & $action; return } catch { if ($i -ge 20) { throw }; Start-Sleep -Milliseconds 500 }
  }
}
$backup = Join-Path $Install '.update-backup'
$moved = @()
$added = @()
try {
  foreach ($id in $plan.waitFor) {
    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($p -and -not $p.WaitForExit(60000)) { throw "process $id is still running" }
  }
  if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Recurse -Force }
  New-Item -ItemType Directory -Path $backup | Out-Null
  foreach ($item in Get-ChildItem -LiteralPath $Source -Force) {
    $target = Join-Path $Install $item.Name
    if (Test-Path -LiteralPath $target) {
      Retry { Move-Item -LiteralPath $target -Destination $backup }
      $moved += $item.Name
    }
    $added += $target
    Copy-Item -LiteralPath $item.FullName -Destination $target -Recurse -Force
  }
} catch {
  $reason = $_.Exception.Message
  foreach ($target in $added) { Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue }
  foreach ($name in $moved) { Move-Item -LiteralPath (Join-Path $backup $name) -Destination $Install -ErrorAction SilentlyContinue }
  Set-Content -LiteralPath $Log -Value $reason -Encoding UTF8
}
# 仍被其他程式使用的舊檔留到下次更新再清除
Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $Source -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Start-Process -FilePath $Exe -WorkingDirectory $Install
`

export type ApplyPlan = {
  source: string
  install: string
  exe: string
  waitFor: number[]
  log: string
  scriptDir: string
}

/**
 * 啟動獨立的 PowerShell，等指定程序結束後覆蓋安裝資料夾並重新開啟程式。
 * 直接以 detached 啟動 powershell.exe 不會執行腳本，因此先由第一層轉手啟動第二層；
 * 第二層脫離本程式的 job object，程式結束後仍會繼續。
 */
export async function applyUpdate(plan: ApplyPlan): Promise<void> {
  const script = join(plan.scriptDir, 'apply-update.ps1')
  // Windows PowerShell 需要 BOM 才會以 UTF-8 讀取腳本
  await writeFile(script, '\uFEFF' + SCRIPT, 'utf8')
  await writeFile(join(plan.scriptDir, 'apply-update.json'), JSON.stringify(plan), 'utf8')
  const powershell = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe',
  )
  await promisify(execFile)(
    powershell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Relay'],
    // cwd 不可落在安裝資料夾內
    { windowsHide: true, cwd: plan.scriptDir, timeout: 30_000 },
  )
}

/** 讀取並清除上次更新失敗的原因。 */
export async function takeUpdateFailure(log: string): Promise<string | undefined> {
  const text = await readFile(log, 'utf8').catch(() => undefined)
  if (text === undefined) return undefined
  await rm(log, { force: true })
  return text.replace(/^\uFEFF/, '').trim()
}
