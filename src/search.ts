import {
  below,
  fileKind,
  filterTableRows,
  hasPrivateContent,
  label,
  resolveEmbedForUser,
  runsToText,
  type AgentConfig,
  type BacklinkItem,
  type Block,
  type CompoundSearchFilter,
  type Entry,
  type Hit,
} from './model.ts'
export { filterTableRows, resolveEmbedForUser, type ResolvedUserEmbed } from './model.ts'
import { canAgentSeeEntry, projectNoteForAgent, type ProjectedBlock } from './privacy.ts'

// ============================================================================
// Boolean Query Parser & Evaluator (AND / OR / NOT / parentheses / quotes)
// ============================================================================

type Token =
  | { type: 'LPAREN' }
  | { type: 'RPAREN' }
  | { type: 'AND' }
  | { type: 'OR' }
  | { type: 'NOT' }
  | { type: 'TERM'; value: string }

function tokenizeQuery(input: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < input.length) {
    const ch = input[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '(') {
      tokens.push({ type: 'LPAREN' })
      i++
      continue
    }
    if (ch === ')') {
      tokens.push({ type: 'RPAREN' })
      i++
      continue
    }
    if (ch === '"') {
      let j = i + 1
      let buf = ''
      while (j < input.length && input[j] !== '"') {
        buf += input[j]
        j++
      }
      i = j < input.length ? j + 1 : j
      if (buf) tokens.push({ type: 'TERM', value: buf.toLowerCase() })
      continue
    }
    let j = i
    while (j < input.length && !/[\s()"]/.test(input[j])) j++
    const word = input.slice(i, j)
    i = j
    if (word === 'AND') tokens.push({ type: 'AND' })
    else if (word === 'OR') tokens.push({ type: 'OR' })
    else if (word === 'NOT') tokens.push({ type: 'NOT' })
    else if (word.startsWith('-') && word.length > 1) {
      tokens.push({ type: 'NOT' })
      tokens.push({ type: 'TERM', value: word.slice(1).toLowerCase() })
    } else {
      tokens.push({ type: 'TERM', value: word.toLowerCase() })
    }
  }
  return tokens
}

export function extractPositiveTerms(query: string): string[] {
  const tokens = tokenizeQuery(query)
  const out: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.type === 'TERM') {
      const prev = tokens[i - 1]
      if (!prev || prev.type !== 'NOT') out.push(t.value)
    }
  }
  return out
}

export function evaluateBooleanQuery(query: string, haystack: string): boolean {
  const trimmed = query.trim()
  if (!trimmed) return true
  const tokens = tokenizeQuery(trimmed)
  if (!tokens.length) return true
  const lower = haystack.toLowerCase()
  let pos = 0

  function parseOr(): boolean {
    let left = parseAnd()
    while (pos < tokens.length && tokens[pos].type === 'OR') {
      pos++
      const right = parseAnd()
      left = left || right
    }
    return left
  }

  function parseAnd(): boolean {
    let left = parseNot()
    while (pos < tokens.length) {
      const next = tokens[pos]
      if (next.type === 'AND') {
        pos++
        const right = parseNot()
        left = left && right
      } else if (next.type === 'TERM' || next.type === 'NOT' || next.type === 'LPAREN') {
        // Implicit AND between adjacent terms
        const right = parseNot()
        left = left && right
      } else {
        break
      }
    }
    return left
  }

  function parseNot(): boolean {
    if (pos < tokens.length && tokens[pos].type === 'NOT') {
      pos++
      return !parseNot()
    }
    return parsePrimary()
  }

  function parsePrimary(): boolean {
    if (pos >= tokens.length) return true
    const t = tokens[pos]
    if (t.type === 'LPAREN') {
      pos++
      const val = parseOr()
      if (pos < tokens.length && tokens[pos].type === 'RPAREN') pos++
      return val
    }
    if (t.type === 'TERM') {
      pos++
      return lower.includes(t.value)
    }
    pos++
    return true
  }

  return parseOr()
}

// ============================================================================
// Hierarchical Tag Matching (parent tag includes descendants: "旅行" -> "旅行/東北角")
// ============================================================================

export function matchesHierarchyTag(tags: string[], filterTag: string): boolean {
  const clean = filterTag.replace(/^#/, '').trim()
  if (!clean) return true
  return tags.some((t) => t === clean || t.startsWith(clean + '/'))
}

// ============================================================================
// Backlinks (A18)
// ============================================================================

export function computeBacklinks(
  items: Entry[],
  targetNoteId: string,
  opts?: { secret: string; agent: AgentConfig | null },
): BacklinkItem[] {
  const out: BacklinkItem[] = []
  const seen = new Set<string>()
  const agent = opts?.agent ?? null

  const scanBlocks = (note: Entry, bs: Block[]) => {
    for (const b of bs) {
      if (agent && b.private && !agent.permissions.readPrivate) continue
      if ((b.type === 'link' || b.type === 'embed') && b.target === targetNoteId) {
        const key = `${note.id}:${b.id}`
        if (!seen.has(key)) {
          seen.add(key)
          out.push({
            sourceNoteId: note.id,
            sourceTitle: label(note),
            blockId: b.id,
            kind: b.type,
            snippet: b.type === 'embed' ? '嵌入此項目' : '連結至此項目',
          })
        }
      }
      if (b.columns) {
        for (const col of b.columns) scanBlocks(note, col)
      }
    }
  }

  for (const n of items) {
    if (n.deletedAt || n.folder || n.id === targetNoteId) continue
    if (agent && !canAgentSeeEntry(agent, items, n)) continue
    scanBlocks(n, n.blocks)
    // Also check relation typedProperties
    if (n.typedProperties) {
      for (const [k, prop] of Object.entries(n.typedProperties)) {
        if (prop.type === 'relation') {
          const targets = Array.isArray(prop.value) ? prop.value : [prop.value]
          if (targets.includes(targetNoteId)) {
            const key = `${n.id}:prop:${k}`
            if (!seen.has(key)) {
              seen.add(key)
              out.push({
                sourceNoteId: n.id,
                sourceTitle: label(n),
                blockId: '',
                kind: 'relation',
                snippet: `屬性「${k}」關聯`,
              })
            }
          }
        }
      }
    }
  }
  return out
}

// ============================================================================
// Compound Search (User + Privacy-Enforced Agent)
// ============================================================================

function flattenProjectedBlockText(pb: ProjectedBlock): string {
  const parts: Array<string | undefined> = []
  if (pb.text) parts.push(pb.text)
  if (pb.asset) parts.push(pb.asset.name)
  if (pb.imageMeta?.caption) parts.push(pb.imageMeta.caption)
  if (pb.ocrText) parts.push(pb.ocrText)
  if (pb.transcript) parts.push(pb.transcript)
  if (pb.dateValue) parts.push(pb.dateValue)
  if (pb.location?.name) parts.push(pb.location.name)
  if (pb.location?.address) parts.push(pb.location.address)
  if (pb.cells) parts.push(pb.cells.flat().join(' '))
  if (pb.embedded?.file) parts.push(pb.embedded.title, pb.embedded.description)
  if (pb.embedded?.status === 'ok' && pb.embedded.blocks) {
    for (const eb of pb.embedded.blocks) parts.push(flattenProjectedBlockText(eb))
  }
  if (pb.columns) {
    for (const col of pb.columns) {
      for (const sub of col) parts.push(flattenProjectedBlockText(sub))
    }
  }
  return parts.filter(Boolean).join(' ')
}

function flattenUserBlockText(b: Block, items: Entry[], depth = 0): string {
  const parts: Array<string | undefined> = [
    b.runs?.length ? runsToText(b.runs) : b.text,
    b.asset?.name,
    b.imageMeta?.caption,
    b.ocrText,
    b.transcript,
    b.dateValue,
    b.location?.name,
    b.location?.address,
    b.cells?.flat().join(' '),
  ]
  if (b.type === 'embed' && depth < 1) {
    const resolved = resolveEmbedForUser(items, b.target, b.targetBlockId)
    if (resolved.status === 'ok') {
      if (resolved.sourceNote.file) parts.push(label(resolved.sourceNote), resolved.sourceNote.description)
      for (const sb of resolved.blocks) parts.push(flattenUserBlockText(sb, items, depth + 1))
    }
  }
  if (b.columns) {
    for (const col of b.columns) {
      for (const sub of col) parts.push(flattenUserBlockText(sub, items, depth))
    }
  }
  return parts.filter(Boolean).join(' ')
}

function noteHasBlockType(blocks: Block[], kind: string, allowPrivate: boolean): boolean {
  for (const b of blocks) {
    if (b.private && !allowPrivate) continue
    if (b.type === kind) return true
    if (b.columns) {
      for (const col of b.columns) {
        if (noteHasBlockType(col, kind, allowPrivate)) return true
      }
    }
  }
  return false
}

function noteHasUnchecked(blocks: Block[], allowPrivate: boolean): boolean {
  for (const b of blocks) {
    if (b.private && !allowPrivate) continue
    if (b.type === 'check' && !b.checked) return true
    if (b.columns) {
      for (const col of b.columns) {
        if (noteHasUnchecked(col, allowPrivate)) return true
      }
    }
  }
  return false
}

function noteLinksTo(note: Entry, targetId: string, allowPrivate: boolean): boolean {
  const scan = (bs: Block[]): boolean => {
    for (const b of bs) {
      if (b.private && !allowPrivate) continue
      if ((b.type === 'link' || b.type === 'embed') && b.target === targetId) return true
      if (b.columns && b.columns.some((col) => scan(col))) return true
    }
    return false
  }
  if (scan(note.blocks)) return true
  if (note.typedProperties) {
    for (const prop of Object.values(note.typedProperties)) {
      if (prop.type === 'relation') {
        const vals = Array.isArray(prop.value) ? prop.value : [prop.value]
        if (vals.includes(targetId)) return true
      }
    }
  }
  return false
}

function matchesProperty(note: Entry, propFilter: NonNullable<CompoundSearchFilter['property']>): boolean {
  const { key, value, op = 'contains' } = propFilter
  const rawVal =
    note.typedProperties?.[key]?.value !== undefined
      ? note.typedProperties[key].value
      : note.properties?.[key]
  if (rawVal === undefined || rawVal === null) return false
  if (op === 'exists' || value === undefined) return true
  const strVal = Array.isArray(rawVal)
    ? rawVal.join(' ')
    : typeof rawVal === 'object'
      ? JSON.stringify(rawVal)
      : String(rawVal)
  if (op === 'eq') return strVal.toLowerCase() === value.toLowerCase()
  return strVal.toLowerCase().includes(value.toLowerCase())
}

export type CompoundSearchResultItem = {
  noteId: string
  blockId: string
  title: string
  snippet: string
  hasPrivate: boolean
  matchSource: 'title' | 'block' | 'ocr' | 'table' | 'filter'
  updated: number
  tags: string[]
}

export function runCompoundSearch(
  items: Entry[],
  query: string,
  filter: CompoundSearchFilter = {},
  opts: { secret: string; agent: AgentConfig | null },
): CompoundSearchResultItem[] {
  const agent = opts.agent
  const allowPrivate = !agent || agent.permissions.readPrivate
  const folderScope = filter.folderId ? below(items, filter.folderId) : null
  const positiveTerms = extractPositiveTerms(query)
  const results: CompoundSearchResultItem[] = []

  for (const note of items) {
    if (note.folder) continue
    if (agent) {
      if (!canAgentSeeEntry(agent, items, note, { allowTrash: Boolean(filter.includeTrash) })) continue
    } else {
      if (note.deletedAt && !filter.includeTrash) continue
    }

    if (folderScope && !folderScope.has(note.id) && !folderScope.has(note.parent)) continue
    if (filter.tag && !matchesHierarchyTag(note.tags, filter.tag)) continue
    if (filter.archived !== undefined && Boolean(note.archived) !== filter.archived) continue
    if (filter.locked !== undefined && Boolean(note.locked) !== filter.locked) continue
    if (filter.pinned !== undefined && Boolean(note.pinned) !== filter.pinned) continue
    if (filter.fav !== undefined && Boolean(note.fav) !== filter.fav) continue
    if (filter.createdBy && (note.createdBy || 'Peter').toLowerCase() !== filter.createdBy.toLowerCase()) continue
    if (filter.dateFrom !== undefined && note.updated < filter.dateFrom && note.created < filter.dateFrom) continue
    if (filter.dateTo !== undefined && note.updated > filter.dateTo && note.created > filter.dateTo) continue
    if (
      filter.blockType &&
      !(note.file && fileKind(note.file) === filter.blockType) &&
      !noteHasBlockType(note.blocks, filter.blockType, allowPrivate)
    )
      continue
    if (filter.hasUnchecked && !noteHasUnchecked(note.blocks, allowPrivate)) continue
    if (filter.linkedTo && !noteLinksTo(note, filter.linkedTo, allowPrivate)) continue
    if (filter.property && !matchesProperty(note, filter.property)) continue

    // Privacy-aware tableFilter (A18!)
    let tableMatchBlockId = ''
    let tableMatchSnippet = ''
    let tableMatchHasPrivate = false
    if (filter.tableFilter) {
      let anyTableMatched = false
      for (const b of note.blocks) {
        if (b.type !== 'table') continue
        const tf = filterTableRows(b, filter.tableFilter.query, filter.tableFilter.column, allowPrivate)
        if (tf.matchedRows.length > 0) {
          anyTableMatched = true
          tableMatchBlockId = b.id
          tableMatchHasPrivate = tf.hasPrivateMatch
          const row = b.cells?.[tf.matchedRows[0]] || []
          tableMatchSnippet = row.join(' | ')
          break
        }
      }
      if (!anyTableMatched) continue
    }

    // Build authorized searchable text for boolean query evaluation
    const propText = [
      ...Object.entries(note.properties || {}).map(([k, v]) => `${k} ${v}`),
      ...Object.entries(note.typedProperties || {}).map(([k, v]) => `${k} ${String(v.value ?? '')}`),
      // 能走到這裡的檔案都已通過授權判斷
      note.file?.name || '',
      note.description || '',
    ].join(' ')

    let fullText = ''
    let displayTitle = label(note)
    let hitBlockId = tableMatchBlockId
    let snippet = tableMatchSnippet
    let matchSource: CompoundSearchResultItem['matchSource'] = tableMatchBlockId ? 'table' : 'filter'
    let hasPrivate = Boolean(note.private || tableMatchHasPrivate)

    if (agent) {
      const proj = projectNoteForAgent(opts.secret, agent, items, note)
      displayTitle = proj.displayTitle
      const blockTexts = proj.blocks.map((pb) => ({
        id: pb.id,
        text: flattenProjectedBlockText(pb),
        hasOcr: Boolean(pb.ocrText || pb.transcript),
        rawOcr: [pb.ocrText, pb.transcript].filter(Boolean).join(' '),
      }))
      fullText = [proj.title, ...proj.tags, propText, ...blockTexts.map((x) => x.text)].join(' ')
      if (!evaluateBooleanQuery(query, fullText)) continue

      if (positiveTerms.length > 0) {
        const hitBlk = blockTexts.find((bt) =>
          positiveTerms.some((term) => bt.text.toLowerCase().includes(term)),
        )
        if (hitBlk) {
          hitBlockId = hitBlk.id
          snippet = hitBlk.text.slice(0, 140)
          matchSource =
            hitBlk.hasOcr && positiveTerms.some((term) => hitBlk.rawOcr.toLowerCase().includes(term))
              ? 'ocr'
              : 'block'
        } else {
          snippet = [proj.title, proj.description, ...proj.tags].filter(Boolean).join(' ')
          matchSource = 'title'
        }
      } else if (!snippet) {
        snippet = blockTexts.find((x) => x.text.trim())?.text.slice(0, 140) || displayTitle
      }
    } else {
      const blockTexts = note.blocks.map((b) => ({
        b,
        text: flattenUserBlockText(b, items),
        rawOcr: [b.ocrText, b.transcript].filter(Boolean).join(' '),
      }))
      fullText = [note.title, ...note.tags, propText, ...blockTexts.map((x) => x.text)].join(' ')
      if (!evaluateBooleanQuery(query, fullText)) continue

      if (positiveTerms.length > 0) {
        const hitEntry = blockTexts.find((bt) =>
          positiveTerms.some((term) => bt.text.toLowerCase().includes(term)),
        )
        if (hitEntry) {
          hitBlockId = hitEntry.b.id
          snippet = hitEntry.text.slice(0, 140)
          hasPrivate = Boolean(note.private || hasPrivateContent(hitEntry.b))
          matchSource =
            hitEntry.rawOcr && positiveTerms.some((term) => hitEntry.rawOcr.toLowerCase().includes(term))
              ? 'ocr'
              : 'block'
        } else {
          snippet = [note.title, note.description, ...note.tags].filter(Boolean).join(' ')
          matchSource = 'title'
        }
      } else if (!snippet) {
        const first = blockTexts.find((x) => x.text.trim())
        snippet = first?.text.slice(0, 140) || displayTitle
        if (first) hasPrivate = Boolean(note.private || hasPrivateContent(first.b))
      }
    }

    results.push({
      noteId: note.id,
      blockId: hitBlockId,
      title: displayTitle,
      snippet,
      hasPrivate,
      matchSource,
      updated: note.updated,
      tags: note.tags,
    })
  }

  return results.sort((a, b) => b.updated - a.updated)
}

export function toUserHits(items: CompoundSearchResultItem[]): Hit[] {
  return items.map((r) => ({
    id: r.noteId,
    block: r.blockId,
    snippet: r.snippet,
    hasPrivate: r.hasPrivate,
    matchSource: r.matchSource,
  }))
}

export function expandTemplateTokens(text: string, now = new Date()): string {
  const yyyy = String(now.getFullYear())
  const mm = String(now.getMonth() + 1).padStart(2, '0')
  const dd = String(now.getDate()).padStart(2, '0')
  const hh = String(now.getHours()).padStart(2, '0')
  const mi = String(now.getMinutes()).padStart(2, '0')
  const dateStr = `${yyyy}-${mm}-${dd}`
  const timeStr = `${hh}:${mi}`
  return text
    .replace(/\{\{date\}\}/gi, dateStr)
    .replace(/\{\{time\}\}/gi, timeStr)
    .replace(/\{\{datetime\}\}/gi, `${dateStr} ${timeStr}`)
}
