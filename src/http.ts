import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parseRange } from './asset-response.ts'
import { CoreError, CoreService } from './core.ts'
import type { GoogleTokens } from './google-oauth.ts'
import type {
  BatchMode,
  BatchOperation,
  CompoundSearchFilter,
  CreateAgentInput,
  ExportFormat,
  ImportConflictPolicy,
  Library,
  QuickNoteDraft,
  SyncConfig,
  SyncConflictResolution,
  SyncInitialMode,
} from './model.ts'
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

function uploadName(req: IncomingMessage): string {
  const raw = String(req.headers['x-filename'] || 'file')
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

async function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  file: { path: string; mime: string; name: string },
) {
  const { size } = await stat(file.path)
  const part = parseRange(req.headers.range, size)
  if (part === null) {
    res.writeHead(416, { 'content-range': `bytes */${size}` })
    res.end()
    return
  }
  const [start, end] = part || [0, size - 1]
  res.writeHead(part ? 206 : 200, {
    'content-type': file.mime,
    'content-length': end - start + 1,
    'content-disposition': `inline; filename="${encodeURIComponent(file.name)}"`,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    ...(part ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
  })
  if (!size) {
    res.end()
    return
  }
  // 對方提前中斷時只需關閉來源檔案
  await pipeline(createReadStream(file.path, { start, end }), res).catch(() => res.destroy())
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
        return sendJson(res, 200, { ok: true, pid: process.pid, version: '0.5.0' })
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
        if (method === 'GET' && sub === '/ping') {
          return sendJson(res, 200, { ok: true, pid: process.pid, version: '0.5.0' })
        }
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
          const size = Number(req.headers['content-length']) || 0
          return sendJson(res, 200, await core.userAddAssetStream(uploadName(req), req, size))
        }
        if (method === 'POST' && sub === '/assets/from-path') {
          const body = await readJsonBody(req)
          return sendJson(res, 200, await core.userAddAssetPath(String(body.path || ''), String(body.name || 'file')))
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
        // Phase 3 Internal Sync, External Watch, Index Rebuild & Exchange
        if (method === 'GET' && sub === '/sync/config') {
          return sendJson(res, 200, core.userSyncGetConfig())
        }
        if (method === 'GET' && sub === '/sync/status') {
          return sendJson(res, 200, core.userSyncStatus())
        }
        if (method === 'POST' && sub === '/sync/preview') {
          const body = (await readJsonBody(req)) as unknown as SyncConfig
          return sendJson(res, 200, await core.userSyncPreview(body))
        }
        if (method === 'POST' && sub === '/sync/connect') {
          const body = await readJsonBody(req)
          return sendJson(
            res,
            200,
            await core.userSyncConnect(
              body.config as SyncConfig,
              (body.mode || 'merge') as SyncInitialMode,
            ),
          )
        }
        if (method === 'POST' && sub === '/sync/gdrive/auth') {
          const body = (await readJsonBody(req)) as unknown as GoogleTokens
          return sendJson(res, 200, await core.userSyncSetGDriveAuth(body))
        }
        if (method === 'POST' && sub === '/sync/disconnect') {
          return sendJson(res, 200, core.userSyncDisconnect())
        }
        if (method === 'POST' && sub === '/sync/run') {
          return sendJson(res, 200, await core.userSyncRun())
        }
        if (method === 'POST' && sub === '/sync/pause') {
          return sendJson(res, 200, core.userSyncPause())
        }
        if (method === 'POST' && sub === '/sync/resume') {
          return sendJson(res, 200, await core.userSyncResume())
        }
        if (method === 'PATCH' && sub === '/sync/options') {
          const body = await readJsonBody(req)
          return sendJson(res, 200, core.userSyncUpdateOptions(body as never))
        }
        if (method === 'GET' && sub === '/sync/conflicts') {
          return sendJson(res, 200, core.userSyncConflicts())
        }
        m = sub.match(/^\/sync\/conflicts\/([^/]+)\/resolve$/)
        if (method === 'POST' && m) {
          const body = (await readJsonBody(req)) as unknown as SyncConflictResolution
          return sendJson(res, 200, core.userSyncResolveConflict(decodeURIComponent(m[1]), body))
        }
        if (method === 'GET' && sub === '/sync/recovery-points') {
          return sendJson(res, 200, core.userSyncRecoveryPoints())
        }
        m = sub.match(/^\/sync\/recovery-points\/([^/]+)\/restore$/)
        if (method === 'POST' && m) {
          return sendJson(res, 200, core.userSyncRestoreRecoveryPoint(decodeURIComponent(m[1])))
        }
        m = sub.match(/^\/sync\/assets\/([^/]+)\/download$/)
        if (method === 'POST' && m) {
          return sendJson(res, 200, await core.userSyncDownloadAsset(decodeURIComponent(m[1])))
        }
        if (method === 'POST' && sub === '/assets/local-status') {
          const body = await readJsonBody(req)
          const hashes = Array.isArray(body.hashes) ? body.hashes.map(String) : []
          return sendJson(res, 200, core.userAssetLocalStatus(hashes))
        }
        if (method === 'GET' && sub === '/external/issues') {
          return sendJson(res, 200, core.userListExternalIssues())
        }
        if (method === 'POST' && sub === '/external/scan') {
          return sendJson(res, 200, core.userCheckExternalChanges())
        }
        m = sub.match(/^\/external\/issues\/([^/]+)\/dismiss$/)
        if (method === 'POST' && m) {
          core.userDismissExternalIssue(decodeURIComponent(m[1]))
          return sendJson(res, 200, { ok: true })
        }
        if (method === 'POST' && sub === '/system/rebuild-index') {
          return sendJson(res, 200, core.userRebuildIndex())
        }
        if (method === 'POST' && sub === '/exchange/export') {
          const body = await readJsonBody(req)
          return sendJson(res, 200, await core.userExportFile(body.format as ExportFormat, String(body.path || '')))
        }
        m = sub.match(/^\/exchange\/import\/(preview|apply)$/)
        if (method === 'POST' && m) {
          const body = await readJsonBody(req)
          const format = body.format as ExportFormat
          const path = String(body.path || '')
          return sendJson(
            res,
            200,
            m[1] === 'preview'
              ? await core.userPreviewImportFile(format, path, basename(path))
              : await core.userApplyImportFile(format, path, body.policy as ImportConflictPolicy, basename(path)),
          )
        }
        // Phase 4 Internal: Compound Search, Saved Searches, Templates, Backlinks, Tags, Quick Note
        if (method === 'POST' && sub === '/search/compound') {
          const body = await readJsonBody(req)
          return sendJson(
            res,
            200,
            core.userCompoundSearch(String(body.query || ''), (body.filter || {}) as CompoundSearchFilter),
          )
        }
        if (method === 'GET' && sub === '/saved-searches') {
          return sendJson(res, 200, core.userSavedSearchesList())
        }
        if (method === 'POST' && sub === '/saved-searches') {
          const body = await readJsonBody(req)
          return sendJson(
            res,
            201,
            core.userSavedSearchesSave({
              name: String(body.name || ''),
              query: String(body.query || ''),
              filter: (body.filter || {}) as CompoundSearchFilter,
            }),
          )
        }
        m = sub.match(/^\/saved-searches\/([^/]+)$/)
        if (method === 'DELETE' && m) {
          core.userSavedSearchesDelete(decodeURIComponent(m[1]))
          return sendJson(res, 200, { ok: true })
        }
        if (method === 'GET' && sub === '/templates') {
          return sendJson(res, 200, core.userTemplatesList())
        }
        if (method === 'POST' && sub === '/templates') {
          const body = await readJsonBody(req)
          return sendJson(res, 201, core.userTemplatesCreate(body as never))
        }
        m = sub.match(/^\/templates\/([^/]+)$/)
        if (method === 'PUT' && m) {
          const body = await readJsonBody(req)
          return sendJson(res, 200, core.userTemplatesUpdate(decodeURIComponent(m[1]), body as never))
        }
        if (method === 'DELETE' && m) {
          core.userTemplatesDelete(decodeURIComponent(m[1]))
          return sendJson(res, 200, { ok: true })
        }
        m = sub.match(/^\/templates\/([^/]+)\/apply$/)
        if (method === 'POST' && m) {
          const body = await readJsonBody(req)
          return sendJson(res, 200, core.userTemplatesApply(decodeURIComponent(m[1]), body as never))
        }
        m = sub.match(/^\/notes\/([^/]+)\/backlinks$/)
        if (method === 'GET' && m) {
          return sendJson(res, 200, core.userBacklinks(decodeURIComponent(m[1])))
        }
        if (method === 'POST' && sub === '/tags/merge') {
          const body = await readJsonBody(req)
          return sendJson(res, 200, core.userMergeTags(String(body.from || ''), String(body.to || '')))
        }
        if (method === 'GET' && sub === '/quick-draft') {
          return sendJson(res, 200, core.userQuickDraftLoad())
        }
        if (method === 'PUT' && sub === '/quick-draft') {
          const body = (await readJsonBody(req)) as unknown as QuickNoteDraft
          core.userQuickDraftSave(body)
          return sendJson(res, 200, { ok: true })
        }
        if (method === 'DELETE' && sub === '/quick-draft') {
          core.userQuickDraftClear()
          return sendJson(res, 200, { ok: true })
        }
        if (method === 'POST' && sub === '/quick-commit') {
          const body = (await readJsonBody(req)) as unknown as QuickNoteDraft
          return sendJson(res, 201, core.userQuickCommit(body))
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
          const size = Number(req.headers['content-length']) || 0
          return sendJson(res, 201, await core.agentUploadAssetStream(agent, uploadName(req), req, size))
        }
      }
      m = sub.match(/^\/assets\/([^/]+)$/)
      if (m && method === 'GET') {
        return sendJson(res, 200, core.agentReadAssetMeta(agent, decodeURIComponent(m[1])))
      }
      m = sub.match(/^\/assets\/([^/]+)\/content$/)
      if (m && method === 'GET') {
        return await sendFile(req, res, core.agentReadAssetContent(agent, decodeURIComponent(m[1])))
      }

      // Files
      if (method === 'POST' && sub === '/files') {
        const body = await readJsonBody(req)
        return sendJson(res, 201, core.agentCreateFile(agent, body as never, idemKey))
      }
      m = sub.match(/^\/files\/([^/]+)\/content$/)
      if (m && method === 'PUT') {
        const body = await readJsonBody(req)
        return sendJson(
          res,
          200,
          core.agentReplaceFile(agent, decodeURIComponent(m[1]), body as never, ifMatch, idemKey),
        )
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

      // Phase 3: Agent Exports & Imports (strictly authorized)
      if (method === 'POST' && sub === '/exports') {
        const body = await readJsonBody(req)
        const format = (body.format || 'json') as ExportFormat
        const noteIds = Array.isArray(body.noteIds) ? body.noteIds.map(String) : undefined
        const opts = { format, noteIds, includeTrash: Boolean(body.includeTrash) }
        if (body.raw === true || req.headers.accept === 'application/octet-stream') {
          return await core.agentExportStream(agent, opts, async (file, out) => {
            const { size } = await stat(file)
            res.writeHead(200, {
              'content-type': out.mime,
              'content-length': size,
              'content-disposition': `attachment; filename="${encodeURIComponent(out.filename)}"`,
              'cache-control': 'no-store',
              'x-note-count': out.noteCount,
              'x-file-count': out.fileCount,
              'x-asset-count': out.assetCount,
              'x-missing-count': out.missing.length,
            })
            await pipeline(createReadStream(file), res).catch(() => res.destroy())
          })
        }
        const out = core.agentExport(agent, opts)
        return sendJson(res, 200, {
          format: out.format,
          filename: out.filename,
          mime: out.mime,
          noteCount: out.noteCount,
          fileCount: out.fileCount,
          assetCount: out.assetCount,
          missing: out.missing,
          ...(format !== 'zip' ? { content: out.data.toString('utf8') } : {}),
          dataBase64: out.data.toString('base64'),
        })
      }

      if (method === 'POST' && sub === '/imports') {
        if (String(req.headers['content-type'] || '').includes('application/octet-stream')) {
          const q = url.searchParams
          const out = await core.agentImportStream(
            agent,
            {
              format: (q.get('format') || 'zip') as ExportFormat,
              policy: (q.get('policy') || undefined) as ImportConflictPolicy | undefined,
              targetFolderId: q.get('targetFolderId') || undefined,
              dryRun: q.get('dryRun') === 'true',
              filename: req.headers['x-filename'] ? uploadName(req) : undefined,
            },
            req,
          )
          return sendJson(res, out.dryRun ? 200 : 201, out)
        }
        const body = await readJsonBody(req)
        const format = (body.format || 'json') as ExportFormat
        const rawData =
          typeof body.dataBase64 === 'string'
            ? Buffer.from(body.dataBase64, 'base64')
            : typeof body.content === 'string'
              ? body.content
              : Buffer.alloc(0)
        const out = core.agentImport(agent, {
          format,
          data: rawData,
          policy: body.policy as ImportConflictPolicy | undefined,
          targetFolderId: body.targetFolderId ? String(body.targetFolderId) : undefined,
          dryRun: Boolean(body.dryRun),
          filename: body.filename ? String(body.filename) : undefined,
        })
        return sendJson(res, out.dryRun ? 200 : 201, out)
      }

      // Phase 4: Backlinks, Templates, Saved Searches, Tag Merge
      m = sub.match(/^\/notes\/([^/]+)\/backlinks$/)
      if (m && method === 'GET') {
        return sendJson(res, 200, { items: core.agentBacklinks(agent, decodeURIComponent(m[1])) })
      }
      if (method === 'GET' && sub === '/templates') {
        return sendJson(res, 200, { items: core.agentListTemplates(agent) })
      }
      m = sub.match(/^\/templates\/([^/]+)\/apply$/)
      if (m && method === 'POST') {
        const body = await readJsonBody(req)
        return sendJson(res, 201, core.agentApplyTemplate(agent, decodeURIComponent(m[1]), body as never))
      }
      if (method === 'GET' && sub === '/saved-searches') {
        return sendJson(res, 200, { items: core.agentListSavedSearches(agent) })
      }
      if (method === 'POST' && sub === '/tags/merge') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, core.agentMergeTags(agent, String(body.from || ''), String(body.to || '')))
      }

      throw new CoreError(404, 'NOT_FOUND', '找不到指定的 API 端點')
    } catch (err) {
      if (res.headersSent) res.destroy()
      else sendError(res, err)
    }
  })
  // 大檔案傳輸可能超過預設的五分鐘
  server.requestTimeout = 0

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
