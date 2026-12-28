import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { request, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import { basename, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'

export type CoreStateFile = {
  pid: number
  host: string
  port: number
  baseUrl: string
  internalSecret: string
  dataDir: string
  startedAt: number
}

export function defaultDataDir(): string {
  if (process.env.EHOME_DATA_DIR) return resolve(process.env.EHOME_DATA_DIR)
  if (process.env.EHOME_TEST_DIR) return join(resolve(process.env.EHOME_TEST_DIR), 'Library')
  const appData =
    process.env.APPDATA ||
    (process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support')
      : join(homedir(), '.config'))
  return join(appData, 'My EHome', 'Library')
}

export function coreStatePath(dataDir: string): string {
  return join(dataDir, '.local', 'core.json')
}

export function readCoreState(dataDir: string): CoreStateFile | null {
  const file = coreStatePath(dataDir)
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as CoreStateFile
  } catch {
    return null
  }
}

export const EXPECTED_CORE_VERSION = '0.5.0'

export async function checkCoreHealth(baseUrl: string, timeoutMs = 1000): Promise<boolean> {
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), timeoutMs)
    const res = await fetch(`${baseUrl}/health`, { signal: ctrl.signal })
    clearTimeout(t)
    return res.ok
  } catch {
    return false
  }
}

export async function checkCoreInternalAuth(
  state: CoreStateFile,
  timeoutMs = 1000,
): Promise<{ ok: boolean; version?: string; pid?: number }> {
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), timeoutMs)
    const res = await fetch(`${state.baseUrl}/internal/ping`, {
      headers: { 'x-ehome-internal': state.internalSecret },
      signal: ctrl.signal,
    })
    clearTimeout(t)
    if (!res.ok) return { ok: false }
    const data = (await res.json()) as { ok?: boolean; version?: string; pid?: number }
    if (!data?.ok) return { ok: false }
    if (data.pid && state.pid && data.pid !== state.pid) return { ok: false }
    return { ok: true, version: data.version, pid: data.pid }
  } catch {
    return { ok: false }
  }
}

function resolveDaemonCommand(): { exec: string; args: string[]; env: NodeJS.ProcessEnv } {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  const here = typeof __dirname !== 'undefined' ? __dirname : resolve('build')
  const builtCjs = join(here, 'daemon.cjs')
  if (existsSync(builtCjs)) {
    return { exec: process.execPath, args: [builtCjs], env }
  }
  const builtFromRoot = resolve('build/daemon.cjs')
  if (existsSync(builtFromRoot)) {
    return { exec: process.execPath, args: [builtFromRoot], env }
  }
  const srcTs = resolve('src/daemon.ts')
  return { exec: process.execPath, args: ['--experimental-strip-types', srcTs], env }
}

export async function ensureCoreDaemon(
  dataDir: string,
  opts: { port?: number; timeoutMs?: number } = {},
): Promise<CoreStateFile> {
  const existing = readCoreState(dataDir)
  if (existing && (await checkCoreHealth(existing.baseUrl))) {
    const auth = await checkCoreInternalAuth(existing)
    if (auth.ok && auth.version === EXPECTED_CORE_VERSION) {
      return existing
    }
    // Existing daemon is an older version (e.g. pre-/internal/ping) or mismatched -> gracefully restart it
    await stopCoreDaemon(dataDir).catch(() => {})
    await new Promise((r) => setTimeout(r, 250))
  }

  mkdirSync(join(dataDir, '.local'), { recursive: true })
  // Remove stale core.json before spawning so the polling loop can never match an outdated secret!
  const stateFile = coreStatePath(dataDir)
  if (existsSync(stateFile)) {
    try {
      unlinkSync(stateFile)
    } catch {}
  }

  const spawnedAt = Date.now()
  const cmd = resolveDaemonCommand()
  const extraArgs = ['--dir', dataDir]
  if (opts.port !== undefined) extraArgs.push('--port', String(opts.port))
  const child = spawn(cmd.exec, [...cmd.args, ...extraArgs], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: cmd.env,
  })
  child.unref()

  const deadline = Date.now() + (opts.timeoutMs ?? 6000)
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 120))
    const state = readCoreState(dataDir)
    if (!state) continue
    if (child.pid && state.pid !== child.pid && state.startedAt < spawnedAt) continue
    const auth = await checkCoreInternalAuth(state, 500)
    if (auth.ok) {
      return state
    }
  }
  throw new Error('無法啟動或連線至 My EHome 本機核心服務')
}

export async function stopCoreDaemon(dataDir: string): Promise<boolean> {
  const state = readCoreState(dataDir)
  if (!state) return false
  try {
    const res = await fetch(`${state.baseUrl}/internal/shutdown`, {
      method: 'POST',
      headers: { 'x-ehome-internal': state.internalSecret },
    })
    return res.ok
  } catch {
    return false
  }
}

export type CliProfileStore = {
  defaultProfile: string
  profiles: Record<string, { token: string; updatedAt: number }>
}

function profilesPath(dataDir: string): string {
  return join(dataDir, '.local', 'cli-profiles.json')
}

export function loadCliToken(dataDir: string, profile?: string): string | undefined {
  if (process.env.EHOME_TOKEN) return process.env.EHOME_TOKEN.trim()
  const file = profilesPath(dataDir)
  if (!existsSync(file)) return undefined
  try {
    const store = JSON.parse(readFileSync(file, 'utf8')) as CliProfileStore
    const name = profile || store.defaultProfile || 'default'
    return store.profiles[name]?.token
  } catch {
    return undefined
  }
}

export function saveCliToken(dataDir: string, profile: string, token: string): void {
  mkdirSync(join(dataDir, '.local'), { recursive: true })
  const file = profilesPath(dataDir)
  let store: CliProfileStore = { defaultProfile: profile, profiles: {} }
  if (existsSync(file)) {
    try {
      store = JSON.parse(readFileSync(file, 'utf8')) as CliProfileStore
    } catch {}
  }
  store.defaultProfile = profile
  store.profiles[profile] = { token: token.trim(), updatedAt: Date.now() }
  writeFileSync(file, JSON.stringify(store, null, 2), 'utf8')
}

export async function apiRequest(
  baseUrl: string,
  token: string | undefined,
  method: string,
  path: string,
  opts: {
    body?: unknown
    headers?: Record<string, string>
    rawResponse?: boolean
  } = {},
): Promise<{ status: number; ok: boolean; data: unknown; buffer?: Buffer; contentType?: string }> {
  const headers: Record<string, string> = { ...(opts.headers || {}) }
  if (token) headers.authorization = `Bearer ${token}`
  let body: BodyInit | undefined
  if (opts.body !== undefined) {
    if (Buffer.isBuffer(opts.body) || opts.body instanceof Uint8Array) {
      body = new Uint8Array(opts.body)
    } else {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(opts.body)
    }
  }
  const res = await fetch(`${baseUrl}${path}`, { method, headers, body })
  const ct = res.headers.get('content-type') || ''
  if (opts.rawResponse) {
    const buffer = Buffer.from(await res.arrayBuffer())
    return { status: res.status, ok: res.ok, data: null, buffer, contentType: ct }
  }
  const text = await res.text()
  let data: unknown = text
  if (ct.includes('application/json') && text) {
    try {
      data = JSON.parse(text)
    } catch {}
  }
  return { status: res.status, ok: res.ok, data, contentType: ct }
}

/** 以串流傳送或接收檔案，不經過記憶體，也不受 fetch 的五分鐘回應逾時限制。 */
export async function streamRequest(
  baseUrl: string,
  token: string | undefined,
  method: string,
  path: string,
  opts: { file?: string; body?: unknown; headers?: Record<string, string>; out?: string | NodeJS.WritableStream },
): Promise<{ status: number; ok: boolean; data: unknown; headers: IncomingHttpHeaders }> {
  const headers: Record<string, string | number> = { ...opts.headers }
  if (token) headers.authorization = `Bearer ${token}`
  if (opts.file) {
    headers['content-type'] = 'application/octet-stream'
    headers['content-length'] = statSync(opts.file).size
    headers['x-filename'] = encodeURIComponent(basename(opts.file))
  } else if (opts.body !== undefined) headers['content-type'] = 'application/json'
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(`${baseUrl}${path}`, { method, headers }, resolve)
    req.on('error', reject)
    if (opts.file) createReadStream(opts.file).on('error', (err) => req.destroy(err)).pipe(req)
    else req.end(opts.body === undefined ? undefined : JSON.stringify(opts.body))
  })
  const status = res.statusCode || 0
  const ok = status >= 200 && status < 300
  if (ok && typeof opts.out === 'string') {
    const tmp = `${opts.out}.tmp`
    try {
      await pipeline(res, createWriteStream(tmp))
      renameSync(tmp, opts.out)
    } catch (err) {
      rmSync(tmp, { force: true })
      throw err
    }
    return { status, ok, data: null, headers: res.headers }
  }
  if (ok && opts.out) {
    await pipeline(res, opts.out as NodeJS.WritableStream, { end: false })
    return { status, ok, data: null, headers: res.headers }
  }
  const chunks: Buffer[] = []
  for await (const chunk of res) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  let data: unknown = text
  try {
    data = JSON.parse(text)
  } catch {}
  return { status, ok, data, headers: res.headers }
}
