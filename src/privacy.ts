import { createHmac } from 'node:crypto'
import {
  blockRuns,
  entryAssets,
  runsToHtml,
  runsToText,
  uid,
  type AgentConfig,
  type Block,
  type Entry,
  type ImageMeta,
  type LocationMeta,
  type PageMeta,
  type RevisionRecord,
  type Run,
  type TableMeta,
  type TypedPropertyValue,
} from './model.ts'

export class CoreError extends Error {
  status: number
  code: string
  retryable: boolean
  hint?: string
  constructor(status: number, code: string, message: string, retryable = false, hint?: string) {
    super(message)
    this.status = status
    this.code = code
    this.retryable = retryable
    this.hint = hint
  }
}

export type ProjectedEmbed = {
  status: 'ok' | 'deleted' | 'unauthorized'
  title?: string
  blocks?: ProjectedBlock[]
  file?: ProjectedFile
  description?: string
}

export type ProjectedFile = { id: string; name: string; mime: string; size?: number }

export type ProjectedBlock = {
  id: string
  revision: string
  type: Block['type']
  depth: number
  checked?: boolean
  text?: string
  runs?: Array<{ text: string; private?: boolean; placeholder?: string; marks?: Run['marks'] }>
  cells?: string[][]
  tableMeta?: TableMeta
  asset?: { id: string; name: string; mime: string }
  imageMeta?: ImageMeta
  ocrText?: string
  transcript?: string
  dateValue?: string
  location?: LocationMeta
  target?: string | null
  targetBlockId?: string | null
  targetTitle?: string | null
  embedded?: ProjectedEmbed
  columns?: ProjectedBlock[][]
  private?: boolean
  placeholder?: string
  updatedBy?: string
  updatedAt?: number
}

export type ProjectedNote = {
  id: string
  kind: 'folder' | 'note' | 'file'
  file?: ProjectedFile
  description?: string
  folder: boolean
  title: string
  displayTitle: string
  parent: string
  tags: string[]
  fav: boolean
  pinned: boolean
  locked: boolean
  archived: boolean
  private: boolean
  deletedAt: number
  created: number
  updated: number
  createdBy: string
  updatedBy: string
  revision: string
  properties?: Record<string, string>
  typedProperties?: Record<string, TypedPropertyValue>
  pageMeta?: PageMeta
  blocks: ProjectedBlock[]
}

export type NoteFormat = 'json' | 'markdown' | 'text' | 'outline'

export function placeholderToken(
  secret: string,
  agentId: string,
  noteId: string,
  blockId: string,
  revision: string,
  privateId: string,
): string {
  const digest = createHmac('sha256', secret)
    .update(`${agentId}|${noteId}|${blockId}|${revision}|${privateId}`)
    .digest('hex')
    .slice(0, 8)
  return `p${digest}`
}

export function formatPlaceholder(
  kind: 'text' | 'image' | 'file',
  token: string,
): string {
  if (kind === 'image') return `[PRIVATE_IMAGE:${token}]`
  if (kind === 'file') return `[PRIVATE_FILE:${token}]`
  return `[PRIVATE:${token}]`
}

export function ancestors(items: Entry[], entry: Entry): Entry[] {
  const out: Entry[] = []
  const byId = new Map(items.map((x) => [x.id, x]))
  const seen = new Set<string>([entry.id])
  let cur = entry.parent ? byId.get(entry.parent) : undefined
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    out.push(cur)
    cur = cur.parent ? byId.get(cur.parent) : undefined
  }
  return out
}

export function isAncestorPrivate(items: Entry[], entry: Entry): boolean {
  return ancestors(items, entry).some((a) => Boolean(a.private))
}

export function isEntryEffectivelyPrivate(items: Entry[], entry: Entry): boolean {
  return Boolean(entry.private || isAncestorPrivate(items, entry))
}

export function canAgentSeeEntry(
  agent: AgentConfig,
  items: Entry[],
  entry: Entry,
  opts: { allowTrash?: boolean } = {},
): boolean {
  if (!agent.permissions.read) return false
  if (entry.deletedAt && (!agent.permissions.readTrash || opts.allowTrash === false)) return false
  if (entry.archived && !agent.permissions.readArchived) return false
  if (agent.deniedNotes.includes(entry.id)) return false
  if (entry.folder && agent.deniedFolders.includes(entry.id)) return false

  const chain = ancestors(items, entry)
  for (const anc of chain) {
    if (anc.deletedAt && !agent.permissions.readTrash) return false
    if (agent.deniedFolders.includes(anc.id) || agent.deniedNotes.includes(anc.id)) return false
    if (anc.private && !agent.permissions.readPrivate) return false
  }
  if (entry.private && !agent.permissions.readPrivate) return false

  if (agent.allowedFolders.length > 0) {
    const allowed = new Set(agent.allowedFolders)
    const inScope = allowed.has(entry.id) || chain.some((anc) => allowed.has(anc.id))
    if (!inScope) return false
  }
  return true
}

function projectFile(n: Entry): { file?: ProjectedFile; description?: string } {
  if (!n.file) return {}
  const { hash, name, mime, size } = n.file
  return { file: { id: hash, name, mime, size }, ...(n.description ? { description: n.description } : {}) }
}

function blockContainsVisibleAsset(b: Block, hash: string, canReadPrivate: boolean): boolean {
  if (b.private && !canReadPrivate) return false
  if (b.asset?.hash === hash) return true
  if (b.columns) {
    for (const col of b.columns) {
      for (const sub of col) {
        if (blockContainsVisibleAsset(sub, hash, canReadPrivate)) return true
      }
    }
  }
  return false
}

export function canAgentSeeAsset(
  agent: AgentConfig,
  items: Entry[],
  hash: string,
): boolean {
  if (!agent.permissions.read) return false
  for (const n of items) {
    if (n.folder) continue
    if (!canAgentSeeEntry(agent, items, n)) continue
    if (n.file?.hash === hash) return true
    for (const b of n.blocks) {
      if (blockContainsVisibleAsset(b, hash, agent.permissions.readPrivate)) return true
    }
  }
  return false
}

/**
 * Agent 可否把這份原檔放進筆記或檔案。只被無權查看的項目使用時一律拒絕，
 * 避免以先前得知的雜湊繞過後來加上的私密或授權限制。
 */
export function canAgentUseAsset(agent: AgentConfig, items: Entry[], hash: string): boolean {
  return (
    canAgentSeeAsset(agent, items, hash) || !items.some((n) => entryAssets(n).some((a) => a.hash === hash))
  )
}

export function projectBlockForAgent(
  secret: string,
  agent: AgentConfig,
  items: Entry[],
  note: Entry,
  b: Block,
  embedDepth = 0,
): ProjectedBlock {
  const canReadPrivate = agent.permissions.readPrivate
  const base: ProjectedBlock = {
    id: b.id,
    revision: b.revision,
    type: b.type,
    depth: b.depth,
    ...(b.type === 'check' ? { checked: Boolean(b.checked) } : {}),
    ...(b.updatedBy ? { updatedBy: b.updatedBy } : {}),
    ...(b.updatedAt ? { updatedAt: b.updatedAt } : {}),
  }

  if (b.private && !canReadPrivate) {
    const token = placeholderToken(secret, agent.id, note.id, b.id, b.revision, 'block')
    const kind =
      b.type === 'image'
        ? 'image'
        : ['file', 'audio', 'video', 'pdf'].includes(b.type)
          ? 'file'
          : 'text'
    const ph = formatPlaceholder(kind, token)
    return {
      ...base,
      private: true,
      placeholder: ph,
      ...(kind === 'text' ? { text: ph } : {}),
    }
  }

  if (b.asset) {
    return {
      ...base,
      private: Boolean(b.private),
      asset: { id: b.asset.hash, name: b.asset.name, mime: b.asset.mime },
      ...(b.imageMeta ? { imageMeta: structuredClone(b.imageMeta) } : {}),
      ...(b.ocrText ? { ocrText: b.ocrText } : {}),
      ...(b.transcript ? { transcript: b.transcript } : {}),
    }
  }

  if (b.type === 'date') {
    return {
      ...base,
      private: Boolean(b.private),
      text: b.text || b.dateValue || '',
      dateValue: b.dateValue || '',
    }
  }

  if (b.type === 'location') {
    return {
      ...base,
      private: Boolean(b.private),
      text: b.location?.name || b.text || '',
      ...(b.location ? { location: structuredClone(b.location) } : {}),
    }
  }

  if (b.type === 'columns') {
    return {
      ...base,
      private: Boolean(b.private),
      columns: (b.columns || []).map((col) =>
        col.map((sub) => projectBlockForAgent(secret, agent, items, note, sub, embedDepth)),
      ),
    }
  }

  if (b.type === 'embed') {
    const target = b.target ? items.find((x) => x.id === b.target) : undefined
    if (!target || target.deletedAt) {
      return {
        ...base,
        private: Boolean(b.private),
        target: b.target || null,
        targetBlockId: b.targetBlockId || null,
        embedded: { status: 'deleted' },
      }
    }
    if (!canAgentSeeEntry(agent, items, target)) {
      return {
        ...base,
        private: Boolean(b.private),
        target: null,
        targetBlockId: null,
        embedded: { status: 'unauthorized' },
        ...(target.file
          ? {
              placeholder: formatPlaceholder(
                'file',
                placeholderToken(secret, agent.id, note.id, b.id, b.revision, 'embed'),
              ),
            }
          : {}),
      }
    }
    if (target.file) {
      const title = projectedDisplayTitle(secret, agent, items, target)
      return {
        ...base,
        private: Boolean(b.private),
        target: target.id,
        targetBlockId: null,
        targetTitle: title,
        embedded: { status: 'ok', title, blocks: [], ...projectFile(target) },
      }
    }
    const sourceBlocks = b.targetBlockId
      ? target.blocks.filter((sb) => sb.id === b.targetBlockId)
      : target.blocks
    if (b.targetBlockId && sourceBlocks.length === 0) {
      return {
        ...base,
        private: Boolean(b.private),
        target: target.id,
        targetBlockId: b.targetBlockId,
        targetTitle: projectedDisplayTitle(secret, agent, items, target),
        embedded: { status: 'deleted' },
      }
    }
    return {
      ...base,
      private: Boolean(b.private),
      target: target.id,
      targetBlockId: b.targetBlockId || null,
      targetTitle: projectedDisplayTitle(secret, agent, items, target),
      embedded: {
        status: 'ok',
        title: projectedDisplayTitle(secret, agent, items, target),
        blocks:
          embedDepth < 2
            ? sourceBlocks.map((sb) =>
                projectBlockForAgent(secret, agent, items, target, sb, embedDepth + 1),
              )
            : [],
      },
    }
  }

  if (b.type === 'link') {
    const target = b.target ? items.find((x) => x.id === b.target) : undefined
    const visibleTarget = target && canAgentSeeEntry(agent, items, target) ? target : undefined
    return {
      ...base,
      private: Boolean(b.private),
      target: visibleTarget ? visibleTarget.id : null,
      targetTitle: visibleTarget ? projectedDisplayTitle(secret, agent, items, visibleTarget) : null,
    }
  }

  if (b.type === 'table' && b.cells) {
    const cells = b.cells.map((row, r) =>
      row.map((val, c) => {
        const pid = b.privateCells?.[`${r}:${c}`]
        if (pid && !canReadPrivate) {
          const token = placeholderToken(secret, agent.id, note.id, b.id, b.revision, pid)
          return formatPlaceholder('text', token)
        }
        return val
      }),
    )
    return {
      ...base,
      private: Boolean(b.private),
      cells,
      ...(b.tableMeta ? { tableMeta: structuredClone(b.tableMeta) } : {}),
    }
  }

  const runs = blockRuns(b)
  const projectedRuns = runs.map((r) => {
    if (r.privateId && !canReadPrivate) {
      const token = placeholderToken(secret, agent.id, note.id, b.id, b.revision, r.privateId)
      const ph = formatPlaceholder('text', token)
      return { text: ph, private: true, placeholder: ph }
    }
    return {
      text: r.text,
      ...(r.privateId ? { private: true } : {}),
      ...(r.marks?.length ? { marks: r.marks } : {}),
    }
  })

  return {
    ...base,
    private: Boolean(b.private),
    text: projectedRuns.map((r) => r.text).join(''),
    runs: projectedRuns,
  }
}

export function projectedDisplayTitle(
  secret: string,
  agent: AgentConfig,
  items: Entry[],
  note: Entry,
): string {
  if (note.title.trim()) return note.title.trim()
  if (note.file) return note.file.name
  for (const b of note.blocks) {
    const pb = projectBlockForAgent(secret, agent, items, note, b)
    const first = pb.text?.trim().split('\n')[0]?.slice(0, 60)
    if (first) return first
    if (pb.asset) return pb.asset.name
    if (pb.placeholder) return pb.placeholder
  }
  return note.folder ? '未命名資料夾' : '未命名筆記'
}

export function projectNoteForAgent(
  secret: string,
  agent: AgentConfig,
  items: Entry[],
  note: Entry,
): ProjectedNote {
  const blocks = note.blocks.map((b) => projectBlockForAgent(secret, agent, items, note, b))
  const displayTitle = projectedDisplayTitle(secret, agent, items, note)
  return {
    id: note.id,
    kind: note.folder ? 'folder' : note.file ? 'file' : 'note',
    ...projectFile(note),
    folder: note.folder,
    title: note.title,
    displayTitle,
    parent: note.parent,
    tags: note.tags,
    fav: note.fav,
    pinned: note.pinned,
    locked: Boolean(note.locked),
    archived: Boolean(note.archived),
    private: Boolean(note.private),
    deletedAt: note.deletedAt,
    created: note.created,
    updated: note.updated,
    createdBy: note.createdBy || 'Peter',
    updatedBy: note.updatedBy || 'Peter',
    revision: note.revision,
    ...(note.properties ? { properties: note.properties } : {}),
    ...(note.typedProperties ? { typedProperties: structuredClone(note.typedProperties) } : {}),
    ...(note.pageMeta ? { pageMeta: structuredClone(note.pageMeta) } : {}),
    blocks,
  }
}

export function renderProjectedNote(note: ProjectedNote, format: NoteFormat): unknown {
  if (format === 'json') return note
  if (format === 'outline') {
    return {
      id: note.id,
      title: note.displayTitle,
      kind: note.kind,
      ...(note.file ? { file: note.file, description: note.description } : {}),
      revision: note.revision,
      locked: note.locked,
      archived: note.archived,
      tags: note.tags,
      blocks: note.blocks.map((b) => ({
        id: b.id,
        revision: b.revision,
        type: b.type,
        depth: b.depth,
        ...(b.checked !== undefined ? { checked: b.checked } : {}),
        ...(b.private ? { private: true } : {}),
        preview: (
          b.text ||
          b.placeholder ||
          b.asset?.name ||
          b.targetTitle ||
          (b.cells ? `[表格 ${b.cells.length}x${b.cells[0]?.length || 0}]` : '')
        ).slice(0, 120),
      })),
    }
  }
  if (format === 'markdown') {
    const lines: string[] = []
    if (note.title.trim()) lines.push(`# ${note.title.trim()}`, '')
    if (note.file) {
      if (note.description) lines.push(note.description, '')
      lines.push(`[${note.file.name}](asset:${note.file.id})`)
    }
    let num = 0
    for (const b of note.blocks) {
      num = b.type === 'number' ? num + 1 : 0
      const indent = '  '.repeat(b.depth)
      if (b.placeholder) {
        lines.push(b.placeholder)
        continue
      }
      if (b.type === 'h1') lines.push(`# ${b.text || ''}`)
      else if (b.type === 'h2') lines.push(`## ${b.text || ''}`)
      else if (b.type === 'h3') lines.push(`### ${b.text || ''}`)
      else if (b.type === 'bullet') lines.push(`${indent}- ${b.text || ''}`)
      else if (b.type === 'number') lines.push(`${indent}${num}. ${b.text || ''}`)
      else if (b.type === 'check') lines.push(`${indent}- [${b.checked ? 'x' : ' '}] ${b.text || ''}`)
      else if (b.type === 'quote') lines.push(`> ${b.text || ''}`)
      else if (b.type === 'line') lines.push('---')
      else if (b.type === 'code') lines.push('```', b.text || '', '```')
      else if (b.type === 'table' && b.cells?.length) {
        lines.push('| ' + b.cells[0].join(' | ') + ' |')
        lines.push('| ' + b.cells[0].map(() => '---').join(' | ') + ' |')
        for (const r of b.cells.slice(1)) lines.push('| ' + r.join(' | ') + ' |')
      } else if (b.asset) {
        lines.push(b.type === 'image' ? `![${b.asset.name}](asset:${b.asset.id})` : `[${b.asset.name}](asset:${b.asset.id})`)
      } else if (b.type === 'date') {
        lines.push(`📅 ${b.dateValue || b.text || ''}`)
      } else if (b.type === 'location') {
        lines.push(`📍 ${b.location?.name || b.text || ''}${b.location?.address ? ` (${b.location.address})` : ''}`)
      } else if (b.type === 'embed') {
        lines.push(
          b.embedded?.status === 'ok'
            ? `![[${b.embedded.title || b.targetTitle || ''}]]`
            : b.embedded?.status === 'deleted'
              ? '![[來源已刪除]]'
              : '![[嵌入不可見]]',
        )
      } else if (b.type === 'columns' && b.columns) {
        for (const col of b.columns) {
          for (const sub of col) lines.push(sub.placeholder || sub.text || sub.asset?.name || '')
        }
      } else if (b.type === 'link') {
        lines.push(b.targetTitle ? `[[${b.targetTitle}]]` : '[[連結不可見]]')
      } else {
        lines.push(b.text || '')
      }
    }
    return lines.join('\n')
  }
  // text format
  const lines: string[] = []
  if (note.title.trim()) lines.push(note.title.trim())
  if (note.file) lines.push(note.file.name, ...(note.description ? [note.description] : []))
  for (const b of note.blocks) {
    if (b.placeholder) lines.push(b.placeholder)
    else if (b.type === 'date') lines.push(b.dateValue || b.text || '')
    else if (b.type === 'location') lines.push([b.location?.name, b.location?.address].filter(Boolean).join(' '))
    else if (b.type === 'embed') {
      if (b.embedded?.status === 'ok') {
        if (b.embedded.file) lines.push([b.embedded.title, b.embedded.description].filter(Boolean).join(' '))
        for (const eb of b.embedded.blocks || []) lines.push(eb.placeholder || eb.text || '')
      } else if (b.embedded?.status === 'deleted') {
        lines.push('[來源已刪除]')
      }
    } else if (b.type === 'columns' && b.columns) {
      for (const col of b.columns) {
        for (const sub of col) lines.push(sub.placeholder || sub.text || '')
      }
    } else if (b.text) lines.push(b.text)
    else if (b.asset) lines.push(b.asset.name)
    else if (b.cells) lines.push(b.cells.map((r) => r.join('\t')).join('\n'))
    else if (b.targetTitle) lines.push(b.targetTitle)
  }
  return lines.join('\n')
}

const ANY_PLACEHOLDER_RE = /\[PRIVATE(?:_IMAGE|_FILE)?:(p[0-9a-f]{8})\]/g

/**
 * Given a block and a new submitted text from an Agent without readPrivate,
 * verifies that every private run placeholder is present exactly once,
 * no unknown/foreign/duplicated placeholders exist, and reassembles original private runs.
 */
export function reassembleBlockTextWithPlaceholders(
  secret: string,
  agent: AgentConfig,
  note: Entry,
  b: Block,
  submittedText: string,
): Run[] {
  const originalRuns = blockRuns(b)
  const expectedMap = new Map<string, Run>()
  for (const r of originalRuns) {
    if (r.privateId) {
      const token = placeholderToken(secret, agent.id, note.id, b.id, b.revision, r.privateId)
      const ph = formatPlaceholder('text', token)
      expectedMap.set(ph, r)
    }
  }

  const seen = new Map<string, number>()
  const result: Run[] = []
  let cursor = 0
  ANY_PLACEHOLDER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = ANY_PLACEHOLDER_RE.exec(submittedText)) !== null) {
    const full = match[0]
    if (!expectedMap.has(full)) {
      throw new CoreError(
        422,
        'PLACEHOLDER_MISMATCH',
        '包含無效或來自其他資源的私密佔位符',
        false,
        '請重新讀取目前區塊修訂，並原樣保留所有私密佔位符。',
      )
    }
    const count = (seen.get(full) || 0) + 1
    if (count > 1) {
      throw new CoreError(
        422,
        'PLACEHOLDER_DUPLICATED',
        '私密佔位符不可重複複製',
        false,
        '每個私密佔位符在同一個區塊內只能出現一次。',
      )
    }
    seen.set(full, count)
    if (match.index > cursor) {
      result.push({ text: submittedText.slice(cursor, match.index) })
    }
    result.push({ ...expectedMap.get(full)! })
    cursor = match.index + full.length
  }
  if (cursor < submittedText.length) {
    result.push({ text: submittedText.slice(cursor) })
  }

  for (const ph of expectedMap.keys()) {
    if (!seen.has(ph)) {
      throw new CoreError(
        422,
        'PLACEHOLDER_MISSING',
        '不可遺漏既有的私密佔位符',
        false,
        '修改包含私密區段的文字時，必須保留所有既有佔位符。',
      )
    }
  }

  return result
}

/**
 * Replaces `match` with `replacement` in a block's projected text while preserving private runs.
 */
export function replaceBlockTextForAgent(
  secret: string,
  agent: AgentConfig,
  items: Entry[],
  note: Entry,
  b: Block,
  matchStr: string,
  replacement: string,
): Block {
  if (!matchStr) {
    throw new CoreError(422, 'INVALID_ARGUMENT', 'match 不可為空', false)
  }
  if (b.private && !agent.permissions.editPrivate) {
    throw new CoreError(403, 'FORBIDDEN', '無權修改私密區塊', false)
  }
  const projected = projectBlockForAgent(secret, agent, items, note, b)
  const viewText = projected.text ?? ''

  // Check if match tries to touch a placeholder when lacking editPrivate
  if (!agent.permissions.readPrivate || !agent.permissions.editPrivate) {
    if (ANY_PLACEHOLDER_RE.test(matchStr)) {
      ANY_PLACEHOLDER_RE.lastIndex = 0
      throw new CoreError(422, 'PLACEHOLDER_MISMATCH', '不可修改或移除私密佔位符', false)
    }
    ANY_PLACEHOLDER_RE.lastIndex = 0
  }

  const hits: number[] = []
  let idx = viewText.indexOf(matchStr)
  while (idx !== -1) {
    hits.push(idx)
    idx = viewText.indexOf(matchStr, idx + 1)
  }
  if (hits.length === 0) {
    throw new CoreError(
      409,
      'MATCH_NOT_FOUND',
      '找不到指定的比對文字',
      false,
      '請重新讀取區塊內容後再指定比對文字。',
    )
  }
  if (hits.length > 1) {
    throw new CoreError(
      409,
      'AMBIGUOUS_MATCH',
      '比對文字在區塊中出現多處，請提供更精確的上下文',
      false,
      '請擴大 match 上下文使其在區塊內唯一。',
    )
  }

  const pos = hits[0]
  const nextProjected = viewText.slice(0, pos) + replacement + viewText.slice(pos + matchStr.length)

  let nextRuns: Run[]
  if (agent.permissions.readPrivate && agent.permissions.editPrivate) {
    // Agent can see and edit private text; preserve privateId on untouched runs if possible
    const orig = blockRuns(b)
    if (!orig.some((r) => r.privateId)) {
      nextRuns = [{ text: nextProjected }]
    } else {
      // Map character range [pos, pos + matchStr.length) onto runs
      nextRuns = spliceRuns(orig, pos, pos + matchStr.length, replacement)
    }
  } else {
    nextRuns = reassembleBlockTextWithPlaceholders(secret, agent, note, b, nextProjected)
  }

  const text = runsToText(nextRuns)
  const html = runsToHtml(nextRuns)
  return {
    ...b,
    runs: nextRuns,
    text,
    html,
    updatedBy: agent.name,
    updatedAt: Date.now(),
    revision: uid(),
  }
}

function spliceRuns(runs: Run[], start: number, end: number, replacement: string): Run[] {
  const out: Run[] = []
  let offset = 0
  let inserted = false
  for (const r of runs) {
    const rStart = offset
    const rEnd = offset + r.text.length
    offset = rEnd
    if (rEnd <= start) {
      out.push({ ...r })
      continue
    }
    if (rStart >= end) {
      if (!inserted) {
        if (replacement) out.push({ text: replacement })
        inserted = true
      }
      out.push({ ...r })
      continue
    }
    // Overlapping run
    const prefix = start > rStart ? r.text.slice(0, start - rStart) : ''
    const suffix = end < rEnd ? r.text.slice(end - rStart) : ''
    if (prefix) out.push({ ...r, text: prefix })
    if (!inserted) {
      if (replacement) out.push(r.privateId ? { ...r, text: replacement } : { text: replacement })
      inserted = true
    }
    if (suffix) out.push({ ...r, text: suffix })
  }
  if (!inserted && replacement) out.push({ text: replacement })
  return out
}

/**
 * Projects a historical revision for an Agent, enforcing BOTH current AND historical privacy (A07).
 * If a block or text became private later (in currentNote), the older revision masks it as well!
 */
export function projectRevisionForAgent(
  secret: string,
  agent: AgentConfig,
  items: Entry[],
  currentNote: Entry,
  rev: RevisionRecord,
): {
  revision: string
  parentRevision: string | null
  noteId: string
  at: number
  actor: RevisionRecord['actor']
  batchId?: string
  summary: string
  snapshot: ProjectedNote
} {
  if (!agent.permissions.readHistory) {
    throw new CoreError(403, 'FORBIDDEN', '無權讀取歷史版本', false)
  }
  if (!canAgentSeeEntry(agent, items, currentNote)) {
    throw new CoreError(404, 'NOT_FOUND', '找不到指定的筆記', false)
  }
  const canReadPrivate = agent.permissions.readPrivate
  if (!canReadPrivate && (rev.snapshot.private || currentNote.private)) {
    throw new CoreError(404, 'NOT_FOUND', '找不到指定的筆記', false)
  }

  // Collect all currently private strings, privateIds, private block IDs, and private asset hashes
  const currentPrivateBlockIds = new Set<string>()
  const currentPrivateIds = new Set<string>()
  const currentPrivateTexts = new Set<string>()
  const currentPrivateAssetHashes = new Set<string>()
  for (const b of currentNote.blocks) {
    if (b.private) {
      currentPrivateBlockIds.add(b.id)
      if (b.asset) currentPrivateAssetHashes.add(b.asset.hash)
      if (b.text.trim()) currentPrivateTexts.add(b.text)
    }
    for (const r of blockRuns(b)) {
      if (r.privateId) {
        currentPrivateIds.add(r.privateId)
        if (r.text) currentPrivateTexts.add(r.text)
      }
    }
  }

  // Build sanitized copy of historical snapshot before projecting
  const effectiveSnapshot: Entry = canReadPrivate
    ? rev.snapshot
    : {
        ...rev.snapshot,
        blocks: rev.snapshot.blocks.map((hb) => {
          if (
            hb.private ||
            currentPrivateBlockIds.has(hb.id) ||
            (hb.asset && currentPrivateAssetHashes.has(hb.asset.hash))
          ) {
            return { ...hb, private: true }
          }
          // Check if any currently private text or privateId appears in this historical block
          const hRuns = blockRuns(hb)
          let maskedBlock = false
          const nextRuns: Run[] = []
          for (const r of hRuns) {
            if (r.privateId || (r.privateId && currentPrivateIds.has(r.privateId))) {
              nextRuns.push(r)
              continue
            }
            // Split out any currently-private substring found in historical public text
            let segments: Run[] = [r]
            for (const pText of currentPrivateTexts) {
              if (!pText) continue
              const nextSegs: Run[] = []
              for (const seg of segments) {
                if (seg.privateId || !seg.text.includes(pText)) {
                  nextSegs.push(seg)
                  continue
                }
                const parts = seg.text.split(pText)
                parts.forEach((part, idx) => {
                  if (part) nextSegs.push({ ...seg, text: part })
                  if (idx < parts.length - 1) {
                    nextSegs.push({ text: pText, privateId: 'retro_' + hb.id })
                  }
                })
              }
              segments = nextSegs
            }
            nextRuns.push(...segments)
          }

          // If current block has private runs and historical block shares ID, verify no unmappable leakage
          const currBlock = currentNote.blocks.find((cb) => cb.id === hb.id)
          if (currBlock && currBlock.runs?.some((r) => r.privateId)) {
            const hasAnyRetro = nextRuns.some((r) => r.privateId)
            if (!hasAnyRetro && hb.text !== currBlock.text && hb.text.trim()) {
              // Cannot accurately map old spans -> mask whole related block per privacy.md!
              maskedBlock = true
            }
          }

          if (maskedBlock) return { ...hb, private: true }
          return { ...hb, runs: nextRuns, text: runsToText(nextRuns) }
        }),
      }

  const projected = projectNoteForAgent(secret, agent, items, effectiveSnapshot)
  return {
    revision: rev.revision,
    parentRevision: rev.parentRevision,
    noteId: rev.noteId,
    at: rev.at,
    actor: rev.actor,
    ...(rev.batchId ? { batchId: rev.batchId } : {}),
    summary: rev.summary,
    snapshot: projected,
  }
}

/**
 * Checks whether restoring `targetSnapshot` over `currentNote` would remove any privacy
 * protection added after `targetSnapshot`. Used to prevent A07 restore bypass.
 */
export function wouldRestoreDropPrivacy(currentNote: Entry, targetSnapshot: Entry): boolean {
  if (currentNote.private && !targetSnapshot.private) return true
  const targetById = new Map(targetSnapshot.blocks.map((b) => [b.id, b]))
  for (const cb of currentNote.blocks) {
    const tb = targetById.get(cb.id)
    if (cb.private && tb && !tb.private) return true
    const currentPrivTexts = blockRuns(cb)
      .filter((r) => r.privateId)
      .map((r) => r.text)
    if (currentPrivTexts.length && tb) {
      const targetPublicText = blockRuns(tb)
        .filter((r) => !r.privateId)
        .map((r) => r.text)
        .join('')
      for (const pt of currentPrivTexts) {
        if (pt && targetPublicText.includes(pt)) return true
      }
    }
  }
  return false
}
