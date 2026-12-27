import { createHash } from 'node:crypto'
import { LibraryStore } from './library.ts'
import {
  USER_ACTOR,
  block,
  blockRuns,
  canMove,
  entry,
  label,
  normalize,
  runsToHtml,
  runsToText,
  uid,
  type Actor,
  type AgentConfig,
  type AssetMeta,
  type Block,
  type Entry,
  type ExportFormat,
  type ImportConflictPolicy,
  type ImportPreview,
  type ImportResult,
} from './model.ts'
import {
  CoreError,
  canAgentSeeEntry,
  projectNoteForAgent,
  type ProjectedNote,
} from './privacy.ts'
import { createZip, parseZip, type ZipEntryInput } from './zip.ts'

export type JsonExportBundle = {
  format: 'my-ehome-json'
  schemaVersion: 1
  exportedAt: number
  items: Entry[]
  assetsMeta: Record<string, AssetMeta>
}

export type ExportOutput = {
  format: ExportFormat
  mime: string
  filename: string
  data: Buffer
  noteCount: number
  assetCount: number
}

export type ParsedImportData = {
  format: ExportFormat
  items: Entry[]
  assets: Map<string, { data: Buffer; meta: AssetMeta }>
  warnings: string[]
}

function sanitizeFilename(name: string): string {
  return (name || 'note').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 60) || 'note'
}

function renderEntryMarkdown(n: Entry, allById: Map<string, Entry>): string {
  const lines: string[] = []
  const heading = n.title.trim() || label(n)
  lines.push(`# ${heading}`)
  if (n.tags.length) {
    lines.push(`標籤: ${n.tags.map((t) => `#${t}`).join(' ')}`)
  }
  lines.push('')
  let num = 0
  for (const b of n.blocks) {
    if (b.type !== 'number') num = 0
    const text = b.runs?.length ? runsToText(b.runs) : b.text
    const indent = '  '.repeat(b.depth || 0)
    switch (b.type) {
      case 'h1':
        lines.push(`# ${text}`)
        break
      case 'h2':
        lines.push(`## ${text}`)
        break
      case 'h3':
        lines.push(`### ${text}`)
        break
      case 'bullet':
        lines.push(`${indent}- ${text}`)
        break
      case 'number':
        num++
        lines.push(`${indent}${num}. ${text}`)
        break
      case 'check':
        lines.push(`${indent}- [${b.checked ? 'x' : ' '}] ${text}`)
        break
      case 'quote':
        lines.push(`> ${text}`)
        break
      case 'line':
        lines.push('---')
        break
      case 'code':
        lines.push('```', text, '```')
        break
      case 'url':
        lines.push(text ? `[${text}](${text})` : '')
        break
      case 'table':
        if (b.cells?.length) {
          lines.push('| ' + b.cells[0].join(' | ') + ' |')
          lines.push('| ' + b.cells[0].map(() => '---').join(' | ') + ' |')
          for (const row of b.cells.slice(1)) {
            lines.push('| ' + row.join(' | ') + ' |')
          }
        }
        break
      case 'link': {
        const target = b.target ? allById.get(b.target) : undefined
        const targetTitle = target ? label(target) : b.target || ''
        lines.push(`[[${targetTitle}]]`)
        break
      }
      case 'embed': {
        const target = b.target ? allById.get(b.target) : undefined
        const targetTitle = target ? label(target) : b.target || '來源已刪除'
        lines.push(`![[${targetTitle}]]`)
        break
      }
      case 'date':
        lines.push(`📅 ${b.dateValue || text}`)
        break
      case 'location':
        lines.push(`📍 ${b.location?.name || text}${b.location?.address ? ` (${b.location.address})` : ''}`)
        break
      case 'columns':
        for (const col of b.columns || []) {
          for (const sub of col) {
            lines.push(sub.runs?.length ? runsToText(sub.runs) : sub.text)
          }
        }
        break
      case 'image':
        lines.push(
          b.asset
            ? `![${b.imageMeta?.caption || b.asset.name}](assets/${b.asset.hash})`
            : text || '![圖片]()',
        )
        break
      case 'audio':
      case 'video':
      case 'pdf':
      case 'file':
        lines.push(
          b.asset
            ? `[${b.asset.name}](assets/${b.asset.hash})`
            : text || '[附件]',
        )
        break
      default:
        lines.push(text)
    }
  }
  return lines.join('\n').trim() + '\n'
}

/**
 * Converts a ProjectedNote (already filtered & masked for an Agent) into a sanitized Entry
 * so export pipelines NEVER see unauthorized private text, private blocks, or private assets (A17).
 */
function projectedBlockToSanitized(origBlocks: Block[], pb: ProjectedNote['blocks'][number]): Block {
  const orig = origBlocks.find((x) => x.id === pb.id)
  const isPrivateAsset = Boolean(
    pb.private && ['image', 'file', 'audio', 'video', 'pdf'].includes(pb.type),
  )
  return {
    id: pb.id,
    type: pb.type,
    text: pb.text ?? '',
    depth: pb.depth,
    ...(pb.checked !== undefined ? { checked: pb.checked } : {}),
    ...(pb.cells ? { cells: pb.cells } : {}),
    ...(pb.tableMeta ? { tableMeta: structuredClone(pb.tableMeta) } : {}),
    ...(!isPrivateAsset && pb.asset
      ? { asset: { hash: pb.asset.id, name: pb.asset.name, mime: pb.asset.mime } }
      : {}),
    ...(!isPrivateAsset && pb.imageMeta ? { imageMeta: structuredClone(pb.imageMeta) } : {}),
    ...(!isPrivateAsset && pb.ocrText ? { ocrText: pb.ocrText } : {}),
    ...(!isPrivateAsset && pb.transcript ? { transcript: pb.transcript } : {}),
    ...(pb.dateValue ? { dateValue: pb.dateValue } : {}),
    ...(pb.location ? { location: structuredClone(pb.location) } : {}),
    ...(pb.target ? { target: pb.target } : {}),
    ...(pb.targetBlockId ? { targetBlockId: pb.targetBlockId } : {}),
    ...(pb.columns
      ? {
          columns: pb.columns.map((col, idx) =>
            col.map((sub) => projectedBlockToSanitized(orig?.columns?.[idx] || [], sub)),
          ),
        }
      : {}),
    ...(pb.private ? { private: true } : {}),
    ...(orig?.updatedBy ? { updatedBy: orig.updatedBy } : {}),
    ...(orig?.updatedAt ? { updatedAt: orig.updatedAt } : {}),
    revision: pb.revision,
  }
}

function projectedToSanitizedEntry(src: Entry, proj: ProjectedNote): Entry {
  const safeBlocks: Block[] = proj.blocks.map((pb) => projectedBlockToSanitized(src.blocks, pb))

  return {
    id: proj.id,
    folder: src.folder,
    title: proj.title,
    parent: proj.parent,
    tags: [...proj.tags],
    fav: src.fav,
    pinned: proj.pinned,
    locked: proj.locked,
    archived: proj.archived,
    private: false, // Never expose unauthorized private notes; authorized ones already passed canAgentSeeEntry
    deletedAt: proj.deletedAt,
    order: src.order,
    created: proj.created,
    updated: proj.updated,
    createdBy: proj.createdBy,
    updatedBy: proj.updatedBy,
    ...(proj.properties ? { properties: { ...proj.properties } } : {}),
    ...(proj.typedProperties ? { typedProperties: structuredClone(proj.typedProperties) } : {}),
    ...(proj.pageMeta ? { pageMeta: structuredClone(proj.pageMeta) } : {}),
    revision: proj.revision,
    blocks: safeBlocks,
  }
}

/**
 * Collects authorized entries for export.
 * If `agent` is null, exports full user entries (excluding trash unless requested).
 * If `agent` is provided, strictly enforces privacy & scope projection (A17).
 */
export function selectEntriesForExport(
  allItems: Entry[],
  opts: {
    secret: string
    agent: AgentConfig | null
    noteIds?: string[]
    includeTrash?: boolean
  },
): Entry[] {
  const filterSet = opts.noteIds?.length ? new Set(opts.noteIds) : null
  const out: Entry[] = []
  for (const item of allItems) {
    if (filterSet && !filterSet.has(item.id)) continue
    if (!opts.includeTrash && item.deletedAt) continue
    if (!opts.agent) {
      out.push(structuredClone(item))
      continue
    }
    if (!canAgentSeeEntry(opts.agent, allItems, item)) continue
    if (item.folder) {
      out.push({
        ...structuredClone(item),
        blocks: [],
      })
    } else {
      const proj = projectNoteForAgent(opts.secret, opts.agent, allItems, item)
      out.push(projectedToSanitizedEntry(item, proj))
    }
  }
  return out
}

export function buildExport(
  store: LibraryStore,
  entries: Entry[],
  format: ExportFormat,
): ExportOutput {
  const byId = new Map(entries.map((e) => [e.id, e]))
  const notesOnly = entries.filter((e) => !e.folder)
  const timestamp = new Date().toISOString().slice(0, 10)

  // Collect only assets actually referenced by the (already authorized/projected) entries.
  // For unauthorized Agents, projectedToSanitizedEntry already stripped `b.asset` on private blocks.
  const referencedAssets = new Map<string, AssetMeta>()
  const collectAssets = (bs: Block[]) => {
    for (const b of bs) {
      if (b.asset) {
        const meta = store.getAssetMeta(b.asset.hash) || {
          hash: b.asset.hash,
          name: b.asset.name,
          mime: b.asset.mime,
          size: b.asset.size ?? 0,
        }
        referencedAssets.set(b.asset.hash, meta)
      }
      if (b.columns) {
        for (const col of b.columns) collectAssets(col)
      }
    }
  }
  for (const n of notesOnly) {
    collectAssets(n.blocks)
  }

  if (format === 'markdown') {
    const sections = notesOnly.map((n) => renderEntryMarkdown(n, byId))
    const md = sections.join('\n---\n\n')
    return {
      format,
      mime: 'text/markdown; charset=utf-8',
      filename: `my-ehome-${timestamp}.md`,
      data: Buffer.from(md, 'utf8'),
      noteCount: notesOnly.length,
      assetCount: 0,
    }
  }

  const jsonBundle: JsonExportBundle = {
    format: 'my-ehome-json',
    schemaVersion: 1,
    exportedAt: Date.now(),
    items: entries,
    assetsMeta: Object.fromEntries(referencedAssets.entries()),
  }

  if (format === 'json') {
    return {
      format,
      mime: 'application/json; charset=utf-8',
      filename: `my-ehome-${timestamp}.json`,
      data: Buffer.from(JSON.stringify(jsonBundle, null, 2), 'utf8'),
      noteCount: notesOnly.length,
      assetCount: referencedAssets.size,
    }
  }

  // ZIP format: includes library.json, readable notes/*.md, assets/<hash>, and manifest.json
  const zipEntries: ZipEntryInput[] = []
  const bundledAssets: AssetMeta[] = []

  for (const [hash, meta] of referencedAssets) {
    const bytes = store.readAssetBytes(hash)
    if (bytes) {
      zipEntries.push({ name: `assets/${hash}`, data: bytes })
      bundledAssets.push({ ...meta, size: bytes.length })
    }
  }

  for (const n of notesOnly) {
    const fname = `${sanitizeFilename(label(n))}-${n.id.slice(0, 8)}.md`
    zipEntries.push({
      name: `notes/${fname}`,
      data: renderEntryMarkdown(n, byId),
    })
  }

  const manifest = {
    format: 'my-ehome-zip',
    schemaVersion: 1,
    exportedAt: jsonBundle.exportedAt,
    noteCount: notesOnly.length,
    folderCount: entries.filter((e) => e.folder).length,
    assets: bundledAssets,
  }
  zipEntries.unshift({ name: 'manifest.json', data: JSON.stringify(manifest, null, 2) })
  zipEntries.splice(1, 0, { name: 'library.json', data: JSON.stringify(jsonBundle, null, 2) })

  return {
    format: 'zip',
    mime: 'application/zip',
    filename: `my-ehome-${timestamp}.zip`,
    data: createZip(zipEntries),
    noteCount: notesOnly.length,
    assetCount: bundledAssets.length,
  }
}

/**
 * Parses Markdown text into one or more Entry records.
 */
function parseMarkdownToEntries(raw: string, defaultTitle = '匯入的筆記'): Entry[] {
  const text = raw.replace(/\r\n/g, '\n').trim()
  if (!text) return []

  // Split multi-note exports separated by standalone "\n---\n\n# "
  const chunks = text.split(/\n---\n+(?=# )/)
  const out: Entry[] = []

  for (const chunk of chunks) {
    const lines = chunk.split('\n')
    let title = ''
    const tags: string[] = []
    const blocks: Block[] = []
    let i = 0

    if (lines[0]?.startsWith('# ')) {
      title = lines[0].slice(2).trim()
      i = 1
    }
    if (lines[i]?.startsWith('標籤:')) {
      const tagTokens = lines[i].slice(3).trim().split(/\s+/).filter(Boolean)
      for (const tok of tagTokens) {
        const clean = tok.replace(/^#/, '').trim()
        if (clean) tags.push(clean)
      }
      i++
    }
    while (i < lines.length && lines[i].trim() === '') i++

    while (i < lines.length) {
      const line = lines[i]
      if (line.startsWith('```')) {
        const codeLines: string[] = []
        i++
        while (i < lines.length && !lines[i].startsWith('```')) {
          codeLines.push(lines[i])
          i++
        }
        i++ // skip closing fence
        blocks.push(block('code', codeLines.join('\n')))
        continue
      }
      if (line.trim() === '---') {
        blocks.push(block('line', ''))
        i++
        continue
      }
      if (line.startsWith('### ')) {
        blocks.push(block('h3', line.slice(4)))
        i++
        continue
      }
      if (line.startsWith('## ')) {
        blocks.push(block('h2', line.slice(3)))
        i++
        continue
      }
      if (line.startsWith('# ')) {
        blocks.push(block('h1', line.slice(2)))
        i++
        continue
      }
      const checkMatch = line.match(/^(\s*)- \[([ xX])\] (.*)$/)
      if (checkMatch) {
        const depth = Math.floor(checkMatch[1].length / 2)
        const b = block('check', checkMatch[3])
        b.depth = depth
        b.checked = checkMatch[2].toLowerCase() === 'x'
        blocks.push(b)
        i++
        continue
      }
      const bulletMatch = line.match(/^(\s*)[-*] (.*)$/)
      if (bulletMatch) {
        blocks.push(block('bullet', bulletMatch[2]))
        i++
        continue
      }
      const numMatch = line.match(/^(\s*)\d+\. (.*)$/)
      if (numMatch) {
        blocks.push(block('number', numMatch[2]))
        i++
        continue
      }
      if (line.startsWith('> ')) {
        blocks.push(block('quote', line.slice(2)))
        i++
        continue
      }
      // Markdown table
      if (line.startsWith('|') && lines[i + 1]?.match(/^\|[\s-|]+\|$/)) {
        const cells: string[][] = []
        const parseRow = (r: string) =>
          r
            .trim()
            .replace(/^\||\|$/g, '')
            .split('|')
            .map((c) => c.trim())
        cells.push(parseRow(line))
        i += 2 // skip header + separator
        while (i < lines.length && lines[i].startsWith('|')) {
          cells.push(parseRow(lines[i]))
          i++
        }
        const tb = block('table', '')
        tb.cells = cells
        blocks.push(tb)
        continue
      }
      // Asset reference ![name](assets/<hash>) or [name](assets/<hash>)
      const imgMatch = line.match(/^!\[([^\]]*)\]\(assets\/([0-9a-f]{64})\)$/)
      if (imgMatch) {
        const ib = block('image', '')
        ib.asset = { hash: imgMatch[2], name: imgMatch[1] || 'image', mime: 'image/png' }
        blocks.push(ib)
        i++
        continue
      }
      const fileMatch = line.match(/^\[([^\]]+)\]\(assets\/([0-9a-f]{64})\)$/)
      if (fileMatch) {
        const fb = block('file', '')
        fb.asset = { hash: fileMatch[2], name: fileMatch[1], mime: 'application/octet-stream' }
        blocks.push(fb)
        i++
        continue
      }
      if (line.trim() !== '') {
        blocks.push(block('p', line))
      }
      i++
    }

    const n = entry('', false, title || defaultTitle, USER_ACTOR)
    n.tags = tags
    n.blocks = normalize(blocks.length ? blocks : [block('p', '')])
    out.push(n)
  }
  return out
}

export function parseImportPayload(
  format: ExportFormat,
  rawData: Buffer | string,
  filenameHint?: string,
): ParsedImportData {
  const warnings: string[] = []
  const assets = new Map<string, { data: Buffer; meta: AssetMeta }>()

  if (format === 'markdown') {
    const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8')
    const defaultTitle = filenameHint ? filenameHint.replace(/\.[^.]+$/, '') : '匯入的筆記'
    const items = parseMarkdownToEntries(text, defaultTitle)
    return { format, items, assets, warnings }
  }

  if (format === 'json') {
    const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8')
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new CoreError(422, 'INVALID_IMPORT_JSON', '無法解析匯入的 JSON 檔案')
    }
    const rawItems = Array.isArray(parsed.items)
      ? parsed.items
      : Array.isArray(parsed)
        ? parsed
        : parsed.id && Array.isArray(parsed.blocks)
          ? [parsed]
          : null
    if (!rawItems) {
      throw new CoreError(422, 'INVALID_IMPORT_SCHEMA', 'JSON 檔案缺少有效的 items 陣列')
    }
    const items: Entry[] = []
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') {
        warnings.push('已略過無效的筆記項目')
        continue
      }
      const e = item as Entry
      if (!e.id || typeof e.id !== 'string' || !Array.isArray(e.blocks)) {
        warnings.push('已略過結構不完整的筆記項目')
        continue
      }
      items.push(structuredClone(e))
    }
    return { format, items, assets, warnings }
  }

  // ZIP format
  const buf = typeof rawData === 'string' ? Buffer.from(rawData, 'base64') : rawData
  let zipItems
  try {
    zipItems = parseZip(buf)
  } catch (err) {
    throw new CoreError(
      422,
      'INVALID_IMPORT_ZIP',
      `無法解析 ZIP 檔案: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const byName = new Map(zipItems.map((z) => [z.name, z.data]))
  let manifestAssets: Record<string, AssetMeta> = {}
  const manifestBuf = byName.get('manifest.json')
  if (manifestBuf) {
    try {
      const m = JSON.parse(manifestBuf.toString('utf8')) as { assets?: AssetMeta[] }
      for (const a of m.assets || []) manifestAssets[a.hash] = a
    } catch {
      warnings.push('ZIP manifest.json 解析失敗，改由檔案內容推導附件資訊')
    }
  }

  // Extract assets/*
  for (const z of zipItems) {
    if (z.name.startsWith('assets/')) {
      const hash = z.name.slice('assets/'.length)
      if (!/^[0-9a-f]{64}$/.test(hash)) continue
      const actual = createHash('sha256').update(z.data).digest('hex')
      if (actual !== hash) {
        warnings.push(`附件 ${hash.slice(0, 12)} 雜湊校驗失敗，已略過`)
        continue
      }
      const meta = manifestAssets[hash] || {
        hash,
        name: hash.slice(0, 12),
        mime: 'application/octet-stream',
        size: z.data.length,
      }
      assets.set(hash, { data: z.data, meta: { ...meta, size: z.data.length } })
    }
  }

  let items: Entry[] = []
  const libBuf = byName.get('library.json')
  if (libBuf) {
    const parsedJson = parseImportPayload('json', libBuf)
    items = parsedJson.items
    warnings.push(...parsedJson.warnings)
  } else {
    // Fallback: import all .md files inside the ZIP
    for (const z of zipItems) {
      if (z.name.toLowerCase().endsWith('.md')) {
        const base = z.name.split('/').pop() || 'note.md'
        items.push(...parseMarkdownToEntries(z.data.toString('utf8'), base.replace(/\.md$/i, '')))
      }
    }
  }
  return { format: 'zip', items, assets, warnings }
}

export function previewImport(
  store: LibraryStore,
  existingItems: Entry[],
  parsed: ParsedImportData,
): ImportPreview {
  const existingById = new Map(existingItems.map((e) => [e.id, e]))
  const incomingIds = new Set(parsed.items.map((e) => e.id))

  const idConflicts: ImportPreview['idConflicts'] = []
  const nameConflicts: ImportPreview['nameConflicts'] = []
  const missingRefs: ImportPreview['missingRefs'] = []
  const warnings = [...parsed.warnings]

  for (const inc of parsed.items) {
    const incTitle = label(inc)
    const existSameId = existingById.get(inc.id)
    if (existSameId) {
      idConflicts.push({
        id: inc.id,
        incomingTitle: incTitle,
        existingTitle: label(existSameId),
      })
    } else if (incTitle) {
      const sameName = existingItems.find(
        (x) => !x.deletedAt && x.folder === inc.folder && label(x) === incTitle && x.id !== inc.id,
      )
      if (sameName) {
        nameConflicts.push({
          incomingId: inc.id,
          existingId: sameName.id,
          title: incTitle,
        })
      }
    }

    for (const b of inc.blocks) {
      if (b.asset) {
        if (!parsed.assets.has(b.asset.hash) && !store.hasAssetFile(b.asset.hash)) {
          missingRefs.push({
            noteTitle: incTitle,
            kind: 'asset',
            target: b.asset.name || b.asset.hash.slice(0, 12),
          })
        }
      }
      if (b.type === 'link' && b.target) {
        if (!existingById.has(b.target) && !incomingIds.has(b.target)) {
          missingRefs.push({
            noteTitle: incTitle,
            kind: 'link',
            target: b.target,
          })
        }
      }
    }
  }

  return {
    format: parsed.format,
    newNotes: parsed.items.filter((e) => !e.folder).length,
    newFolders: parsed.items.filter((e) => e.folder).length,
    assetCount: parsed.assets.size,
    idConflicts,
    nameConflicts,
    missingRefs,
    warnings,
  }
}

export function applyImport(
  store: LibraryStore,
  existingItems: Entry[],
  parsed: ParsedImportData,
  policy: ImportConflictPolicy,
  actor: Actor,
  opts?: { targetFolderId?: string; allowPrivate?: boolean },
): { nextItems: Entry[]; result: ImportResult } {
  const warnings = [...parsed.warnings]
  let importedAssets = 0

  // 1. Verify and persist all assets from the package
  for (const [hash, { data, meta }] of parsed.assets) {
    store.writeVerifiedAsset(hash, data, meta)
    importedAssets++
  }

  const nextItems = existingItems.map((e) => structuredClone(e))
  const existingIds = new Set(nextItems.map((e) => e.id))
  const renamedIds: Record<string, string> = {}

  let importedNotes = 0
  let importedFolders = 0
  let skipped = 0
  let overwritten = 0

  // First pass: decide final IDs for every incoming entry
  const accepted: Entry[] = []
  for (const raw of parsed.items) {
    const item = structuredClone(raw)
    if (opts?.allowPrivate === false) {
      // Strip private flags if importing agent lacks createPrivate
      if (item.private) {
        skipped++
        warnings.push(`略過私密筆記「${label(item)}」（無建立私密權限）`)
        continue
      }
      item.blocks = item.blocks.map((b) => ({
        ...b,
        private: false,
        runs: b.runs?.map((r) => ({ text: r.text, ...(r.marks ? { marks: r.marks } : {}) })),
      }))
    }

    const hasConflict = existingIds.has(item.id)
    if (hasConflict) {
      if (policy === 'skip') {
        skipped++
        continue
      }
      if (policy === 'keep_both') {
        const newId = uid()
        renamedIds[item.id] = newId
        item.id = newId
      } else if (policy === 'overwrite') {
        overwritten++
      }
    }
    accepted.push(item)
  }

  // Second pass: remap parent and link targets if IDs were renamed, sanitize blocks & timestamps
  const acceptedIdSet = new Set(accepted.map((a) => a.id))
  const now = Date.now()

  for (const item of accepted) {
    if (item.parent && renamedIds[item.parent]) {
      item.parent = renamedIds[item.parent]
    }
    if (opts?.targetFolderId && !item.parent) {
      item.parent = opts.targetFolderId
    }
    const parentValid =
      !item.parent ||
      acceptedIdSet.has(item.parent) ||
      nextItems.some((e) => e.id === item.parent && !e.deletedAt)
    if (!parentValid) {
      warnings.push(`「${label(item)}」的原歸屬不存在，已移至根目錄`)
      item.parent = opts?.targetFolderId || ''
    }

    item.blocks = item.folder
      ? []
      : normalize(
          item.blocks.map((b) => {
            const runs = blockRuns(b)
            return {
              ...b,
              id: b.id || uid(),
              target: b.target && renamedIds[b.target] ? renamedIds[b.target] : b.target,
              ...(b.runs?.length ? { text: runsToText(runs), html: runsToHtml(runs) } : {}),
              revision: uid(),
            }
          }),
        )
    item.updated = now
    item.updatedBy = actor.name
    if (!item.created) item.created = now
    if (!item.createdBy) item.createdBy = actor.name
    item.revision = uid()

    const existingIdx = nextItems.findIndex((e) => e.id === item.id)
    if (existingIdx >= 0 && policy === 'overwrite') {
      nextItems[existingIdx] = item
    } else {
      nextItems.push(item)
      if (item.folder) importedFolders++
      else importedNotes++
    }
  }

  // Final guard: break any parent cycles introduced by malformed external JSON
  for (const item of nextItems) {
    if (item.parent && !canMove(nextItems, item, item.parent)) {
      item.parent = ''
      warnings.push(`偵測到循環歸屬，已將「${label(item)}」移回根目錄`)
    }
  }

  return {
    nextItems,
    result: {
      importedNotes,
      importedFolders,
      importedAssets,
      skipped,
      overwritten,
      renamedIds,
      warnings,
    },
  }
}
