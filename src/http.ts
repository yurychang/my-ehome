import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { CoreError, CoreService } from './core.ts'
import type { BatchMode, BatchOperation, CreateAgentInput, Library } from './model.ts'
import type { NoteFormat } from './privacy.ts'

export type CoreHttpOptions = {
  host?: string
  port?: number
  internalSecret?: string
  onShutdown?: () => void
}

export type StartedHttpServer = {
  server: Server
  host: string
  port: number
  baseUrl: string
  close: () => Promise<void>
}

const MAX_BODY_BYTES = 25 * 1024 * 1024

function sendJson(res: ServerResponse, status: number, data: unknown) {
  const payload = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

function sendError(res: ServerResponse, err: unknown) {
  if (err instanceof CoreError) {
    sendJson(res, err.status, {
      error: {
        code: err.code,
        message: err.message,
        retryable: err.retryable,
        ...(err.hint ? { hint: err.hint } : {}),
      },
    })
    return
  }
  sendJson(res, 500, {
    error: {
      code: 'INTERNAL_ERROR',
      message: '本機核心處理請求時發生錯誤',
      retryable: false,
    },
  })
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      throw new CoreError(413, 'PAYLOAD_TOO_LARGE', '請求內容超過大小上限')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readRawBody(req)
  if (!raw.length) return {}
  try {
    const parsed = JSON.parse(raw.toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null) {
      throw new CoreError(422, 'INVALID_JSON', '請求主體必須為 JSON 物件')
    }
    return parsed as Record<string, unknown>
  } catch (e) {
    if (e instanceof CoreError) throw e
    throw new CoreError(422, 'INVALID_JSON', '無法解析 JSON 請求內容')
  }
}

function parseBearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (!header || !header.startsWith('Bearer ')) return undefined
  return header.slice(7).trim() || undefined
}

function parseIfMatch(req: IncomingMessage): string | undefined {
  const raw = req.headers['if-match']
  if (!raw) return undefined
  const s = Array.isArray(raw) ? raw[0] : raw
  return s.trim().replace(/^W\//i, '').replace(/^"|"$/g, '') || undefined
}

function parseIdempotencyKey(req: IncomingMessage): string | undefined {
  const raw = req.headers['idempotency-key']
  if (!raw) return undefined
  return (Array.isArray(raw) ? raw[0] : raw).trim() || undefined
}

function verifyInternalSecret(req: IncomingMessage, secret: string | undefined): boolean {
  if (!secret) return false
  const got = req.headers['x-ehome-internal']
  if (typeof got !== 'string') return false
  const a = Buffer.from(got)
  const b = Buffer.from(secret)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export async function startCoreHttpServer(
  core: CoreService,
  opts: CoreHttpOptions = {},
): Promise<StartedHttpServer> {
  const host = opts.host || '127.0.0.1'
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    throw new Error('Phase 2 僅允許監聽回環位址 (127.0.0.1)')
  }

  let actualPort = opts.port ?? 0

  const server = createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase()
      const url = new URL(req.url || '/', `http://${host}:${actualPort || 80}`)
      const path = url.pathname
      const baseUrl = `http://${host}:${actualPort}`

      if (method === 'GET' && path === '/health') {
        return sendJson(res, 200, { ok: true, pid: process.pid, version: '0.2.0' })
      }

      if (method === 'GET' && path === '/api/v1/openapi.json') {
        return sendJson(res, 200, core.buildOpenApiSpec(baseUrl))
      }

      // =====================================================================
      // Internal Desktop User Channel (strictly authenticated by local secret)
      // =====================================================================
      if (path.startsWith('/internal/')) {
        if (!verifyInternalSecret(req, opts.internalSecret)) {
          throw new CoreError(401, 'UNAUTHORIZED', '未經授權的內部通道呼叫')
        }
        const sub = path.slice('/internal'.length)
        if (method === 'GET' && sub === '/library') return sendJson(res, 200, core.userLoad())
        if (method === 'PUT' && sub === '/library') {
          const lib = (await readJsonBody(req)) as unknown as Library
          core.userSave(lib)
          return sendJson(res, 200, { ok: true })
        }
        if (method === 'POST' && sub === '/search') {
          const body = await readJsonBody(req)
          return sendJson(res, 200, core.userSearch(String(body.query || '')))
        }
        if (method === 'POST' && sub === '/assets') {
          const body = await readJsonBody(req)
          const bytes = Buffer.from(String(body.dataBase64 || ''), 'base64')
          return sendJson(res, 200, core.userAddAsset(String(body.name || 'file'), bytes))
        }
        let m = sub.match(/^\/notes\/([^/]+)\/revisions$/)
        if (method === 'GET' && m) {
          return sendJson(res, 200, core.userRevisions(decodeURIComponent(m[1])))
        }
        m = sub.match(/^\/notes\/([^/]+)\/restore$/)
        if (method === 'POST' && m) {
          const body = await readJsonBody(req)
          return sendJson(res, 200, core.userRestoreRevision(decodeURIComponent(m[1]), String(body.revision || '')))
        }
        if (method === 'GET' && sub === '/agents') return sendJson(res, 200, core.userListAgents())
        if (method === 'POST' && sub === '/agents') {
          const body = (await readJsonBody(req)) as unknown as CreateAgentInput
          return sendJson(res, 201, core.userCreateAgent(body))
        }
        m = sub.match(/^\/agents\/([^/]+)$/)
        if (method === 'PATCH' && m) {
          const body = await readJsonBody(req)
          return sendJson(res, 200, core.userUpdateAgent(decodeURIComponent(m[1]), body as never))
        }
        m = sub.match(/^\/agents\/([^/]+)\/revoke$/)
        if (method === 'POST' && m) {
          return sendJson(res, 200, core.userRevokeAgent(decodeURIComponent(m[1])))
        }
        if (method === 'GET' && sub === '/audit') {
          const limit = parseInt(url.searchParams.get('limit') || '200', 10) || 200
          return sendJson(res, 200, core.userListAudit(limit))
        }
        if (method === 'GET' && sub === '/notifications') {
          return sendJson(res, 200, core.userListNotifications())
        }
        if (method === 'POST' && sub === '/notifications/read') {
          core.userMarkNotificationsRead()
          return sendJson(res, 200, { ok: true })
        }
        if (method === 'GET' && sub === '/batches') return sendJson(res, 200, core.userListBatches())
        m = sub.match(/^\/batches\/([^/]+)\/approve$/)
        if (method === 'POST' && m) {
          return sendJson(res, 200, core.userApproveBatch(decodeURIComponent(m[1])))
        }
        m = sub.match(/^\/batches\/([^/]+)\/reject$/)
        if (method === 'POST' && m) {
          return sendJson(res, 200, core.userRejectBatch(decodeURIComponent(m[1])))
        }
        m = sub.match(/^\/batches\/([^/]+)\/undo$/)
        if (method === 'POST' && m) {
          return sendJson(res, 200, core.userUndoBatch(decodeURIComponent(m[1])))
        }
        if (method === 'POST' && sub === '/shutdown') {
          sendJson(res, 200, { ok: true })
          setTimeout(() => opts.onShutdown?.(), 20)
          return
        }
        throw new CoreError(404, 'NOT_FOUND', '找不到指定的內部端點')
      }

      // =====================================================================
      // Agent Public Local API (/api/v1/*)
      // =====================================================================
      if (!path.startsWith('/api/v1/')) {
        throw new CoreError(404, 'NOT_FOUND', '找不到指定的端點')
      }

      const agent = core.authenticate(parseBearer(req))
      const sub = path.slice('/api/v1'.length)
      const ifMatch = parseIfMatch(req)
      const idemKey = parseIdempotencyKey(req)

      if (method === 'GET' && sub === '/capabilities') {
        return sendJson(res, 200, core.agentCapabilities(agent))
      }

      // Folders
      if (method === 'GET' && sub === '/folders') {
        return sendJson(res, 200, { items: core.agentListFolders(agent) })
      }
      if (method === 'POST' && sub === '/folders') {
        const body = await readJsonBody(req)
        return sendJson(
          res,
          201,
          core.agentCreateFolder(
            agent,
            {
              title: String(body.title || ''),
              parent: body.parent ? String(body.parent) : undefined,
              private: Boolean(body.private),
            },
            idemKey,
          ),
        )
      }
      let m = sub.match(/^\/folders\/([^/]+)$/)
      if (m) {
        const fid = decodeURIComponent(m[1])
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          return sendJson(
            res,
            200,
            core.agentUpdateFolder(
              agent,
              fid,
              {
                ...(body.title !== undefined ? { title: String(body.title) } : {}),
                ...(body.parent !== undefined ? { parent: String(body.parent) } : {}),
                ...(body.pinned !== undefined ? { pinned: Boolean(body.pinned) } : {}),
              },
              ifMatch,
            ),
          )
        }
        if (method === 'DELETE') {
          return sendJson(res, 200, core.agentDeleteFolder(agent, fid))
        }
      }

      // Tags
      if (method === 'GET' && sub === '/tags') {
        return sendJson(res, 200, { items: core.agentListTags(agent) })
      }
      m = sub.match(/^\/tags\/([^/]+)$/)
      if (m) {
        const tag = decodeURIComponent(m[1])
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          return sendJson(res, 200, core.agentManageTag(agent, 'rename', tag, String(body.name || '')))
        }
        if (method === 'DELETE') {
          return sendJson(res, 200, core.agentManageTag(agent, 'delete', tag))
        }
      }

      // Search
      if (method === 'POST' && sub === '/search') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, core.agentSearch(agent, body as never))
      }

      // Notes
      if (method === 'GET' && sub === '/notes') {
        const limit = url.searchParams.get('limit') ? parseInt(url.searchParams.get('limit')!, 10) : undefined
        const folderId = url.searchParams.get('folderId') ?? undefined
        const tag = url.searchParams.get('tag') ?? undefined
        const cursor = url.searchParams.get('cursor') ?? undefined
        const archivedParam = url.searchParams.get('archived')
        const archived = archivedParam === null ? undefined : archivedParam === 'true'
        const includeTrash = url.searchParams.get('includeTrash') === 'true'
        return sendJson(
          res,
          200,
          core.agentListNotes(agent, { folderId, tag, archived, includeTrash, limit, cursor }),
        )
      }
      if (method === 'POST' && sub === '/notes') {
        const body = await readJsonBody(req)
        return sendJson(res, 201, core.agentCreateNote(agent, body as never, idemKey))
      }

      m = sub.match(/^\/notes\/([^/]+)$/)
      if (m) {
        const noteId = decodeURIComponent(m[1])
        if (method === 'GET') {
          const fmt = (url.searchParams.get('format') || 'json') as NoteFormat
          if (!['json', 'markdown', 'text', 'outline'].includes(fmt)) {
            throw new CoreError(422, 'INVALID_FORMAT', '不支援的格式，請使用 json、markdown、text 或 outline')
          }
          return sendJson(res, 200, core.agentReadNote(agent, noteId, fmt))
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          return sendJson(res, 200, core.agentUpdateNote(agent, noteId, body as never, ifMatch, idemKey))
        }
        if (method === 'DELETE') {
          return sendJson(res, 200, core.agentDeleteNote(agent, noteId, idemKey))
        }
      }

      // Blocks
      m = sub.match(/^\/notes\/([^/]+)\/blocks$/)
      if (m && method === 'GET') {
        return sendJson(res, 200, core.agentListBlocks(agent, decodeURIComponent(m[1])))
      }
      m = sub.match(/^\/notes\/([^/]+)\/blocks\/([^/]+)$/)
      if (m) {
        const noteId = decodeURIComponent(m[1])
        const blockId = decodeURIComponent(m[2])
        if (method === 'GET') {
          return sendJson(res, 200, core.agentReadBlock(agent, noteId, blockId))
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          return sendJson(res, 200, core.agentEditBlock(agent, noteId, blockId, body as never, ifMatch, idemKey))
        }
      }

      // Note operations
      m = sub.match(/^\/notes\/([^/]+)\/operations$/)
      if (m && method === 'POST') {
        const noteId = decodeURIComponent(m[1])
        const body = await readJsonBody(req)
        const ops = Array.isArray(body.operations) ? (body.operations as Array<Record<string, unknown>>) : []
        return sendJson(res, 200, core.agentApplyNoteOperations(agent, noteId, ops, ifMatch, idemKey))
      }

      // Revisions
      m = sub.match(/^\/notes\/([^/]+)\/revisions$/)
      if (m && method === 'GET') {
        return sendJson(res, 200, { items: core.agentListRevisions(agent, decodeURIComponent(m[1])) })
      }
      m = sub.match(/^\/notes\/([^/]+)\/revisions\/([^/]+)$/)
      if (m && method === 'GET') {
        return sendJson(res, 200, core.agentReadRevision(agent, decodeURIComponent(m[1]), decodeURIComponent(m[2])))
      }
      m = sub.match(/^\/notes\/([^/]+)\/restore$/)
      if (m && method === 'POST') {
        const body = await readJsonBody(req)
        return sendJson(
          res,
          200,
          core.agentRestoreRevision(agent, decodeURIComponent(m[1]), String(body.revision || '')),
        )
      }

      // Assets
      if (method === 'POST' && sub === '/assets') {
        const ct = String(req.headers['content-type'] || '')
        if (ct.includes('application/json')) {
          const body = await readJsonBody(req)
          const data = Buffer.from(String(body.dataBase64 || ''), 'base64')
          return sendJson(res, 201, core.agentUploadAsset(agent, String(body.name || 'asset.bin'), data))
        } else {
          const data = await readRawBody(req)
          const rawName = String(req.headers['x-filename'] || 'asset.bin')
          return sendJson(res, 201, core.agentUploadAsset(agent, decodeURIComponent(rawName), data))
        }
      }
      m = sub.match(/^\/assets\/([^/]+)$/)
      if (m && method === 'GET') {
        return sendJson(res, 200, core.agentReadAssetMeta(agent, decodeURIComponent(m[1])))
      }
      m = sub.match(/^\/assets\/([^/]+)\/content$/)
      if (m && method === 'GET') {
        const content = core.agentReadAssetContent(agent, decodeURIComponent(m[1]))
        res.writeHead(200, {
          'content-type': content.mime,
          'content-disposition': `inline; filename="${encodeURIComponent(content.name)}"`,
          'cache-control': 'no-store',
        })
        res.end(content.data)
        return
      }

      // Batches
      if (method === 'POST' && sub === '/batches') {
        const body = await readJsonBody(req)
        const mode = (body.mode || 'atomic') as BatchMode
        if (!['dry_run', 'atomic', 'best_effort'].includes(mode)) {
          throw new CoreError(422, 'INVALID_ARGUMENT', 'mode 必須為 dry_run、atomic 或 best_effort')
        }
        const out = core.agentSubmitBatch(agent, {
          mode,
          operations: body.operations as BatchOperation[] | undefined,
          previewId: body.previewId ? String(body.previewId) : undefined,
          idempotencyKey: idemKey || (body.idempotencyKey ? String(body.idempotencyKey) : undefined),
        })
        return sendJson(res, out.status, out.body)
      }
      m = sub.match(/^\/batches\/([^/]+)$/)
      if (m && method === 'GET') {
        return sendJson(res, 200, core.agentGetBatch(agent, decodeURIComponent(m[1])))
      }
      m = sub.match(/^\/batches\/([^/]+)\/undo$/)
      if (m && method === 'POST') {
        return sendJson(res, 200, core.agentUndoBatch(agent, decodeURIComponent(m[1])))
      }

      throw new CoreError(404, 'NOT_FOUND', '找不到指定的 API 端點')
    } catch (err) {
      sendError(res, err)
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? 0, host, () => {
      server.off('error', reject)
      const addr = server.address()
      if (addr && typeof addr === 'object') actualPort = addr.port
      resolve()
    })
  })

  return {
    server,
    host,
    port: actualPort,
    baseUrl: `http://${host}:${actualPort}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()))
      }),
  }
}
