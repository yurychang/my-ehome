import { app, BrowserWindow, ipcMain, dialog, protocol, shell, globalShortcut, Tray, Menu, nativeImage } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { chmod, copyFile, mkdir, readdir, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { join, basename, extname } from 'node:path'
import {
  checkCoreHealth,
  ensureCoreDaemon,
  readCoreState,
  stopCoreDaemon,
  type CoreStateFile,
} from './client'
import { assetResponse } from './asset-response'
import { authorizeGoogle, googleClient } from './google-oauth'
import { canOpenExternally, safeFileName } from './model'
import type {
  Asset,
  CompoundSearchFilter,
  CreateAgentInput,
  ExportFormat,
  ImportConflictPolicy,
  ImportPreview,
  Library,
  QuickNoteDraft,
  ServiceInfo,
  SyncConfig,
  SyncConflictResolution,
  SyncInitialMode,
} from './model'

/** 不使用 fetch: 其五分鐘的回應逾時會中斷大檔案與長時間的同步。 */
function sendRequest(
  url: string,
  method: string,
  headers: Record<string, string>,
  body?: string | Uint8Array,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  })
}

app.setName('My EHome')
if (process.env.EHOME_TEST_DIR) app.setPath('userData', process.env.EHOME_TEST_DIR)

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'ehome-asset', privileges: { standard: true, secure: true, stream: true } },
  ])

  app
    .whenReady()
    .then(async () => {
      const dataDir = join(app.getPath('userData'), 'Library')
      let coreState: CoreStateFile | null = await ensureCoreDaemon(dataDir, {
        port: process.env.EHOME_TEST_DIR ? 0 : undefined,
      })

      const openedDir = join(app.getPath('userData'), 'opened')
      // 上次開啟的唯讀副本。仍被其他程式使用的留待下次清除
      void (async () => {
        for (const d of await readdir(openedDir).catch(() => [])) {
          for (const f of await readdir(join(openedDir, d)).catch(() => []))
            await chmod(join(openedDir, d, f), 0o666).catch(() => {})
          await rm(join(openedDir, d), { recursive: true, force: true }).catch(() => {})
        }
      })()

      function assetPath(a: Asset) {
        if (!/^[0-9a-f]{64}$/.test(a.hash)) throw new Error('無效附件')
        const path = join(dataDir, 'assets', a.hash)
        if (!existsSync(path)) throw new Error('原檔不在這台裝置')
        return path
      }

      async function internalCall<T>(
        method: string,
        path: string,
        body?: unknown,
        retried = false,
        filename?: string,
      ): Promise<T> {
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
        let payload: string | Uint8Array | undefined
        if (body instanceof Uint8Array) {
          headers['x-filename'] = encodeURIComponent(filename || 'file')
          headers['content-length'] = String(body.byteLength)
          payload = body
        } else if (body !== undefined) {
          headers['content-type'] = 'application/json'
          payload = JSON.stringify(body)
        }
        const res = await sendRequest(`${coreState.baseUrl}/internal${path}`, method, headers, payload)
        if (res.status === 401 && !retried) {
          // Daemon may have restarted with a fresh internalSecret -> reload core.json and retry once
          const fresh = readCoreState(dataDir)
          if (fresh && fresh.internalSecret !== coreState.internalSecret) {
            coreState = fresh
            return internalCall<T>(method, path, body, true, filename)
          }
          coreState = await ensureCoreDaemon(dataDir, {
            port: process.env.EHOME_TEST_DIR ? 0 : undefined,
          })
          return internalCall<T>(method, path, body, true, filename)
        }
        const json = res.text ? JSON.parse(res.text) : null
        if (res.status < 200 || res.status >= 300) {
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

      const flushOnClose = new WeakSet<BrowserWindow>()
      function setupWindow(target: BrowserWindow) {
        target.removeMenu()
        target.on('maximize', () => target.webContents.send('window-maximized', true))
        target.on('unmaximize', () => target.webContents.send('window-maximized', false))
        target.on('close', (event) => {
          if (flushOnClose.has(target) && !target.webContents.isCrashed()) {
            event.preventDefault()
            target.webContents.send('flush')
          }
        })
      }
      ipcMain.on('flush-ready', ({ sender }) => {
        const target = BrowserWindow.fromWebContents(sender)
        if (target) flushOnClose.add(target)
      })
      ipcMain.on('ready-to-close', ({ sender }) => {
        const target = BrowserWindow.fromWebContents(sender)
        if (target && flushOnClose.delete(target)) target.close()
      })
      ipcMain.handle('window-action', ({ sender }, action: string) => {
        const target = BrowserWindow.fromWebContents(sender)
        if (!target) return false
        if (action === 'close') {
          target.close()
          return false
        }
        if (action === 'minimize') target.minimize()
        if (action === 'toggle') {
          if (target.isMaximized()) target.unmaximize()
          else target.maximize()
        }
        return target.isMaximized()
      })

      const win = new BrowserWindow({
        frame: false,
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
          plugins: true,
        },
      })
      setupWindow(win)
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      win.webContents.on('will-navigate', (e) => e.preventDefault())
      win.webContents.on('before-input-event', (e, k) => {
        if (k.key === 'F5' || (k.control && k.key.toLowerCase() === 'r')) e.preventDefault()
      })

      protocol.handle('ehome-asset', (req) => {
        const hash = new URL(req.url).hostname
        if (!/^[0-9a-f]{64}$/.test(hash)) return new Response(null, { status: 404 })
        return assetResponse(join(dataDir, 'assets', hash), req.headers.get('range'))
      })

      // Core Phase 1 IPC via Core Daemon
      ipcMain.handle('load', () => internalCall<Library>('GET', '/library'))
      ipcMain.handle('save', (_, lib: Library) => internalCall('PUT', '/library', lib))
      ipcMain.handle('search', (_, q: string) => internalCall('POST', '/search', { query: q }))
      ipcMain.handle('add', (_, name: string, data: Uint8Array) =>
        internalCall('POST', '/assets', new Uint8Array(data), false, name),
      )
      ipcMain.handle('add-path', (_, path: string, name: string) =>
        internalCall('POST', '/assets/from-path', { path, name }),
      )
      ipcMain.handle('folder', () => shell.openPath(dataDir))
      ipcMain.handle('download', async (_, a: Asset) => {
        const source = assetPath(a)
        const result = await dialog.showSaveDialog(win, { defaultPath: basename(a.name) })
        if (result.filePath) await copyFile(source, result.filePath)
      })
      ipcMain.handle('open-file', async (_, a: Asset) => {
        const source = assetPath(a)
        const name = safeFileName(a.name)
        if (!canOpenExternally(name)) throw new Error('此類型的檔案只能另存，不能直接開啟')
        const dir = join(openedDir, a.hash.slice(0, 16))
        const copy = join(dir, name)
        await mkdir(dir, { recursive: true })
        const opened = existsSync(copy)
        if (opened) await chmod(copy, 0o666)
        // 既有副本正被其他程式使用時無法覆寫，直接沿用
        await copyFile(source, copy).catch((err) => {
          if (!opened) throw err
        })
        await chmod(copy, 0o444)
        const problem = await shell.openPath(copy)
        if (problem) throw new Error(problem)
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

      // Phase 3 IPC: Sync, External Watch, Index Rebuild & Format Exchange
      ipcMain.handle('sync-get-config', () => internalCall('GET', '/sync/config'))
      ipcMain.handle('sync-status', () => internalCall('GET', '/sync/status'))
      ipcMain.handle('sync-preview', (_, cfg: SyncConfig) => internalCall('POST', '/sync/preview', cfg))
      ipcMain.handle('sync-connect', (_, cfg: SyncConfig, mode: SyncInitialMode) =>
        internalCall('POST', '/sync/connect', { config: cfg, mode }),
      )
      ipcMain.handle('sync-disconnect', () => internalCall('POST', '/sync/disconnect'))
      ipcMain.handle('sync-run', () => internalCall('POST', '/sync/run'))
      ipcMain.handle('sync-pause', () => internalCall('POST', '/sync/pause'))
      ipcMain.handle('sync-resume', () => internalCall('POST', '/sync/resume'))
      ipcMain.handle('sync-update-options', (_, patch: Record<string, unknown>) =>
        internalCall('PATCH', '/sync/options', patch),
      )
      ipcMain.handle('sync-conflicts', () => internalCall('GET', '/sync/conflicts'))
      ipcMain.handle('sync-resolve-conflict', (_, id: string, resolution: SyncConflictResolution) =>
        internalCall('POST', `/sync/conflicts/${encodeURIComponent(id)}/resolve`, resolution),
      )
      ipcMain.handle('sync-recovery-points', () => internalCall('GET', '/sync/recovery-points'))
      ipcMain.handle('sync-restore-recovery-point', (_, id: string) =>
        internalCall('POST', `/sync/recovery-points/${encodeURIComponent(id)}/restore`),
      )
      ipcMain.handle('sync-download-asset', (_, hash: string) =>
        internalCall('POST', `/sync/assets/${encodeURIComponent(hash)}/download`),
      )
      ipcMain.handle('sync-pick-folder', async () => {
        const res = await dialog.showOpenDialog(win, {
          title: '選擇同步資料夾',
          properties: ['openDirectory', 'createDirectory'],
        })
        return res.canceled || !res.filePaths.length ? null : res.filePaths[0]
      })
      let googleLogin: AbortController | null = null
      ipcMain.handle('sync-gdrive-login', async () => {
        const client = googleClient()
        if (!client) throw new Error('此版本尚未設定 Google 登入用戶端')
        googleLogin?.abort()
        const login = (googleLogin = new AbortController())
        try {
          const tokens = await authorizeGoogle({
            client,
            openBrowser: (url) => shell.openExternal(url),
            signal: login.signal,
          })
          const res = await internalCall('POST', '/sync/gdrive/auth', tokens)
          if (!win.isDestroyed()) win.focus()
          return res
        } finally {
          if (googleLogin === login) googleLogin = null
        }
      })
      ipcMain.handle('sync-gdrive-cancel-login', () => googleLogin?.abort())
      ipcMain.handle('asset-local-status', (_, hashes: string[]) =>
        internalCall('POST', '/assets/local-status', { hashes }),
      )
      ipcMain.handle('external-issues', () => internalCall('GET', '/external/issues'))
      ipcMain.handle('external-dismiss-issue', (_, id: string) =>
        internalCall('POST', `/external/issues/${encodeURIComponent(id)}/dismiss`),
      )
      ipcMain.handle('rebuild-index', () => internalCall('POST', '/system/rebuild-index'))
      ipcMain.handle('export-file', async (_, format: ExportFormat) => {
        const exp = await internalCall<{
          filename: string
          dataBase64: string
        }>('POST', '/exchange/export', { format })
        const filters =
          format === 'markdown'
            ? [{ name: 'Markdown', extensions: ['md'] }]
            : format === 'json'
              ? [{ name: 'JSON', extensions: ['json'] }]
              : [{ name: 'ZIP', extensions: ['zip'] }]
        const res = await dialog.showSaveDialog(win, {
          defaultPath: exp.filename,
          filters,
        })
        if (res.canceled || !res.filePath) return { canceled: true }
        writeFileSync(res.filePath, Buffer.from(exp.dataBase64, 'base64'))
        return { canceled: false, filePath: res.filePath }
      })
      ipcMain.handle('import-pick-preview', async () => {
        const res = await dialog.showOpenDialog(win, {
          title: '選擇要匯入的檔案（Markdown / JSON / ZIP）',
          properties: ['openFile'],
          filters: [{ name: '支援的筆記檔案', extensions: ['md', 'markdown', 'json', 'zip'] }],
        })
        if (res.canceled || !res.filePaths.length) return { canceled: true }
        const filePath = res.filePaths[0]
        const ext = extname(filePath).toLowerCase()
        const format: ExportFormat = ext === '.zip' ? 'zip' : ext === '.json' ? 'json' : 'markdown'
        const dataBase64 = readFileSync(filePath).toString('base64')
        const preview = await internalCall<ImportPreview>('POST', '/exchange/import/preview', {
          format,
          dataBase64,
          filename: basename(filePath),
        })
        return { canceled: false, filePath, format, preview }
      })
      ipcMain.handle(
        'import-execute',
        (_, filePath: string, format: ExportFormat, policy: ImportConflictPolicy) => {
          const dataBase64 = readFileSync(filePath).toString('base64')
          return internalCall('POST', '/exchange/import/apply', {
            format,
            dataBase64,
            policy,
            filename: basename(filePath),
          })
        },
      )

      // Phase 4 IPC: Compound Search, Saved Searches, Templates, Backlinks, Tags, Quick Note, Multi-Window
      ipcMain.handle('compound-search', (_, query: string, filter?: CompoundSearchFilter) =>
        internalCall('POST', '/search/compound', { query, filter: filter || {} }),
      )
      ipcMain.handle('saved-searches-list', () => internalCall('GET', '/saved-searches'))
      ipcMain.handle('saved-searches-save', (_, input: { name: string; query: string; filter: CompoundSearchFilter }) =>
        internalCall('POST', '/saved-searches', input),
      )
      ipcMain.handle('saved-searches-delete', (_, id: string) =>
        internalCall('DELETE', `/saved-searches/${encodeURIComponent(id)}`),
      )
      ipcMain.handle('templates-list', () => internalCall('GET', '/templates'))
      ipcMain.handle('templates-create', (_, input: Record<string, unknown>) =>
        internalCall('POST', '/templates', input),
      )
      ipcMain.handle('templates-update', (_, id: string, input: Record<string, unknown>) =>
        internalCall('PUT', `/templates/${encodeURIComponent(id)}`, input),
      )
      ipcMain.handle('templates-delete', (_, id: string) =>
        internalCall('DELETE', `/templates/${encodeURIComponent(id)}`),
      )
      ipcMain.handle('templates-apply', (_, id: string, opts?: Record<string, unknown>) =>
        internalCall('POST', `/templates/${encodeURIComponent(id)}/apply`, opts || {}),
      )
      ipcMain.handle('backlinks', (_, noteId: string) =>
        internalCall('GET', `/notes/${encodeURIComponent(noteId)}/backlinks`),
      )
      ipcMain.handle('tags-merge', (_, from: string, to: string) =>
        internalCall('POST', '/tags/merge', { from, to }),
      )
      ipcMain.handle('tags-rename', (_, from: string, to: string) =>
        internalCall('POST', '/tags/merge', { from, to }),
      )
      ipcMain.handle('quick-draft-load', () => internalCall('GET', '/quick-draft'))
      ipcMain.handle('quick-draft-save', (_, draft: QuickNoteDraft) =>
        internalCall('PUT', '/quick-draft', draft),
      )
      ipcMain.handle('quick-draft-clear', () => internalCall('DELETE', '/quick-draft'))
      ipcMain.handle('quick-commit', (_, draft: QuickNoteDraft) =>
        internalCall('POST', '/quick-commit', draft),
      )

      const childWindows = new Set<BrowserWindow>()
      let quickWin: BrowserWindow | null = null

      function createStandaloneNoteWindow(noteId: string) {
        const sub = new BrowserWindow({
          frame: false,
          show: !process.env.EHOME_TEST_DIR,
          width: 980,
          height: 760,
          minWidth: 520,
          minHeight: 420,
          backgroundColor: '#fcfaf7',
          autoHideMenuBar: true,
          webPreferences: {
            backgroundThrottling: !process.env.EHOME_TEST_DIR,
            preload: join(__dirname, 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            plugins: true,
          },
        })
        setupWindow(sub)
        sub.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        sub.webContents.on('will-navigate', (e) => e.preventDefault())
        childWindows.add(sub)
        sub.on('closed', () => childWindows.delete(sub))
        void sub.loadFile(join(__dirname, 'index.html'), { query: { note: noteId, standalone: '1' } })
        return sub
      }

      function openQuickNoteWindow() {
        if (quickWin && !quickWin.isDestroyed()) {
          quickWin.show()
          quickWin.focus()
          return
        }
        quickWin = new BrowserWindow({
          frame: false,
          show: !process.env.EHOME_TEST_DIR,
          width: 560,
          height: 480,
          minWidth: 420,
          minHeight: 340,
          backgroundColor: '#fcfaf7',
          autoHideMenuBar: true,
          title: '快速記事 — My EHome',
          webPreferences: {
            backgroundThrottling: !process.env.EHOME_TEST_DIR,
            preload: join(__dirname, 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            plugins: true,
          },
        })
        setupWindow(quickWin)
        quickWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        quickWin.webContents.on('will-navigate', (e) => e.preventDefault())
        quickWin.on('closed', () => {
          quickWin = null
        })
        void quickWin.loadFile(join(__dirname, 'index.html'), { query: { mode: 'quick' } })
      }

      ipcMain.handle('open-note-window', (_, noteId: string) => {
        createStandaloneNoteWindow(noteId)
      })
      ipcMain.handle('open-quick-window', () => {
        openQuickNoteWindow()
      })

      // Global shortcut & system tray for Quick Note (skip in isolated automated tests)
      let tray: Tray | null = null
      if (!process.env.EHOME_TEST_DIR) {
        try {
          globalShortcut.register('CommandOrControl+Shift+N', () => openQuickNoteWindow())
        } catch {}
        try {
          // 16x16 terracotta square PNG data URL for system tray
          const iconDataUrl =
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAHklEQVR42mP8z4ADMLFIwwCjGoYajGoYajCqAVcGAD4fA/9q6r1BAAAAAElFTkSuQmCC'
          tray = new Tray(nativeImage.createFromDataURL(iconDataUrl))
          tray.setToolTip('My EHome — 個人筆記')
          tray.setContextMenu(
            Menu.buildFromTemplate([
              {
                label: '開啟 My EHome',
                click: () => {
                  win.show()
                  win.focus()
                },
              },
              {
                label: '快速記事 (Ctrl+Shift+N)',
                click: () => openQuickNoteWindow(),
              },
              { type: 'separator' },
              {
                label: '結束',
                click: () => win.close(),
              },
            ]),
          )
          tray.on('double-click', () => openQuickNoteWindow())
        } catch {}
      }

      win.on('closed', () => {
        for (const cw of childWindows) {
          if (!cw.isDestroyed()) cw.close()
        }
        if (quickWin && !quickWin.isDestroyed()) quickWin.close()
        if (tray) {
          tray.destroy()
          tray = null
        }
        try {
          globalShortcut.unregisterAll()
        } catch {}
      })

      app.on('second-instance', () => {
        if (win.isDestroyed()) return
        win.restore()
        win.focus()
      })
      app.on('window-all-closed', async () => {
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
