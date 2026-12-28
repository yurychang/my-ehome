#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  apiRequest,
  checkCoreHealth,
  defaultDataDir,
  ensureCoreDaemon,
  loadCliToken,
  readCoreState,
  saveCliToken,
  stopCoreDaemon,
  streamRequest,
} from './client.ts'

// Exit codes per docs/api/cli.md:
// 0: success, 2: param/data error, 3: auth failure, 4: conflict/partial, 5: pending approval, 6: core unavailable
function exitCodeFromStatus(status: number, data?: unknown): number {
  if (status === 202) return 5
  if (status === 207) return 4
  if (status >= 200 && status < 300) return 0
  if (status === 401 || status === 403 || status === 404) return 3
  if (status === 409 || status === 412) return 4
  if (status === 400 || status === 422) return 2
  if (data && typeof data === 'object' && 'status' in data && (data as { status: string }).status === 'pending_approval') {
    return 5
  }
  return 2
}

type ParsedArgs = {
  positionals: string[]
  flags: Record<string, string | boolean>
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i]
    if (cur.startsWith('--')) {
      const eq = cur.indexOf('=')
      if (eq > 0) {
        flags[cur.slice(2, eq)] = cur.slice(eq + 1)
      } else {
        const key = cur.slice(2)
        const next = argv[i + 1]
        if (
          next !== undefined &&
          !next.startsWith('--') &&
          !['json', 'help', 'stdin', 'private', 'archived', 'include-trash', 'dry-run', 'unchecked'].includes(key)
        ) {
          flags[key] = next
          i++
        } else {
          flags[key] = true
        }
      }
    } else if (cur === '-h') {
      flags.help = true
    } else {
      positionals.push(cur)
    }
  }
  return { positionals, flags }
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function printHelp(topic?: string) {
  const main = `ehome — My EHome 本機命令列工具

用法:
  ehome <command> [subcommand] [options]

命令群組:
  capabilities                                探索版本、格式與授權摘要
  search <query> [--limit N] [--folder ID]    於授權投影後搜尋筆記
  note list|read|create|update|delete         筆記讀寫操作
  block list|read|replace-text|replace|move   區塊精準編輯
  folder list|create|rename|delete            資料夾操作
  tag list|rename|delete                      標籤操作
  asset upload|info|download                  附件操作
  file add <FILE> [--folder ID] [--title T] [--description D] [--tags a,b] [--private]
                                              放入獨立檔案
  file replace <FILE_ID> <FILE> [--revision R]
                                              取代檔案內容並保留嵌入
  revision list|read|restore                  版本歷史與還原
  batch apply|status|undo                     批次預覽、執行與復原
  export <markdown|json|zip> [--out FILE]     依授權投影匯出筆記
  import <markdown|json|zip> <FILE>           預覽或匯入筆記（--dry-run, --policy）
  auth set-profile|status                     設定本機 Agent 憑證（由標準輸入讀取）
  service status|start|stop                   本機核心常駐服務控制

共用選項:
  --json               以 JSON 輸出至標準輸出
  --dir <path>         指定資料目錄
  --profile <name>     指定本機 Agent 設定檔
  --url <url>          指定本機核心位址
  --help, -h           顯示說明

結束碼:
  0 成功 | 2 參數或資料錯誤 | 3 授權失敗 | 4 衝突或部分失敗 | 5 待本人確認 | 6 核心不可用
`
  if (!topic) {
    process.stdout.write(main)
    return
  }
  process.stdout.write(`說明 (${topic}):\n\n${main}`)
}

function out(data: unknown, asJson: boolean) {
  if (asJson) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n')
  } else if (typeof data === 'string') {
    process.stdout.write(data + (data.endsWith('\n') ? '' : '\n'))
  } else {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n')
  }
}

async function run() {
  const { positionals, flags } = parseArgs(process.argv.slice(2))
  const asJson = Boolean(flags.json)
  const cmd = positionals[0]

  if (!cmd || flags.help) {
    printHelp(cmd)
    process.exit(0)
  }

  const dataDir = resolve(typeof flags.dir === 'string' ? flags.dir : defaultDataDir())
  const profile = typeof flags.profile === 'string' ? flags.profile : undefined

  // Local auth commands (no core connection needed)
  if (cmd === 'auth') {
    const sub = positionals[1]
    if (sub === 'set-profile') {
      const name = profile || positionals[2] || 'default'
      const raw = (await readStdinText()).trim()
      if (!raw) {
        process.stderr.write('請透過標準輸入提供 Agent Bearer 憑證，避免寫入命令歷史。\n')
        process.exit(2)
      }
      saveCliToken(dataDir, name, raw)
      out({ ok: true, profile: name }, asJson)
      process.exit(0)
    }
    if (sub === 'status') {
      const tok = loadCliToken(dataDir, profile)
      out({ configured: Boolean(tok), profile: profile || 'default', source: process.env.EHOME_TOKEN ? 'env' : 'profile' }, asJson)
      process.exit(0)
    }
    printHelp('auth')
    process.exit(2)
  }

  // Service management commands
  if (cmd === 'service') {
    const sub = positionals[1] || 'status'
    if (sub === 'status') {
      const state = readCoreState(dataDir)
      const alive = state ? await checkCoreHealth(state.baseUrl) : false
      out({ running: alive, ...(alive && state ? { pid: state.pid, baseUrl: state.baseUrl, dataDir: state.dataDir } : { dataDir }) }, asJson)
      process.exit(alive ? 0 : 6)
    }
    if (sub === 'start') {
      try {
        const state = await ensureCoreDaemon(dataDir)
        out({ running: true, pid: state.pid, baseUrl: state.baseUrl, dataDir: state.dataDir }, asJson)
        process.exit(0)
      } catch (e) {
        process.stderr.write((e instanceof Error ? e.message : String(e)) + '\n')
        process.exit(6)
      }
    }
    if (sub === 'stop') {
      const stopped = await stopCoreDaemon(dataDir)
      out({ stopped }, asJson)
      process.exit(0)
    }
    printHelp('service')
    process.exit(2)
  }

  // Ensure connection to local core
  let baseUrl = typeof flags.url === 'string' ? flags.url : process.env.EHOME_URL || ''
  if (!baseUrl) {
    try {
      const state = await ensureCoreDaemon(dataDir)
      baseUrl = state.baseUrl
    } catch (e) {
      process.stderr.write((e instanceof Error ? e.message : String(e)) + '\n')
      process.exit(6)
    }
  }
  const token = loadCliToken(dataDir, profile)
  const headers: Record<string, string> = {}
  if (typeof flags.revision === 'string') headers['if-match'] = `"${flags.revision}"`
  if (typeof flags['idempotency-key'] === 'string') headers['idempotency-key'] = flags['idempotency-key']

  try {
    let res: { status: number; ok: boolean; data: unknown; buffer?: Buffer }

    if (cmd === 'capabilities') {
      res = await apiRequest(baseUrl, token, 'GET', '/api/v1/capabilities')
    } else if (cmd === 'search') {
      const q = positionals[1] || ''
      res = await apiRequest(baseUrl, token, 'POST', '/api/v1/search', {
        body: {
          query: q,
          filter: {
            ...(typeof flags.folder === 'string' ? { folderId: flags.folder } : {}),
            ...(typeof flags.tag === 'string' ? { tag: flags.tag } : {}),
            ...(typeof flags.type === 'string' ? { blockType: flags.type } : {}),
            ...(flags.unchecked ? { hasUnchecked: true } : {}),
            ...(flags.archived ? { archived: true } : {}),
            ...(flags['include-trash'] ? { includeTrash: true } : {}),
          },
          limit: typeof flags.limit === 'string' ? parseInt(flags.limit, 10) : undefined,
          cursor: typeof flags.cursor === 'string' ? flags.cursor : undefined,
        },
      })
    } else if (cmd === 'folder') {
      const sub = positionals[1]
      if (sub === 'list') res = await apiRequest(baseUrl, token, 'GET', '/api/v1/folders')
      else if (sub === 'create') {
        const title = positionals[2] || (flags.stdin ? (await readStdinText()).trim() : '')
        res = await apiRequest(baseUrl, token, 'POST', '/api/v1/folders', {
          headers,
          body: { title, parent: typeof flags.parent === 'string' ? flags.parent : undefined, private: Boolean(flags.private) },
        })
      } else if (sub === 'rename') {
        res = await apiRequest(baseUrl, token, 'PATCH', `/api/v1/folders/${encodeURIComponent(positionals[2] || '')}`, {
          headers,
          body: { title: positionals[3] || '' },
        })
      } else if (sub === 'delete') {
        res = await apiRequest(baseUrl, token, 'DELETE', `/api/v1/folders/${encodeURIComponent(positionals[2] || '')}`)
      } else {
        printHelp('folder')
        process.exit(2)
      }
    } else if (cmd === 'tag') {
      const sub = positionals[1]
      if (sub === 'list') res = await apiRequest(baseUrl, token, 'GET', '/api/v1/tags')
      else if (sub === 'rename') {
        res = await apiRequest(baseUrl, token, 'PATCH', `/api/v1/tags/${encodeURIComponent(positionals[2] || '')}`, {
          body: { name: positionals[3] || '' },
        })
      } else if (sub === 'delete') {
        res = await apiRequest(baseUrl, token, 'DELETE', `/api/v1/tags/${encodeURIComponent(positionals[2] || '')}`)
      } else if (sub === 'merge') {
        res = await apiRequest(baseUrl, token, 'POST', '/api/v1/tags/merge', {
          body: { from: positionals[2] || '', to: positionals[3] || '' },
        })
      } else {
        printHelp('tag')
        process.exit(2)
      }
    } else if (cmd === 'note') {
      const sub = positionals[1]
      if (sub === 'list') {
        const qs = new URLSearchParams()
        if (typeof flags.folder === 'string') qs.set('folderId', flags.folder)
        if (typeof flags.tag === 'string') qs.set('tag', flags.tag)
        if (typeof flags.limit === 'string') qs.set('limit', flags.limit)
        if (typeof flags.cursor === 'string') qs.set('cursor', flags.cursor)
        res = await apiRequest(baseUrl, token, 'GET', `/api/v1/notes?${qs}`)
      } else if (sub === 'read') {
        const id = positionals[2] || ''
        const fmt = typeof flags.format === 'string' ? flags.format : 'json'
        res = await apiRequest(baseUrl, token, 'GET', `/api/v1/notes/${encodeURIComponent(id)}?format=${encodeURIComponent(fmt)}`)
        if (res.ok && !asJson && (fmt === 'markdown' || fmt === 'text')) {
          out((res.data as { content: string }).content, false)
          process.exit(0)
        }
      } else if (sub === 'create') {
        let body: Record<string, unknown>
        if (flags.stdin) {
          const raw = await readStdinText()
          try {
            body = JSON.parse(raw)
          } catch {
            body = {
              title: typeof flags.title === 'string' ? flags.title : '',
              blocks: [{ type: 'p', text: raw, private: Boolean(flags.private) }],
            }
          }
        } else {
          body = {
            title: typeof flags.title === 'string' ? flags.title : positionals[2] || '',
            parent: typeof flags.parent === 'string' ? flags.parent : undefined,
            private: Boolean(flags.private),
            ...(typeof flags.text === 'string' ? { blocks: [{ type: 'p', text: flags.text, private: Boolean(flags.private) }] } : {}),
          }
        }
        res = await apiRequest(baseUrl, token, 'POST', '/api/v1/notes', { headers, body })
      } else if (sub === 'update') {
        const id = positionals[2] || ''
        const body: Record<string, unknown> = {}
        if (typeof flags.title === 'string') body.title = flags.title
        if (typeof flags.parent === 'string') body.parent = flags.parent
        if (flags.archived) body.archived = true
        res = await apiRequest(baseUrl, token, 'PATCH', `/api/v1/notes/${encodeURIComponent(id)}`, { headers, body })
      } else if (sub === 'delete') {
        const id = positionals[2] || ''
        res = await apiRequest(baseUrl, token, 'DELETE', `/api/v1/notes/${encodeURIComponent(id)}`, { headers })
      } else if (sub === 'backlinks') {
        const id = positionals[2] || ''
        res = await apiRequest(baseUrl, token, 'GET', `/api/v1/notes/${encodeURIComponent(id)}/backlinks`)
      } else {
        printHelp('note')
        process.exit(2)
      }
    } else if (cmd === 'block') {
      const sub = positionals[1]
      const noteId = positionals[2] || ''
      const blockId = positionals[3] || ''
      if (sub === 'list') {
        res = await apiRequest(baseUrl, token, 'GET', `/api/v1/notes/${encodeURIComponent(noteId)}/blocks`)
      } else if (sub === 'read') {
        res = await apiRequest(baseUrl, token, 'GET', `/api/v1/notes/${encodeURIComponent(noteId)}/blocks/${encodeURIComponent(blockId)}`)
      } else if (sub === 'replace-text') {
        const replacement = flags.stdin ? await readStdinText() : String(flags.with ?? '')
        res = await apiRequest(
          baseUrl,
          token,
          'PATCH',
          `/api/v1/notes/${encodeURIComponent(noteId)}/blocks/${encodeURIComponent(blockId)}`,
          {
            headers,
            body: {
              action: 'replace_text',
              match: String(flags.match ?? ''),
              replacement,
              revision: typeof flags.revision === 'string' ? flags.revision : undefined,
            },
          },
        )
      } else if (sub === 'replace') {
        const text = flags.stdin ? await readStdinText() : String(flags.text ?? '')
        res = await apiRequest(
          baseUrl,
          token,
          'PATCH',
          `/api/v1/notes/${encodeURIComponent(noteId)}/blocks/${encodeURIComponent(blockId)}`,
          {
            headers,
            body: {
              action: 'replace_block',
              text,
              revision: typeof flags.revision === 'string' ? flags.revision : undefined,
            },
          },
        )
      } else if (sub === 'move') {
        res = await apiRequest(
          baseUrl,
          token,
          'PATCH',
          `/api/v1/notes/${encodeURIComponent(noteId)}/blocks/${encodeURIComponent(blockId)}`,
          {
            headers,
            body: {
              action: 'move_block',
              targetBlockId: String(flags.target || ''),
              position: flags.position === 'after' ? 'after' : 'before',
              revision: typeof flags.revision === 'string' ? flags.revision : undefined,
            },
          },
        )
      } else {
        printHelp('block')
        process.exit(2)
      }
    } else if (cmd === 'asset') {
      const sub = positionals[1]
      if (sub === 'upload') {
        const filePath = positionals[2]
        if (!filePath) {
          process.stderr.write('請指定要上傳的檔案路徑。\n')
          process.exit(2)
        }
        res = await streamRequest(baseUrl, token, 'POST', '/api/v1/assets', { file: filePath })
      } else if (sub === 'info') {
        res = await apiRequest(baseUrl, token, 'GET', `/api/v1/assets/${encodeURIComponent(positionals[2] || '')}`)
      } else if (sub === 'download') {
        const assetId = positionals[2] || ''
        const dest = positionals[3] || typeof flags.out === 'string' ? String(positionals[3] || flags.out) : ''
        res = await streamRequest(baseUrl, token, 'GET', `/api/v1/assets/${encodeURIComponent(assetId)}/content`, {
          out: dest || process.stdout,
        })
        if (res.ok) process.exit(0)
      } else {
        printHelp('asset')
        process.exit(2)
      }
    } else if (cmd === 'file') {
      const sub = positionals[1]
      const filePath = sub === 'add' ? positionals[2] : positionals[3]
      if ((sub !== 'add' && sub !== 'replace') || !filePath) {
        printHelp('file')
        process.exit(2)
      }
      res = await streamRequest(baseUrl, token, 'POST', '/api/v1/assets', { file: filePath })
      if (res.ok) {
        const body = { assetId: (res.data as { id: string }).id, name: basename(filePath) }
        const text = (key: string) => (typeof flags[key] === 'string' ? String(flags[key]) : undefined)
        res =
          sub === 'add'
            ? await apiRequest(baseUrl, token, 'POST', '/api/v1/files', {
                headers,
                body: {
                  ...body,
                  parent: text('folder'),
                  title: text('title'),
                  description: text('description'),
                  tags: text('tags')
                    ?.split(',')
                    .map((t) => t.trim())
                    .filter(Boolean),
                  private: Boolean(flags.private),
                },
              })
            : await apiRequest(baseUrl, token, 'PUT', `/api/v1/files/${encodeURIComponent(positionals[2])}/content`, {
                headers,
                body,
              })
      }
    } else if (cmd === 'revision') {
      const sub = positionals[1]
      const noteId = positionals[2] || ''
      if (sub === 'list') {
        res = await apiRequest(baseUrl, token, 'GET', `/api/v1/notes/${encodeURIComponent(noteId)}/revisions`)
      } else if (sub === 'read') {
        const rev = positionals[3] || ''
        res = await apiRequest(baseUrl, token, 'GET', `/api/v1/notes/${encodeURIComponent(noteId)}/revisions/${encodeURIComponent(rev)}`)
      } else if (sub === 'restore') {
        const rev = positionals[3] || ''
        res = await apiRequest(baseUrl, token, 'POST', `/api/v1/notes/${encodeURIComponent(noteId)}/restore`, {
          body: { revision: rev },
        })
      } else {
        printHelp('revision')
        process.exit(2)
      }
    } else if (cmd === 'batch') {
      const sub = positionals[1]
      if (sub === 'apply') {
        const src = positionals[2]
        const mode = typeof flags.mode === 'string' ? flags.mode : 'atomic'
        const previewId = typeof flags['preview-id'] === 'string' ? flags['preview-id'] : undefined
        let operations: unknown
        if (src === '-' || flags.stdin) {
          const parsed = JSON.parse(await readStdinText())
          operations = Array.isArray(parsed) ? parsed : parsed.operations
        } else if (src) {
          const parsed = JSON.parse(readFileSync(src, 'utf8'))
          operations = Array.isArray(parsed) ? parsed : parsed.operations
        }
        res = await apiRequest(baseUrl, token, 'POST', '/api/v1/batches', {
          headers,
          body: { mode, operations, previewId },
        })
      } else if (sub === 'status') {
        res = await apiRequest(baseUrl, token, 'GET', `/api/v1/batches/${encodeURIComponent(positionals[2] || '')}`)
      } else if (sub === 'undo') {
        res = await apiRequest(baseUrl, token, 'POST', `/api/v1/batches/${encodeURIComponent(positionals[2] || '')}/undo`)
      } else {
        printHelp('batch')
        process.exit(2)
      }
    } else if (cmd === 'export') {
      const fmt = positionals[1] || 'json'
      const noteIds =
        typeof flags.notes === 'string'
          ? flags.notes
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined
      const body = { format: fmt, noteIds, includeTrash: Boolean(flags['include-trash']) }
      if (typeof flags.out === 'string') {
        const got = await streamRequest(baseUrl, token, 'POST', '/api/v1/exports', {
          body: { ...body, raw: true },
          out: flags.out,
        })
        res = got
        if (got.ok) {
          const count = (key: string) => Number(got.headers[`x-${key}-count`]) || 0
          out(
            {
              ok: true,
              out: flags.out,
              format: fmt,
              noteCount: count('note'),
              fileCount: count('file'),
              assetCount: count('asset'),
              missingCount: count('missing'),
            },
            asJson,
          )
          process.exit(0)
        }
      } else res = await apiRequest(baseUrl, token, 'POST', '/api/v1/exports', { body })
    } else if (cmd === 'import') {
      const fmt = positionals[1] || 'json'
      const filePath = positionals[2]
      const policy = typeof flags.policy === 'string' ? flags.policy : 'keep_both'
      const targetFolderId = typeof flags.folder === 'string' ? flags.folder : undefined
      const dryRun = Boolean(flags['dry-run'])
      if (filePath === '-' || flags.stdin) {
        res = await apiRequest(baseUrl, token, 'POST', '/api/v1/imports', {
          body: { format: fmt, content: await readStdinText(), policy, targetFolderId, dryRun },
        })
      } else if (filePath) {
        const query = new URLSearchParams({ format: fmt, policy, dryRun: String(dryRun) })
        if (targetFolderId) query.set('targetFolderId', targetFolderId)
        res = await streamRequest(baseUrl, token, 'POST', `/api/v1/imports?${query}`, { file: filePath })
      } else {
        process.stderr.write('請指定要匯入的檔案路徑或使用 --stdin。\n')
        process.exit(2)
      }
    } else {
      process.stderr.write(`未知命令: ${cmd}\n`)
      process.exit(2)
    }

    const code = exitCodeFromStatus(res.status, res.data)
    if (asJson || code === 0 || code === 5 || res.status === 207) {
      out(res.data, asJson)
    }
    if (code !== 0 && !asJson) {
      const errObj = (res.data as { error?: { code?: string; message?: string; hint?: string } })?.error
      const msg = errObj ? `[${errObj.code}] ${errObj.message}${errObj.hint ? ' — ' + errObj.hint : ''}` : JSON.stringify(res.data)
      process.stderr.write(msg + '\n')
    }
    process.exit(code)
  } catch (err) {
    process.stderr.write(`核心無法連線或發生錯誤: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(6)
  }
}

run()
