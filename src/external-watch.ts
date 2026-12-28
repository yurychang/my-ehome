import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  watch,
  type FSWatcher,
} from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { LibraryStore } from './library.ts'
import {
  validParent,
  normalize,
  runsToHtml,
  runsToText,
  types,
  uid,
  type Entry,
  type ExternalIssue,
  type Library,
} from './model.ts'

export const EXTERNAL_ACTOR = { type: 'user' as const, id: 'external', name: '外部檔案修改' }

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

function validateExternalEntry(
  raw: unknown,
  expectedId: string,
): { ok: true; entry: Entry } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'JSON 根節點必須為物件' }
  }
  const obj = raw as Record<string, unknown>
  if (obj.id !== expectedId) {
    return { ok: false, reason: `筆記 ID (${String(obj.id)}) 與檔名 (${expectedId}) 不符` }
  }
  if (typeof obj.folder !== 'boolean') {
    return { ok: false, reason: '缺少布林欄位 folder' }
  }
  if (typeof obj.title !== 'string') {
    return { ok: false, reason: '缺少字串欄位 title' }
  }
  if (typeof obj.parent !== 'string') {
    return { ok: false, reason: '缺少字串欄位 parent' }
  }
  if (!Array.isArray(obj.blocks)) {
    return { ok: false, reason: '缺少 blocks 陣列' }
  }
  if (obj.file !== undefined) {
    const f = obj.file as Record<string, unknown> | null
    if (
      obj.folder ||
      !f ||
      typeof f.hash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(f.hash) ||
      typeof f.name !== 'string' ||
      typeof f.mime !== 'string'
    )
      return { ok: false, reason: '檔案欄位 file 格式無效' }
  }
  const validKinds = new Set(Object.keys(types))
  for (let i = 0; i < obj.blocks.length; i++) {
    const b = obj.blocks[i] as Record<string, unknown>
    if (!b || typeof b !== 'object') return { ok: false, reason: `第 ${i + 1} 個區塊格式無效` }
    if (typeof b.id !== 'string' || !b.id) return { ok: false, reason: `第 ${i + 1} 個區塊缺少 id` }
    if (typeof b.type !== 'string' || !validKinds.has(b.type)) {
      return { ok: false, reason: `第 ${i + 1} 個區塊類型無效 (${String(b.type)})` }
    }
    if (typeof b.text !== 'string') {
      return { ok: false, reason: `第 ${i + 1} 個區塊缺少 text` }
    }
  }
  const parsed = structuredClone(obj) as unknown as Entry
  if (!Array.isArray(parsed.tags)) parsed.tags = []
  if (typeof parsed.deletedAt !== 'number') parsed.deletedAt = 0
  if (typeof parsed.order !== 'number') parsed.order = Date.now()
  if (typeof parsed.created !== 'number') parsed.created = Date.now()
  if (typeof parsed.updated !== 'number') parsed.updated = Date.now()
  if (typeof parsed.revision !== 'string' || !parsed.revision) parsed.revision = uid()
  if (parsed.file) parsed.blocks = []
  else if (!parsed.folder) {
    parsed.blocks = normalize(
      parsed.blocks.map((blk) => {
        const b = { ...blk }
        if (b.runs?.length) {
          if (runsToText(b.runs) === b.text) {
            b.html = runsToHtml(b.runs)
          } else {
            // External editor updated plain `text` directly -> drop stale cached html/runs
            delete b.runs
            delete b.html
          }
        } else if (b.html) {
          const stripped = b.html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')
          if (stripped !== b.text) delete b.html
        }
        return b
      }),
    )
  }
  return { ok: true, entry: parsed }
}

export type ExternalScanResult = {
  updatedEntries: Entry[]
  newIssues: ExternalIssue[]
  nextItems: Entry[]
}

/**
 * Inspects `notes/*.json` for external edits (A16):
 * - Valid external JSON changes are adopted into the library and recorded as external revisions.
 * - Corrupted / invalid JSON keeps the last valid version in memory and records an issue without deleting the file.
 * - Transient empty/unreadable files are NOT treated as deletions.
 */
export function scanExternalNoteFiles(
  store: LibraryStore,
  currentLib: Library,
  existingIssues: ExternalIssue[],
): ExternalScanResult {
  const notesDir = join(store.dir, 'notes')
  if (!existsSync(notesDir)) {
    return { updatedEntries: [], newIssues: [], nextItems: currentLib.items }
  }

  const byId = new Map(currentLib.items.map((n) => [n.id, n]))
  const nextItems = currentLib.items.map((n) => structuredClone(n))
  const updatedEntries: Entry[] = []
  const newIssues: ExternalIssue[] = []

  let files: string[]
  try {
    files = readdirSync(notesDir)
  } catch {
    return { updatedEntries: [], newIssues: [], nextItems: currentLib.items }
  }

  for (const name of files) {
    if (!name.endsWith('.json') || name.endsWith('.tmp')) continue
    const id = name.slice(0, -5)
    if (!/^[a-f0-9-]{36}$/.test(id)) continue

    const filePath = join(notesDir, name)
    let raw: string
    try {
      raw = readFileSync(filePath, 'utf8')
    } catch {
      // Transient read failure is NOT deletion (sync.md)
      continue
    }
    if (!raw.trim()) {
      // File may still be mid-write by external editor
      continue
    }

    const fileHash = sha256(raw)
    const selfWrite = store.recentSelfWrites.get(id)
    if (selfWrite && selfWrite.hash === fileHash) {
      continue
    }

    const existing = byId.get(id)
    if (existing && sha256(JSON.stringify(existing)) === fileHash) {
      continue
    }

    // Parse & validate external file
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(raw)
    } catch (err) {
      const reason = `外部 JSON 語法損壞，已保留上一有效版本: ${err instanceof Error ? err.message : String(err)}`
      const dup = existingIssues.find((x) => !x.resolved && x.noteId === id && x.reason === reason)
      if (!dup) {
        const qDir = join(store.dir, '.local', 'external-quarantine')
        mkdirSync(qDir, { recursive: true })
        const qPath = join(qDir, `${id}-${Date.now()}.json`)
        try {
          copyFileSync(filePath, qPath)
        } catch {}
        newIssues.push({
          id: uid(),
          noteId: id,
          filePath,
          at: Date.now(),
          reason,
          quarantinePath: qPath,
          resolved: false,
        })
      }
      continue
    }

    const check = validateExternalEntry(parsedJson, id)
    if (!check.ok) {
      const reason = `外部 JSON 結構驗證失敗，已保留上一有效版本: ${check.reason}`
      const dup = existingIssues.find((x) => !x.resolved && x.noteId === id && x.reason === reason)
      if (!dup) {
        newIssues.push({
          id: uid(),
          noteId: id,
          filePath,
          at: Date.now(),
          reason,
          resolved: false,
        })
      }
      continue
    }

    const incoming = check.entry
    // Check cycle before adopting
    const parentTrashed =
      !incoming.deletedAt &&
      incoming.parent !== existing?.parent &&
      nextItems.some((x) => x.id === incoming.parent && x.deletedAt)
    if (!validParent(nextItems, incoming) || parentTrashed) {
      const reason = '外部 JSON 的父項無效或造成循環歸屬，已保留上一有效版本'
      const dup = existingIssues.find((x) => !x.resolved && x.noteId === id && x.reason === reason)
      if (!dup) {
        newIssues.push({
          id: uid(),
          noteId: id,
          filePath,
          at: Date.now(),
          reason,
          resolved: false,
        })
      }
      continue
    }

    // Ensure new revision if external editor kept the old revision string
    if (existing && incoming.revision === existing.revision) {
      incoming.revision = uid()
    }
    incoming.updated = Date.now()
    incoming.updatedBy = EXTERNAL_ACTOR.name

    const idx = nextItems.findIndex((x) => x.id === id)
    if (idx >= 0) nextItems[idx] = incoming
    else nextItems.push(incoming)
    updatedEntries.push(incoming)
  }

  return { updatedEntries, newIssues, nextItems }
}

export class ExternalNoteWatcher {
  private watcher: FSWatcher | null = null
  private timer: NodeJS.Timeout | null = null
  private dir: string
  private onTrigger: () => void

  constructor(notesDir: string, onTrigger: () => void) {
    this.dir = notesDir
    this.onTrigger = onTrigger
  }

  start() {
    if (this.watcher || !existsSync(this.dir)) return
    try {
      this.watcher = watch(this.dir, { persistent: false }, (_event, filename) => {
        if (!filename || !filename.endsWith('.json') || filename.endsWith('.tmp')) return
        if (this.timer) clearTimeout(this.timer)
        this.timer = setTimeout(() => {
          this.timer = null
          this.onTrigger()
        }, 220)
      })
    } catch {
      // Non-fatal if OS watcher quota is exceeded; manual scan still works
    }
  }

  close() {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.watcher) {
      try {
        this.watcher.close()
      } catch {}
      this.watcher = null
    }
  }
}
