import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, unlinkSync, writeFileSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CoreService } from './core.ts'
import { startCoreHttpServer, type StartedHttpServer } from './http.ts'
import { coreStatePath, defaultDataDir, type CoreStateFile } from './client.ts'

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 ? process.argv[idx + 1] : undefined
}

async function main() {
  const dataDir = resolve(argValue('--dir') || defaultDataDir())
  const envPort = argValue('--port') || process.env.EHOME_PORT
  const requestedPort = envPort !== undefined ? parseInt(envPort, 10) : 47831
  const host = '127.0.0.1'
  const internalSecret = randomBytes(24).toString('hex')

  mkdirSync(join(dataDir, '.local'), { recursive: true })
  const core = new CoreService(dataDir)

  let shuttingDown = false
  let cleanupState = () => {}
  let started: StartedHttpServer | undefined

  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    cleanupState()
    try {
      await started?.close()
    } catch {}
    try {
      core.close()
    } catch {}
    process.exit(0)
  }

  try {
    started = await startCoreHttpServer(core, {
      host,
      port: requestedPort,
      internalSecret,
      onShutdown: () => void shutdown(),
    })
  } catch {
    // Fallback to ephemeral port if default port is occupied
    started = await startCoreHttpServer(core, {
      host,
      port: 0,
      internalSecret,
      onShutdown: () => void shutdown(),
    })
  }

  const stateFile = coreStatePath(dataDir)
  const state: CoreStateFile = {
    pid: process.pid,
    host: started.host,
    port: started.port,
    baseUrl: started.baseUrl,
    internalSecret,
    dataDir,
    startedAt: Date.now(),
  }
  writeFileSync(stateFile + '.tmp', JSON.stringify(state, null, 2), { flush: true })
  renameSync(stateFile + '.tmp', stateFile)

  cleanupState = () => {
    try {
      if (existsSync(stateFile)) unlinkSync(stateFile)
    } catch {}
  }

  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
}

main().catch((err) => {
  process.stderr.write(`My EHome 核心啟動失敗: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
