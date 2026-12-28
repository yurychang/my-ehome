import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'

// ============================================================================
// Mock GitHub REST API Server (verifies private repo default + Contents API)
// ============================================================================
export async function startMockGitHubServer(): Promise<{
  url: string
  createdRepos: Array<{ name: string; private: boolean }>
  files: Map<string, { contentB64: string; sha: string }>
  close: () => Promise<void>
}> {
  const createdRepos: Array<{ name: string; private: boolean }> = []
  const repos = new Map<string, { name: string; private: boolean }>()
  const files = new Map<string, { contentB64: string; sha: string }>()

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const jsonBody = rawBody ? JSON.parse(rawBody) : null
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const method = req.method || 'GET'
    const auth = req.headers.authorization || ''

    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }

    if (auth !== 'Bearer gh_test_token') return send(401, { message: 'Bad credentials' })

    if (method === 'POST' && url.pathname === '/user/repos') {
      const rec = { name: String(jsonBody.name), private: Boolean(jsonBody.private) }
      createdRepos.push(rec)
      repos.set(rec.name, rec)
      return send(201, rec)
    }

    const repoMatch = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)$/)
    if (method === 'GET' && repoMatch) {
      const repoName = decodeURIComponent(repoMatch[2])
      const existing = repos.get(repoName)
      if (!existing) return send(404, { message: 'Not Found' })
      return send(200, existing)
    }

    const contentMatch = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/)
    if (contentMatch) {
      const rel = contentMatch[3]
      if (method === 'GET') {
        const f = files.get(rel)
        if (!f) return send(404, { message: 'Not Found' })
        const data = Buffer.from(f.contentB64, 'base64')
        if (String(req.headers.accept).includes('raw')) {
          res.writeHead(200, { 'content-type': 'application/vnd.github.raw+json' })
          return res.end(data)
        }
        // 真實服務對超過 1 MB 的檔案不回傳內容
        const large = data.length > 1024 * 1024
        return send(200, {
          path: rel,
          sha: f.sha,
          size: data.length,
          content: large ? '' : f.contentB64,
          encoding: large ? 'none' : 'base64',
        })
      }
      if (method === 'PUT') {
        const existing = files.get(rel)
        if (existing && jsonBody.sha !== existing.sha) {
          return send(409, { message: 'sha mismatch' })
        }
        const sha = createHash('sha256').update(String(jsonBody.content)).digest('hex')
        files.set(rel, { contentB64: String(jsonBody.content), sha })
        return send(200, { content: { path: rel, sha } })
      }
      if (method === 'DELETE') {
        files.delete(rel)
        return send(200, { commit: { sha: 'deleted' } })
      }
    }

    return send(404, { message: 'Unknown route' })
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    createdRepos,
    files,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

// ============================================================================
// Mock Google Drive v3 REST API Server
// ============================================================================
export async function startMockGDriveServer(): Promise<{
  url: string
  files: Map<string, { id: string; name: string; parents: string[]; mimeType: string; data: Buffer }>
  /** 接下來幾次傳輸在中途切斷連線。 */
  faults: { upload: number; offline: boolean; download: number; quota: boolean; expireSessions: boolean }
  stats: { sessions: number; chunks: number; resumedDownloads: number }
  close: () => Promise<void>
}> {
  const files = new Map<
    string,
    { id: string; name: string; parents: string[]; mimeType: string; data: Buffer }
  >()
  let seq = 1
  const faults = { upload: 0, offline: false, download: 0, quota: false, expireSessions: false }
  const stats = { sessions: 0, chunks: 0, resumedDownloads: 0 }
  const sessions = new Map<string, { meta: any; mime: string; size: number; data: Buffer }>()

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const rawBuf = Buffer.concat(chunks)
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const method = req.method || 'GET'

    // 續傳網址本身即為授權，不檢查登入憑證
    const uploadId = url.searchParams.get('upload_id')
    if (method === 'PUT' && uploadId) {
      if (faults.offline) return req.socket.destroy()
      const session = sessions.get(uploadId)
      if (!session || faults.expireSessions) {
        faults.expireSessions = false
        sessions.delete(uploadId)
        res.writeHead(404)
        return res.end()
      }
      const range = String(req.headers['content-range'])
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range)
      if (m) {
        stats.chunks++
        if (Number(m[1]) !== session.data.length) {
          res.writeHead(400)
          return res.end()
        }
        if (faults.upload > 0) {
          // 只收到半個區段就斷線
          faults.upload--
          session.data = Buffer.concat([session.data, rawBuf.subarray(0, 256 * 1024)])
          return req.socket.destroy()
        }
        session.data = Buffer.concat([session.data, rawBuf])
      }
      if (session.data.length < session.size) {
        res.writeHead(308, session.data.length ? { range: `bytes=0-${session.data.length - 1}` } : {})
        return res.end()
      }
      sessions.delete(uploadId)
      const id = `gd_${seq++}`
      files.set(id, { id, name: session.meta.name, parents: session.meta.parents, mimeType: session.mime, data: session.data })
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ id, sha256Checksum: createHash('sha256').update(session.data).digest('hex') }))
    }

    const sendJson = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }

    if (req.headers.authorization !== 'Bearer gd_test_token') {
      return sendJson(401, { error: 'unauthorized' })
    }

    // List files
    if (method === 'GET' && url.pathname === '/drive/v3/files') {
      const q = url.searchParams.get('q') || ''
      const nameMatch = q.match(/name='([^']+)'/)
      const parentMatch = q.match(/'([^']+)' in parents/)
      const isFolder = q.includes('application/vnd.google-apps.folder')
      const matched = [...files.values()].filter((f) => {
        if (nameMatch && f.name !== nameMatch[1]) return false
        if (parentMatch && !f.parents.includes(parentMatch[1])) return false
        if (isFolder && f.mimeType !== 'application/vnd.google-apps.folder') return false
        return true
      })
      return sendJson(200, { files: matched.map((f) => ({ id: f.id, name: f.name, version: '1' })) })
    }

    // Create folder metadata
    if (method === 'POST' && url.pathname === '/drive/v3/files') {
      const body = JSON.parse(rawBuf.toString('utf8'))
      const id = `gd_${seq++}`
      files.set(id, {
        id,
        name: body.name,
        parents: body.parents || [],
        mimeType: body.mimeType || 'application/octet-stream',
        data: Buffer.alloc(0),
      })
      return sendJson(200, { id, name: body.name })
    }

    // Download or Delete by ID
    const fileMatch = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/)
    if (fileMatch) {
      const id = decodeURIComponent(fileMatch[1])
      if (method === 'GET') {
        const f = files.get(id)
        if (!f) return sendJson(404, { error: 'not found' })
        const from = Number(/^bytes=(\d+)-$/.exec(String(req.headers.range))?.[1] || 0)
        if (from) stats.resumedDownloads++
        res.writeHead(from ? 206 : 200, { 'content-type': f.mimeType, 'content-length': f.data.length - from })
        if (faults.download > 0 && f.name.startsWith('asset_')) {
          faults.download--
          res.write(f.data.subarray(from, from + 1024 * 1024))
          setTimeout(() => req.socket.destroy(), 30)
          return
        }
        res.end(f.data.subarray(from))
        return
      }
      if (method === 'DELETE') {
        files.delete(id)
        return sendJson(204, {})
      }
    }

    // Multipart upload (POST create / PATCH update)
    const uploadMatch = url.pathname.match(/^\/upload\/drive\/v3\/files(?:\/([^/]+))?$/)
    if (uploadMatch && url.searchParams.get('uploadType') === 'resumable') {
      if (faults.quota) {
        return sendJson(403, { error: { message: 'quota', errors: [{ reason: 'storageQuotaExceeded' }] } })
      }
      const id = `up_${seq++}`
      stats.sessions++
      sessions.set(id, {
        meta: JSON.parse(rawBuf.toString('utf8')),
        mime: String(req.headers['x-upload-content-type']),
        size: Number(req.headers['x-upload-content-length']),
        data: Buffer.alloc(0),
      })
      res.writeHead(200, { location: `http://${req.headers.host}${url.pathname}?uploadType=resumable&upload_id=${id}` })
      return res.end()
    }
    if (uploadMatch && (method === 'POST' || method === 'PATCH')) {
      const ct = String(req.headers['content-type'] || '')
      const bMatch = ct.match(/boundary=([^\s;]+)/)
      const boundary = bMatch ? bMatch[1] : ''
      const sep = Buffer.from(`--${boundary}`)
      const parts: Buffer[] = []
      let pos = 0
      while (true) {
        const idx = rawBuf.indexOf(sep, pos)
        if (idx < 0) break
        if (pos > 0) parts.push(rawBuf.subarray(pos, idx))
        pos = idx + sep.length
      }
      const extractBody = (part: Buffer) => {
        const hdrEnd = part.indexOf(Buffer.from('\r\n\r\n'))
        if (hdrEnd < 0) return Buffer.alloc(0)
        // strip trailing \r\n
        let body = part.subarray(hdrEnd + 4)
        if (body.length >= 2 && body[body.length - 2] === 13 && body[body.length - 1] === 10) {
          body = body.subarray(0, body.length - 2)
        }
        return body
      }
      const meta = JSON.parse(extractBody(parts[0]).toString('utf8'))
      const fileData = extractBody(parts[1])
      const existingId = uploadMatch[1] ? decodeURIComponent(uploadMatch[1]) : null
      if (existingId && files.has(existingId)) {
        const prev = files.get(existingId)!
        files.set(existingId, { ...prev, name: meta.name || prev.name, data: Buffer.from(fileData) })
        return sendJson(200, { id: existingId, version: String(seq++) })
      }
      const id = `gd_${seq++}`
      files.set(id, {
        id,
        name: meta.name,
        parents: meta.parents || [],
        mimeType: meta.mimeType || 'application/octet-stream',
        data: Buffer.from(fileData),
      })
      return sendJson(200, { id, version: '1' })
    }

    return sendJson(404, { error: 'unknown route' })
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    files,
    faults,
    stats,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

