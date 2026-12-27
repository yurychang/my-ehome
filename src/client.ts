import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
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
    return existing
  }
  mkdirSync(join(dataDir, '.local'), { recursive: true })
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
    if (state && (await checkCoreHealth(state.baseUrl, 500))) {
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
