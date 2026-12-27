import { app, BrowserWindow, ipcMain, dialog, protocol, shell } from 'electron'
import { readFileSync, copyFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import {
  checkCoreHealth,
  ensureCoreDaemon,
  readCoreState,
  stopCoreDaemon,
  type CoreStateFile,
} from './client'
import type { Asset, CreateAgentInput, Library, ServiceInfo } from './model'

app.setName('My EHome')
if (process.env.EHOME_TEST_DIR) app.setPath('userData', process.env.EHOME_TEST_DIR)

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'ehome-asset', privileges: { standard: true, secure: true } },
  ])

  app
    .whenReady()
    .then(async () => {
      const dataDir = join(app.getPath('userData'), 'Library')
      let coreState: CoreStateFile | null = await ensureCoreDaemon(dataDir, {
        port: process.env.EHOME_TEST_DIR ? 0 : undefined,
      })

      async function internalCall<T>(method: string, path: string, body?: unknown): Promise<T> {
        if (!coreState || !(await checkCoreHealth(coreState.baseUrl, 400))) {
          const fresh = readCoreState(dataDir)
          if (fresh && (await checkCoreHealth(fresh.baseUrl, 400))) {
            coreState = fresh
          } else {
            throw new Error('本機核心服務未啟動')
          }
        }
        const headers: Record<string, string> = {
          'x-ehome-internal': coreState.internalSecret,
        }
        let payload: string | undefined
        if (body !== undefined) {
          headers['content-type'] = 'application/json'
          payload = JSON.stringify(body)
        }
        const res = await fetch(`${coreState.baseUrl}/internal${path}`, {
          method,
          headers,
          body: payload,
        })
        const text = await res.text()
        const json = text ? JSON.parse(text) : null
        if (!res.ok) {
          throw new Error(json?.error?.message || `核心請求失敗 (${res.status})`)
        }
        return json as T
      }

      async function getServiceInfo(): Promise<ServiceInfo> {
        const state = readCoreState(dataDir) || coreState
        const running = state ? await checkCoreHealth(state.baseUrl, 500) : false
        if (running && state) {
          coreState = state
          return {
            running: true,
            host: state.host,
            port: state.port,
            baseUrl: `${state.baseUrl}/api/v1`,
            openApiUrl: `${state.baseUrl}/api/v1/openapi.json`,
            dataDir,
            pid: state.pid,
          }
        }
        return {
          running: false,
          host: '127.0.0.1',
          port: 0,
          baseUrl: '',
          openApiUrl: '',
          dataDir,
          pid: 0,
        }
      }

      let closeAllowed = false
      let loaded = false

      const win = new BrowserWindow({
        show: !process.env.EHOME_TEST_DIR,
        width: 1290,
        height: 850,
        minWidth: 780,
        minHeight: 540,
        backgroundColor: '#fcfaf7',
        autoHideMenuBar: true,
        webPreferences: {
          backgroundThrottling: !process.env.EHOME_TEST_DIR,
          preload: join(__dirname, 'preload.cjs'),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      })
      win.removeMenu()
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      win.webContents.on('will-navigate', (e) => e.preventDefault())
      win.webContents.on('before-input-event', (e, k) => {
        if (k.key === 'F5' || (k.control && k.key.toLowerCase() === 'r')) e.preventDefault()
      })

      protocol.handle('ehome-asset', (req) => {
        const hash = new URL(req.url).hostname
        if (!/^[0-9a-f]{64}$/.test(hash)) return new Response(null, { status: 404 })
        try {
          return new Response(readFileSync(join(dataDir, 'assets', hash)))
        } catch {
          return new Response(null, { status: 404 })
        }
      })

      // Core Phase 1 IPC via Core Daemon
      ipcMain.handle('load', async () => {
        const data = await internalCall<Library>('GET', '/library')
        loaded = true
        return data
      })
      ipcMain.handle('save', (_, lib: Library) => internalCall('PUT', '/library', lib))
      ipcMain.handle('search', (_, q: string) => internalCall('POST', '/search', { query: q }))
      ipcMain.handle('add', (_, name: string, data: Uint8Array) =>
        internalCall('POST', '/assets', {
          name,
          dataBase64: Buffer.from(data).toString('base64'),
        }),
      )
      ipcMain.handle('folder', () => shell.openPath(dataDir))
      ipcMain.handle('download', async (_, a: Asset) => {
        if (!/^[0-9a-f]{64}$/.test(a.hash)) throw new Error('無效附件')
        const result = await dialog.showSaveDialog(win, { defaultPath: basename(a.name) })
        if (result.filePath) copyFileSync(join(dataDir, 'assets', a.hash), result.filePath)
      })
      ipcMain.handle('url', (_, url: string) => {
        const u = new URL(url)
        if (['http:', 'https:'].includes(u.protocol)) return shell.openExternal(u.href)
      })

      // Phase 2 IPC
      ipcMain.handle('revisions', (_, noteId: string) =>
        internalCall('GET', `/notes/${encodeURIComponent(noteId)}/revisions`),
      )
      ipcMain.handle('restore-revision', (_, noteId: string, revision: string) =>
        internalCall('POST', `/notes/${encodeURIComponent(noteId)}/restore`, { revision }),
      )
      ipcMain.handle('agents-list', () => internalCall('GET', '/agents'))
      ipcMain.handle('agents-create', (_, input: CreateAgentInput) =>
        internalCall('POST', '/agents', input),
      )
      ipcMain.handle('agents-update', (_, id: string, patch: Record<string, unknown>) =>
        internalCall('PATCH', `/agents/${encodeURIComponent(id)}`, patch),
      )
      ipcMain.handle('agents-revoke', (_, id: string) =>
        internalCall('POST', `/agents/${encodeURIComponent(id)}/revoke`),
      )
      ipcMain.handle('audit-list', (_, limit?: number) =>
        internalCall('GET', `/audit?limit=${limit ?? 200}`),
      )
      ipcMain.handle('notifications-list', () => internalCall('GET', '/notifications'))
      ipcMain.handle('notifications-read-all', () => internalCall('POST', '/notifications/read'))
      ipcMain.handle('batches-list', () => internalCall('GET', '/batches'))
      ipcMain.handle('batch-approve', (_, id: string) =>
        internalCall('POST', `/batches/${encodeURIComponent(id)}/approve`),
      )
      ipcMain.handle('batch-reject', (_, id: string) =>
        internalCall('POST', `/batches/${encodeURIComponent(id)}/reject`),
      )
      ipcMain.handle('batch-undo', (_, id: string) =>
        internalCall('POST', `/batches/${encodeURIComponent(id)}/undo`),
      )
      ipcMain.handle('service-info', () => getServiceInfo())
      ipcMain.handle('service-stop', async () => {
        await stopCoreDaemon(dataDir)
        coreState = null
        return getServiceInfo()
      })
      ipcMain.handle('service-start', async () => {
        coreState = await ensureCoreDaemon(dataDir, {
          port: process.env.EHOME_TEST_DIR ? 0 : undefined,
        })
        return getServiceInfo()
      })

      win.on('close', (e) => {
        if (!closeAllowed && loaded && !win.webContents.isCrashed()) {
          e.preventDefault()
          win.webContents.send('flush')
        }
      })
      ipcMain.on('ready-to-close', () => {
        closeAllowed = true
        win.close()
      })
      app.on('second-instance', () => {
        win.restore()
        win.focus()
      })
      win.on('closed', async () => {
        // Keep core daemon running after window closes per ADR 0003 & A11,
        // except during isolated automated test runs unless EHOME_KEEP_DAEMON=1.
        if (process.env.EHOME_TEST_DIR && process.env.EHOME_KEEP_DAEMON !== '1') {
          await stopCoreDaemon(dataDir).catch(() => {})
        }
        app.quit()
      })

      return win.loadFile(join(__dirname, 'index.html'))
    })
    .catch((e) => {
      dialog.showErrorBox('無法開啟 My EHome', String(e))
      app.quit()
    })
}
