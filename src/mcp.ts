import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import {
  apiRequest,
  defaultDataDir,
  ensureCoreDaemon,
  loadCliToken,
} from './client.ts'

type RpcRequest = {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

const TOOLS = [
  {
    name: 'capabilities',
    description:
      '[唯讀] 探索 My EHome 核心版本、支援格式、大量操作確認門檻與目前 Agent 的授權摘要。不需要筆記 ID。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_folders',
    description: '[唯讀] 列出目前 Agent 有權查看的資料夾清單與可見筆記數。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'search_notes',
    description:
      '[唯讀] 搜尋授權可見的筆記內容與標籤（支援條件篩選與分頁游標 cursor，自動套用隱私投影，私密原文不參與比對）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜尋關鍵字' },
        folder_id: { type: 'string', description: '限定資料夾 ID' },
        tag: { type: 'string', description: '限定標籤名稱' },
        archived: { type: 'boolean', description: '篩選封存狀態' },
        include_trash: { type: 'boolean', description: '是否包含垃圾桶（需 readTrash 權限）' },
        limit: { type: 'number', description: '每頁筆數（1–100）' },
        cursor: { type: 'string', description: '分頁游標' },
      },
    },
  },
  {
    name: 'read_note',
    description:
      '[唯讀] 讀取單篇筆記內容。支援 format: json（精準操作）、outline（大綱探索）、markdown、text。建議先讀 outline 再讀必要區塊。',
    inputSchema: {
      type: 'object',
      required: ['note_id'],
      properties: {
        note_id: { type: 'string' },
        format: { type: 'string', enum: ['json', 'outline', 'markdown', 'text'] },
      },
    },
  },
  {
    name: 'read_block',
    description: '[唯讀] 讀取單一區塊的可見投影與目前修訂版本（含私密佔位符）。',
    inputSchema: {
      type: 'object',
      required: ['note_id', 'block_id'],
      properties: {
        note_id: { type: 'string' },
        block_id: { type: 'string' },
      },
    },
  },
  {
    name: 'create_note',
    description:
      '[寫入] 建立新筆記（需 createNote 權限；若含私密區段或私密筆記另需 createPrivate，無 readPrivate 時回應不回顯原文）。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        parent: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        private: { type: 'boolean' },
        blocks: { type: 'array', items: { type: 'object' } },
        idempotency_key: { type: 'string' },
      },
    },
  },
  {
    name: 'edit_block',
    description:
      '[寫入] 精準修改單一區塊（需對應編輯權限，並附預期修訂 revision；禁止移除、複製或跨筆記交換私密佔位符）。',
    inputSchema: {
      type: 'object',
      required: ['note_id', 'block_id', 'action'],
      properties: {
        note_id: { type: 'string' },
        block_id: { type: 'string' },
        action: {
          type: 'string',
          enum: ['replace_text', 'replace_block', 'move_block', 'set_private', 'unset_private', 'toggle_check'],
        },
        revision: { type: 'string', description: '預期區塊或筆記修訂版本 (If-Match)' },
        match: { type: 'string' },
        replacement: { type: 'string' },
        text: { type: 'string' },
        runs: { type: 'array', items: { type: 'object' } },
        target_block_id: { type: 'string' },
        position: { type: 'string', enum: ['before', 'after'] },
        idempotency_key: { type: 'string' },
      },
    },
  },
  {
    name: 'apply_operations',
    description:
      '[寫入] 對單篇筆記套用定位操作（append、prepend、insert_before、insert_after、delete_block、add_tags、remove_tags、set_property、link_notes、duplicate、merge_notes、split_note）。',
    inputSchema: {
      type: 'object',
      required: ['note_id', 'operations'],
      properties: {
        note_id: { type: 'string' },
        operations: { type: 'array', items: { type: 'object' } },
        revision: { type: 'string' },
        idempotency_key: { type: 'string' },
      },
    },
  },
  {
    name: 'upload_asset',
    description: '[寫入] 上傳附件並取得內容雜湊 ID（需建立或編輯權限）。',
    inputSchema: {
      type: 'object',
      required: ['name', 'data_base64'],
      properties: {
        name: { type: 'string' },
        data_base64: { type: 'string' },
      },
    },
  },
  {
    name: 'create_file',
    description:
      '[寫入] 將已上傳的 asset_id 放成獨立檔案，不必附在筆記中（需 createNote 權限；private 另需 createPrivate）。同位置已有相同內容時回傳 DUPLICATE_FILE。',
    inputSchema: {
      type: 'object',
      required: ['asset_id'],
      properties: {
        asset_id: { type: 'string', description: 'upload_asset 回傳的 id' },
        name: { type: 'string', description: '含副檔名的檔名' },
        title: { type: 'string' },
        description: { type: 'string' },
        parent: { type: 'string', description: '資料夾 ID，省略時放在根目錄' },
        tags: { type: 'array', items: { type: 'string' } },
        private: { type: 'boolean' },
        idempotency_key: { type: 'string' },
      },
    },
  },
  {
    name: 'replace_file',
    description:
      '[寫入] 以已上傳的 asset_id 取代獨立檔案的內容，保留識別碼、嵌入與歷史（需編輯權限，已鎖定的檔案無法取代）。',
    inputSchema: {
      type: 'object',
      required: ['file_id', 'asset_id'],
      properties: {
        file_id: { type: 'string' },
        asset_id: { type: 'string' },
        name: { type: 'string', description: '含副檔名的新檔名' },
        revision: { type: 'string', description: '預期修訂版本' },
        idempotency_key: { type: 'string' },
      },
    },
  },
  {
    name: 'attach_asset',
    description: '[寫入] 將已上傳附件附加至筆記區塊（需編輯權限；設為私密另需 createPrivate）。',
    inputSchema: {
      type: 'object',
      required: ['note_id', 'asset_id'],
      properties: {
        note_id: { type: 'string' },
        asset_id: { type: 'string' },
        asset_name: { type: 'string' },
        kind: { type: 'string', enum: ['image', 'file'] },
        after_block_id: { type: 'string' },
        private: { type: 'boolean' },
      },
    },
  },
  {
    name: 'read_asset',
    description: '[唯讀] 讀取授權可見附件的中繼資料（私密附件回傳 404）。',
    inputSchema: {
      type: 'object',
      required: ['asset_id'],
      properties: {
        asset_id: { type: 'string' },
      },
    },
  },
  {
    name: 'list_revisions',
    description: '[唯讀] 列出筆記歷史版本（需 readHistory 權限）。',
    inputSchema: {
      type: 'object',
      required: ['note_id'],
      properties: { note_id: { type: 'string' } },
    },
  },
  {
    name: 'restore_revision',
    description: '[寫入] 還原筆記至指定歷史版本並建立新修訂（需 readHistory 與編輯權限；不可藉此移除後加私密保護）。',
    inputSchema: {
      type: 'object',
      required: ['note_id', 'revision'],
      properties: {
        note_id: { type: 'string' },
        revision: { type: 'string' },
      },
    },
  },
  {
    name: 'preview_batch',
    description: '[唯讀] 預覽批次操作（dry_run，零變更），回傳 previewId、預估影響與是否需使用者二次確認。',
    inputSchema: {
      type: 'object',
      required: ['operations'],
      properties: {
        operations: { type: 'array', items: { type: 'object' } },
      },
    },
  },
  {
    name: 'apply_batch',
    description:
      '[寫入] 執行批次操作（mode: atomic 或 best_effort）。達大量操作門檻時回傳 pending_approval，須由使用者於桌面端確認。',
    inputSchema: {
      type: 'object',
      required: ['mode'],
      properties: {
        mode: { type: 'string', enum: ['atomic', 'best_effort'] },
        preview_id: { type: 'string' },
        operations: { type: 'array', items: { type: 'object' } },
        idempotency_key: { type: 'string' },
      },
    },
  },
  {
    name: 'undo_batch',
    description: '[寫入] 復原自己發起的操作群組，同時保留後續對未衝突區塊的修改。',
    inputSchema: {
      type: 'object',
      required: ['batch_id'],
      properties: { batch_id: { type: 'string' } },
    },
  },
  {
    name: 'export_notes',
    description:
      '[唯讀] 匯出授權可見的筆記（format: markdown、json、zip）。嚴格套用隱私與權限投影，絕不包含未授權私密原文或私密附件。',
    inputSchema: {
      type: 'object',
      required: ['format'],
      properties: {
        format: { type: 'string', enum: ['markdown', 'json', 'zip'] },
        note_ids: { type: 'array', items: { type: 'string' } },
        include_trash: { type: 'boolean' },
      },
    },
  },
  {
    name: 'import_notes',
    description:
      '[寫入] 預覽或匯入 Markdown、JSON 或 ZIP 筆記（需 createNote 權限；建議先設 dry_run=true 預覽衝突與遺失引用）。',
    inputSchema: {
      type: 'object',
      required: ['format'],
      properties: {
        format: { type: 'string', enum: ['markdown', 'json', 'zip'] },
        content: { type: 'string', description: 'Markdown 或 JSON 純文字內容' },
        data_base64: { type: 'string', description: 'ZIP 或二進位檔案的 Base64 內容' },
        policy: { type: 'string', enum: ['keep_both', 'skip', 'overwrite'] },
        target_folder_id: { type: 'string' },
        dry_run: { type: 'boolean' },
        filename: { type: 'string' },
      },
    },
  },
  {
    name: 'get_backlinks',
    description: '[唯讀] 查詢指向指定筆記的授權可見反向連結（含筆記連結、同步嵌入與關聯屬性）。',
    inputSchema: {
      type: 'object',
      required: ['note_id'],
      properties: { note_id: { type: 'string' } },
    },
  },
  {
    name: 'list_templates',
    description: '[唯讀] 列出共用範本清單。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'apply_template',
    description: '[寫入] 套用範本建立新筆記或追加至既有筆記，自動展開日期時間標記。',
    inputSchema: {
      type: 'object',
      required: ['template_id'],
      properties: {
        template_id: { type: 'string' },
        parent: { type: 'string' },
        target_note_id: { type: 'string' },
      },
    },
  },
]

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 ? process.argv[idx + 1] : undefined
}

function send(msg: Record<string, unknown>) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
}

async function resolveConnection() {
  const dataDir = resolve(argValue('--dir') || defaultDataDir())
  const profile = argValue('--profile')
  const explicitUrl = argValue('--url') || process.env.EHOME_URL
  const token = loadCliToken(dataDir, profile)
  const baseUrl = explicitUrl || (await ensureCoreDaemon(dataDir)).baseUrl
  return { baseUrl, token }
}

async function callTool(name: string, args: Record<string, unknown>) {
  const { baseUrl, token } = await resolveConnection()
  const headers: Record<string, string> = {}
  if (args.revision) headers['if-match'] = `"${String(args.revision)}"`
  if (args.idempotency_key) headers['idempotency-key'] = String(args.idempotency_key)

  let res: { status: number; ok: boolean; data: unknown }
  switch (name) {
    case 'capabilities':
      res = await apiRequest(baseUrl, token, 'GET', '/api/v1/capabilities')
      break
    case 'list_folders':
      res = await apiRequest(baseUrl, token, 'GET', '/api/v1/folders')
      break
    case 'search_notes':
      res = await apiRequest(baseUrl, token, 'POST', '/api/v1/search', {
        body: {
          query: args.query,
          filter: {
            ...(args.folder_id ? { folderId: args.folder_id } : {}),
            ...(args.tag ? { tag: args.tag } : {}),
            ...(args.archived !== undefined ? { archived: args.archived } : {}),
            ...(args.include_trash !== undefined ? { includeTrash: args.include_trash } : {}),
          },
          limit: args.limit,
          cursor: args.cursor,
        },
      })
      break
    case 'read_note': {
      const fmt = encodeURIComponent(String(args.format || 'json'))
      res = await apiRequest(
        baseUrl,
        token,
        'GET',
        `/api/v1/notes/${encodeURIComponent(String(args.note_id))}?format=${fmt}`,
      )
      break
    }
    case 'read_block':
      res = await apiRequest(
        baseUrl,
        token,
        'GET',
        `/api/v1/notes/${encodeURIComponent(String(args.note_id))}/blocks/${encodeURIComponent(String(args.block_id))}`,
      )
      break
    case 'create_note':
      res = await apiRequest(baseUrl, token, 'POST', '/api/v1/notes', {
        headers,
        body: {
          title: args.title,
          parent: args.parent,
          tags: args.tags,
          private: args.private,
          blocks: args.blocks,
        },
      })
      break
    case 'edit_block':
      res = await apiRequest(
        baseUrl,
        token,
        'PATCH',
        `/api/v1/notes/${encodeURIComponent(String(args.note_id))}/blocks/${encodeURIComponent(String(args.block_id))}`,
        {
          headers,
          body: {
            action: args.action,
            match: args.match,
            replacement: args.replacement,
            text: args.text,
            runs: args.runs,
            targetBlockId: args.target_block_id,
            position: args.position,
            revision: args.revision,
          },
        },
      )
      break
    case 'apply_operations':
      res = await apiRequest(
        baseUrl,
        token,
        'POST',
        `/api/v1/notes/${encodeURIComponent(String(args.note_id))}/operations`,
        { headers, body: { operations: args.operations } },
      )
      break
    case 'upload_asset':
      res = await apiRequest(baseUrl, token, 'POST', '/api/v1/assets', {
        body: { name: args.name, dataBase64: args.data_base64 },
      })
      break
    case 'create_file':
      res = await apiRequest(baseUrl, token, 'POST', '/api/v1/files', {
        headers,
        body: {
          assetId: args.asset_id,
          name: args.name,
          title: args.title,
          description: args.description,
          parent: args.parent,
          tags: args.tags,
          private: args.private,
        },
      })
      break
    case 'replace_file':
      res = await apiRequest(
        baseUrl,
        token,
        'PUT',
        `/api/v1/files/${encodeURIComponent(String(args.file_id))}/content`,
        { headers, body: { assetId: args.asset_id, name: args.name } },
      )
      break
    case 'attach_asset': {
      const blockPayload = {
        type: args.kind || 'file',
        assetId: args.asset_id,
        assetName: args.asset_name,
        private: args.private,
      }
      const op = args.after_block_id
        ? { op: 'insert_after', blockId: args.after_block_id, block: blockPayload }
        : { op: 'append', block: blockPayload }
      res = await apiRequest(
        baseUrl,
        token,
        'POST',
        `/api/v1/notes/${encodeURIComponent(String(args.note_id))}/operations`,
        { body: { operations: [op] } },
      )
      break
    }
    case 'read_asset':
      res = await apiRequest(
        baseUrl,
        token,
        'GET',
        `/api/v1/assets/${encodeURIComponent(String(args.asset_id))}`,
      )
      break
    case 'list_revisions':
      res = await apiRequest(
        baseUrl,
        token,
        'GET',
        `/api/v1/notes/${encodeURIComponent(String(args.note_id))}/revisions`,
      )
      break
    case 'restore_revision':
      res = await apiRequest(
        baseUrl,
        token,
        'POST',
        `/api/v1/notes/${encodeURIComponent(String(args.note_id))}/restore`,
        { body: { revision: args.revision } },
      )
      break
    case 'preview_batch':
      res = await apiRequest(baseUrl, token, 'POST', '/api/v1/batches', {
        body: { mode: 'dry_run', operations: args.operations },
      })
      break
    case 'apply_batch':
      res = await apiRequest(baseUrl, token, 'POST', '/api/v1/batches', {
        headers,
        body: {
          mode: args.mode,
          previewId: args.preview_id,
          operations: args.operations,
        },
      })
      break
    case 'undo_batch':
      res = await apiRequest(
        baseUrl,
        token,
        'POST',
        `/api/v1/batches/${encodeURIComponent(String(args.batch_id))}/undo`,
      )
      break
    case 'export_notes':
      res = await apiRequest(baseUrl, token, 'POST', '/api/v1/exports', {
        body: {
          format: args.format,
          noteIds: args.note_ids,
          includeTrash: args.include_trash,
        },
      })
      break
    case 'import_notes':
      res = await apiRequest(baseUrl, token, 'POST', '/api/v1/imports', {
        body: {
          format: args.format,
          content: args.content,
          dataBase64: args.data_base64,
          policy: args.policy,
          targetFolderId: args.target_folder_id,
          dryRun: args.dry_run,
          filename: args.filename,
        },
      })
      break
    case 'get_backlinks':
      res = await apiRequest(
        baseUrl,
        token,
        'GET',
        `/api/v1/notes/${encodeURIComponent(String(args.note_id))}/backlinks`,
      )
      break
    case 'list_templates':
      res = await apiRequest(baseUrl, token, 'GET', '/api/v1/templates')
      break
    case 'apply_template':
      res = await apiRequest(
        baseUrl,
        token,
        'POST',
        `/api/v1/templates/${encodeURIComponent(String(args.template_id))}/apply`,
        {
          body: {
            parent: args.parent,
            targetNoteId: args.target_note_id,
          },
        },
      )
      break
    default:
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: { code: 'UNKNOWN_TOOL', message: `未知工具: ${name}` } }) }],
      }
  }

  return {
    isError: !res.ok && res.status !== 202,
    content: [{ type: 'text', text: JSON.stringify(res.data, null, 2) }],
  }
}

async function handleRequest(req: RpcRequest) {
  if (req.id === undefined) return // notification
  try {
    switch (req.method) {
      case 'initialize':
        return send({
          id: req.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: 'my-ehome-mcp', version: '0.5.0' },
          },
        })
      case 'ping':
        return send({ id: req.id, result: {} })
      case 'tools/list':
        return send({ id: req.id, result: { tools: TOOLS } })
      case 'tools/call': {
        const params = req.params || {}
        const result = await callTool(
          String(params.name || ''),
          (params.arguments as Record<string, unknown>) || {},
        )
        return send({ id: req.id, result })
      }
      case 'resources/list': {
        const { baseUrl, token } = await resolveConnection()
        const res = await apiRequest(baseUrl, token, 'GET', '/api/v1/notes?limit=50')
        if (!res.ok) {
          return send({ id: req.id, error: { code: -32001, message: '無法列出資源' } })
        }
        const items = ((res.data as { items?: Array<{ id: string; displayTitle: string }> }).items || [])
        return send({
          id: req.id,
          result: {
            resources: items.map((n) => ({
              uri: `ehome://notes/${n.id}`,
              name: n.displayTitle,
              mimeType: 'application/json',
            })),
          },
        })
      }
      case 'resources/read': {
        const uri = String(req.params?.uri || '')
        const m = uri.match(/^ehome:\/\/notes\/([^/?#]+)$/)
        if (!m) {
          return send({ id: req.id, error: { code: -32602, message: '無效的資源 URI' } })
        }
        const { baseUrl, token } = await resolveConnection()
        const res = await apiRequest(baseUrl, token, 'GET', `/api/v1/notes/${encodeURIComponent(m[1])}?format=json`)
        if (!res.ok) {
          return send({ id: req.id, error: { code: -32004, message: '找不到資源或無權存取' } })
        }
        return send({
          id: req.id,
          result: {
            contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(res.data, null, 2) }],
          },
        })
      }
      default:
        return send({ id: req.id, error: { code: -32601, message: `未支援的方法: ${req.method}` } })
    }
  } catch (err) {
    return send({
      id: req.id,
      error: { code: -32000, message: err instanceof Error ? err.message : '內部錯誤' },
    })
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  try {
    const req = JSON.parse(trimmed) as RpcRequest
    void handleRequest(req)
  } catch {
    send({ id: null, error: { code: -32700, message: '無效的 JSON-RPC 訊息' } })
  }
})
