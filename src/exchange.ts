import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import { LibraryStore } from './library.ts'
import {
  USER_ACTOR,
  block,
  blockRuns,
  canMove,
  entry,
  entryAssets,
  fileKind,
  label,
  normalize,
  runsToHtml,
  runsToText,
  safeFileName,
  uid,
  type Actor,
  type AgentConfig,
  type Asset,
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
import { ZipReader, createZip, writeZip, type ZipFileInput } from './zip.ts'

export type JsonExportBundle = {
  format: 'my-ehome-json'
  schemaVersion: 1
  exportedAt: number
  items: Entry[]
  assetsMeta: Record<string, AssetMeta>
}

export type ExportSummary = {
  format: ExportFormat
  mime: string
  filename: string
  noteCount: number
  fileCount: number
  assetCount: number
  /** 原檔不在本機而無法放入 ZIP 的附件與檔案名稱。 */
  missing: string[]
}
export type ExportOutput = ExportSummary & { data: Buffer }

export type ParsedImportData = {
  format: ExportFormat
  items: Entry[]
  /** 以檔案匯入時沒有 data，原檔由 stageAssets 串流寫入。 */
  assets: Map<string, { data?: Buffer; meta: AssetMeta }>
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
  if (n.file) {
    if (n.description) lines.push(n.description, '')
    lines.push(`${fileKind(n.file) === 'image' ? '!' : ''}[${n.file.name}](assets/${n.file.hash})`)
  } else renderBlocks(n.blocks, allById, lines)
  return lines.join('\n').trim() + '\n'
}

function renderBlocks(blocks: Block[], allById: Map<string, Entry>, lines: string[]) {
  let num = 0
  for (const b of blocks) {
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
        const targetTitle = target ? label(target) : b.target || b.text || '來源已刪除'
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
        for (const col of b.columns || []) renderBlocks(col, allById, lines)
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
    text: pb.text ?? pb.placeholder ?? '',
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
    ...(proj.file
      ? { file: { hash: proj.file.id, name: proj.file.name, mime: proj.file.mime, size: proj.file.size } }
      : {}),
    ...(proj.description ? { description: proj.description } : {}),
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

type ExportPlan = ExportSummary & { text?: string; zip?: ZipFileInput[] }

function planExport(store: LibraryStore, entries: Entry[], format: ExportFormat): ExportPlan {
  const byId = new Map(entries.map((e) => [e.id, e]))
  const contents = entries.filter((e) => !e.folder)
  const fileCount = contents.filter((e) => e.file).length
  const date = new Date().toISOString().slice(0, 10)
  const summary = { format, noteCount: contents.length - fileCount, fileCount, assetCount: 0, missing: [] }

  // 只收錄已通過授權投影的項目所使用的原檔。名稱取自項目本身，
  // 因為共用的原檔資訊可能帶有其他私密項目的檔名。
  const referenced = new Map<string, AssetMeta>()
  for (const n of contents)
    for (const a of entryAssets(n))
      if (!referenced.has(a.hash))
        referenced.set(a.hash, {
          hash: a.hash,
          name: a.name,
          mime: a.mime,
          size: a.size ?? store.getAssetMeta(a.hash)?.size ?? 0,
        })

  if (format === 'markdown') {
    return {
      ...summary,
      mime: 'text/markdown; charset=utf-8',
      filename: `my-ehome-${date}.md`,
      text: contents.map((n) => renderEntryMarkdown(n, byId)).join('\n---\n\n'),
    }
  }

  const bundle: JsonExportBundle = {
    format: 'my-ehome-json',
    schemaVersion: 1,
    exportedAt: Date.now(),
    items: entries,
    assetsMeta: Object.fromEntries(referenced),
  }
  if (format === 'json') {
    return {
      ...summary,
      mime: 'application/json; charset=utf-8',
      filename: `my-ehome-${date}.json`,
      text: JSON.stringify(bundle, null, 2),
      assetCount: referenced.size,
    }
  }

  // ZIP: manifest.json、library.json、assets/<hash> 與可讀的 notes/*.md
  const all = [...referenced.values()]
  const bundled = all.filter((a) => store.hasAssetFile(a.hash))
  const missing = all.filter((a) => !store.hasAssetFile(a.hash))
  const manifest = {
    format: 'my-ehome-zip',
    schemaVersion: 1,
    exportedAt: bundle.exportedAt,
    noteCount: summary.noteCount,
    fileCount,
    folderCount: entries.length - contents.length,
    assets: bundled,
    missing,
  }
  return {
    ...summary,
    mime: 'application/zip',
    filename: `my-ehome-${date}.zip`,
    assetCount: bundled.length,
    missing: missing.map((a) => a.name),
    zip: [
      { name: 'manifest.json', data: JSON.stringify(manifest, null, 2) },
      { name: 'library.json', data: JSON.stringify(bundle, null, 2) },
      ...bundled.map((a) => ({ name: `assets/${a.hash}`, path: store.asset(a.hash) })),
      ...contents.map((n) => ({
        name: `notes/${sanitizeFilename(label(n))}-${n.id.slice(0, 8)}.md`,
        data: renderEntryMarkdown(n, byId),
      })),
    ],
  }
}

/** 在記憶體中產生匯出內容。maxAssetBytes 限制可放入記憶體的原檔總量。 */
export function buildExport(
  store: LibraryStore,
  entries: Entry[],
  format: ExportFormat,
  maxAssetBytes = Infinity,
): ExportOutput {
  const { text, zip, ...summary } = planExport(store, entries, format)
  if (!zip) return { ...summary, data: Buffer.from(text || '', 'utf8') }
  const paths = zip.flatMap((z) => ('path' in z ? [z.path] : []))
  if (maxAssetBytes < Infinity && paths.reduce((sum, path) => sum + statSync(path).size, 0) > maxAssetBytes) {
    throw new CoreError(413, 'EXPORT_TOO_LARGE', '匯出內容過大，請以 raw 模式下載或減少筆記')
  }
  return {
    ...summary,
    data: createZip(zip.map((z) => ('path' in z ? { name: z.name, data: readFileSync(z.path) } : z))),
  }
}

/** 直接寫入檔案，原檔以串流複製，不受記憶體大小限制。 */
export async function exportToFile(
  store: LibraryStore,
  entries: Entry[],
  format: ExportFormat,
  dest: string,
): Promise<ExportSummary> {
  const { text, zip, ...summary } = planExport(store, entries, format)
  if (zip) await writeZip(dest, zip)
  else {
    const tmp = `${dest}.tmp`
    try {
      await writeFile(tmp, text || '')
      await rename(tmp, dest)
    } catch (err) {
      await rm(tmp, { force: true })
      throw err
    }
  }
  return summary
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
  const assets: ParsedImportData['assets'] = new Map()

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

  const zip = openZip(typeof rawData === 'string' ? Buffer.from(rawData, 'base64') : rawData)
  return zipFormat(() => parseZipPackage(zip, true))
}

function zipFormat<T>(run: () => T): T {
  try {
    return run()
  } catch (err) {
    if (err instanceof CoreError) throw err
    throw new CoreError(
      422,
      'INVALID_IMPORT_ZIP',
      `無法解析 ZIP 檔案: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

const openZip = (source: string | Buffer) => zipFormat(() => new ZipReader(source))

function parseZipPackage(zip: ZipReader, withData: boolean): ParsedImportData {
  const warnings: string[] = []
  const assets: ParsedImportData['assets'] = new Map()
  const byName = new Map(zip.entries.map((z) => [z.name, z]))
  const known = new Map<string, AssetMeta>()
  const manifest = byName.get('manifest.json')
  if (manifest) {
    try {
      const m = JSON.parse(zip.read(manifest).toString('utf8')) as { assets?: AssetMeta[] }
      for (const a of m.assets || []) known.set(a.hash, a)
    } catch {
      warnings.push('ZIP manifest.json 解析失敗，改由檔案內容推導附件資訊')
    }
  }

  for (const z of zip.entries) {
    const hash = z.name.startsWith('assets/') ? z.name.slice('assets/'.length) : ''
    if (!HASH.test(hash)) continue
    const data = withData ? zip.read(z) : undefined
    if (data && createHash('sha256').update(data).digest('hex') !== hash) {
      warnings.push(`附件 ${hash.slice(0, 12)} 雜湊校驗失敗，已略過`)
      continue
    }
    const meta = known.get(hash)
    assets.set(hash, {
      data,
      meta: {
        hash,
        name: safeFileName(String(meta?.name || hash.slice(0, 12))),
        mime: String(meta?.mime || 'application/octet-stream'),
        size: z.size,
      },
    })
  }

  const items: Entry[] = []
  const library = byName.get('library.json')
  if (library) {
    const parsed = parseImportPayload('json', zip.read(library))
    items.push(...parsed.items)
    warnings.push(...parsed.warnings)
  } else {
    for (const z of zip.entries) {
      if (!z.name.toLowerCase().endsWith('.md')) continue
      const base = z.name.split('/').pop() || 'note.md'
      items.push(...parseMarkdownToEntries(zip.read(z).toString('utf8'), base.replace(/\.md$/i, '')))
    }
  }
  return { format: 'zip', items, assets, warnings }
}

/** 由檔案匯入。預覽只讀取 ZIP 索引與筆記內容，原檔在 stage 才串流寫入並校驗。 */
export async function withImportFile<T>(
  store: LibraryStore,
  format: ExportFormat,
  path: string,
  filename: string | undefined,
  use: (parsed: ParsedImportData, stage: () => Promise<void>) => T | Promise<T>,
): Promise<T> {
  if (format !== 'zip') return use(parseImportPayload(format, readFileSync(path), filename), async () => {})
  const zip = openZip(path)
  try {
    const parsed = zipFormat(() => parseZipPackage(zip, false))
    return await use(parsed, () => stageAssets(store, zip, parsed))
  } finally {
    zip.close()
  }
}

async function stageAssets(store: LibraryStore, zip: ZipReader, parsed: ParsedImportData) {
  const byName = new Map(zip.entries.map((z) => [z.name, z]))
  for (const [hash, { meta }] of [...parsed.assets]) {
    const z = byName.get(`assets/${hash}`)!
    try {
      // 即使本機已有相同雜湊也要校驗，否則只憑雜湊就能取得他人的原檔
      await store.addStream(meta.name, zip.stream(z), z.size, hash)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOSPC') throw err
      parsed.assets.delete(hash)
      parsed.warnings.push(`「${meta.name}」內容校驗失敗，已略過`)
    }
  }
}

const HASH = /^[0-9a-f]{64}$/

function cleanAsset(store: LibraryStore, raw: unknown): Asset | undefined {
  const a = raw as Asset | undefined
  if (!a || typeof a !== 'object' || !HASH.test(String(a.hash))) return undefined
  const name = safeFileName(String(a.name || a.hash.slice(0, 12)))
  const local = store.hasAssetFile(a.hash)
  return {
    hash: a.hash,
    name,
    mime: String(a.mime || (local ? store.sniffAsset(a.hash, name) : 'application/octet-stream')),
    ...(typeof a.size === 'number' ? { size: a.size } : {}),
  }
}

/** 套用到區塊與分欄內的所有區塊。 */
const mapBlocks = (blocks: Block[], fn: (b: Block) => Block): Block[] =>
  blocks.map((b) => {
    const out = fn(b)
    return out.columns ? { ...out, columns: out.columns.map((c) => mapBlocks(c, fn)) } : out
  })

export function previewImport(
  store: LibraryStore,
  existingItems: Entry[],
  parsed: ParsedImportData,
  usable: (hash: string) => boolean = (hash) => store.hasAssetFile(hash),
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

    for (const a of entryAssets(inc)) {
      const hash = String(a.hash)
      if (!parsed.assets.has(hash) && !usable(hash))
        missingRefs.push({ noteTitle: incTitle, kind: 'asset', target: a.name || hash.slice(0, 12) })
    }
    mapBlocks(inc.blocks, (b) => {
      if ((b.type === 'link' || b.type === 'embed') && b.target && !existingById.has(b.target) && !incomingIds.has(b.target))
        missingRefs.push({ noteTitle: incTitle, kind: 'link', target: b.target })
      return b
    })
  }

  return {
    format: parsed.format,
    newNotes: parsed.items.filter((e) => !e.folder && !e.file).length,
    newFiles: parsed.items.filter((e) => !e.folder && e.file).length,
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
  opts?: {
    targetFolderId?: string
    allowPrivate?: boolean
    /** 未附在匯入內容中的原檔是否可用。提供時，不可用的引用一律移除。 */
    usable?: (hash: string) => boolean
    /** 匯入者可見的既有項目，用來判斷可否作為歸屬。 */
    visible?: (n: Entry) => boolean
  },
): { nextItems: Entry[]; result: ImportResult } {
  const warnings = [...parsed.warnings]
  let importedAssets = 0

  // 1. Verify and persist all assets from the package
  for (const [hash, { data, meta }] of parsed.assets) {
    if (data) store.writeVerifiedAsset(hash, data, meta)
    importedAssets++
  }

  const nextItems = existingItems.map((e) => structuredClone(e))
  const existingById = new Map(nextItems.map((e) => [e.id, e]))
  const usable = (hash: string) => !opts?.usable || parsed.assets.has(hash) || opts.usable(hash)
  const renamedIds: Record<string, string> = {}

  let importedNotes = 0
  let importedFiles = 0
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
      item.blocks = mapBlocks(item.blocks, (b) => ({
        ...b,
        private: false,
        runs: b.runs?.map((r) => ({ text: r.text, ...(r.marks ? { marks: r.marks } : {}) })),
      }))
    }

    delete item.purgedContent
    if (item.folder || !item.file) {
      delete item.file
      delete item.description
    } else {
      const file = cleanAsset(store, item.file)
      if (!file || !usable(file.hash)) {
        skipped++
        warnings.push(`略過檔案「${label(item)}」（匯入內容沒有附上原檔）`)
        continue
      }
      item.file = file
      item.blocks = []
      if (item.description !== undefined) item.description = String(item.description)
    }
    item.blocks = mapBlocks(item.blocks, (b) => {
      if (!b.asset) return b
      const { asset: raw, ...rest } = b
      const asset = cleanAsset(store, raw)
      if (asset && usable(asset.hash)) return { ...rest, asset }
      warnings.push(`「${label(item)}」的附件「${raw.name}」沒有附上原檔，已移除`)
      return rest
    })

    const existing = existingById.get(item.id)
    if (existing) {
      if (policy === 'skip') {
        skipped++
        continue
      }
      if (policy === 'overwrite' && existing.file && existing.locked) {
        skipped++
        warnings.push(`檔案「${label(existing)}」已鎖定，未覆蓋`)
        continue
      }
      // 檔案、筆記與資料夾不能互相取代
      const sameKind = Boolean(existing.file) === Boolean(item.file) && existing.folder === Boolean(item.folder)
      if (policy === 'keep_both' || !sameKind) {
        const newId = uid()
        renamedIds[item.id] = newId
        item.id = newId
      } else if (policy === 'overwrite') {
        overwritten++
        if (existing.purgedContent) item.purgedContent = existing.purgedContent
      }
    }
    accepted.push(item)
  }

  // Second pass: remap parent and link targets if IDs were renamed, sanitize blocks & timestamps
  const acceptedById = new Map(accepted.map((a) => [a.id, a]))
  const now = Date.now()

  for (const item of accepted) {
    if (item.parent && renamedIds[item.parent]) {
      item.parent = renamedIds[item.parent]
    }
    if (opts?.targetFolderId && !item.parent) {
      item.parent = opts.targetFolderId
    }
    const existingParent = existingById.get(item.parent)
    const parent =
      acceptedById.get(item.parent) ||
      (existingParent && !existingParent.deletedAt && (!opts?.visible || opts.visible(existingParent))
        ? existingParent
        : undefined)
    const holds = parent && !parent.file && (parent.folder || (!item.folder && !item.file))
    if (item.parent && !holds) {
      warnings.push(`「${label(item)}」的原歸屬不存在，已移至根目錄`)
      item.parent = opts?.targetFolderId || ''
    }

    item.blocks = item.folder || item.file
      ? []
      : normalize(
          mapBlocks(item.blocks, (b) => {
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
      else if (item.file) importedFiles++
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
      importedFiles,
      importedFolders,
      importedAssets,
      skipped,
      overwritten,
      renamedIds,
      warnings,
    },
  }
}
