import { app, BrowserWindow, ipcMain, dialog, protocol, shell } from 'electron'
import { readFileSync, copyFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { LibraryStore } from './library'
import type { Asset } from './model'
app.setName('My EHome')
if (process.env.EHOME_TEST_DIR) app.setPath('userData', process.env.EHOME_TEST_DIR)
if (!app.requestSingleInstanceLock()) app.quit()
else {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'ehome-asset', privileges: { standard: true, secure: true } },
  ])
  app
    .whenReady()
    .then(() => {
      const store = new LibraryStore(join(app.getPath('userData'), 'Library'))
      let closeAllowed = false,
        loaded = false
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
        try {
          return new Response(readFileSync(store.asset(hash)))
        } catch {
          return new Response(null, { status: 404 })
        }
      })
      ipcMain.handle('load', () => {
        const data = store.load()
        loaded = true
        return data
      })
      ipcMain.handle('save', (_, lib) => store.save(lib))
      ipcMain.handle('search', (_, q) => store.search(q))
      ipcMain.handle('add', (_, name, data) => store.add(name, data))
      ipcMain.handle('folder', () => shell.openPath(store.dir))
      ipcMain.handle('download', async (_, a: Asset) => {
        const result = await dialog.showSaveDialog(win, { defaultPath: basename(a.name) })
        if (result.filePath) copyFileSync(store.asset(a.hash), result.filePath)
      })
      ipcMain.handle('url', (_, url) => {
        const u = new URL(url)
        if (['http:', 'https:'].includes(u.protocol)) return shell.openExternal(u.href)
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
      win.on('closed', () => {
        store.close()
        app.quit()
      })
      return win.loadFile(join(__dirname, 'index.html'))
    })
    .catch((e) => {
      dialog.showErrorBox('無法開啟 My EHome', String(e))
      app.quit()
    })
}
