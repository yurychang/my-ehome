export const types = {
  p: '文字',
  h1: '標題 1',
  h2: '標題 2',
  h3: '標題 3',
  bullet: '項目清單',
  number: '編號清單',
  check: '勾選框',
  quote: '引用',
  line: '分隔線',
  code: '程式碼',
  url: '網址',
  table: '表格',
  link: '筆記連結',
  image: '圖片',
  file: '附件',
}
export type Kind = keyof typeof types
export type Mark = 'b' | 'i' | 'u' | 's'
export type Run = {
  text: string
  privateId?: string
  marks?: Mark[]
}
export type Asset = { hash: string; name: string; mime: string }
export type Block = {
  id: string
  type: Kind
  text: string
  html?: string
  runs?: Run[]
  depth: number
  checked?: boolean
  cells?: string[][]
  privateCells?: Record<string, string>
  asset?: Asset
  target?: string
  private?: boolean
  updatedBy?: string
  updatedAt?: number
  revision: string
}
export type Entry = {
  id: string
  folder: boolean
  title: string
  parent: string
  tags: string[]
  fav: boolean
  pinned: boolean
  locked?: boolean
  archived?: boolean
  private?: boolean
  deletedAt: number
  batch?: string
  order: number
  created: number
  updated: number
  createdBy?: string
  updatedBy?: string
  properties?: Record<string, string>
  revision: string
  blocks: Block[]
}
export type Prefs = {
  accent: string
  mode: 'system' | 'light' | 'dark'
  retention: 0 | 30
  current: string
  hideDone: boolean
  privacyMode?: boolean
  recent: string[]
  collapsed: string[]
  width: number
}
export type Library = { items: Entry[]; prefs: Prefs }
export type Hit = { id: string; block: string; snippet: string; hasPrivate?: boolean }

export type Actor = {
  type: 'user' | 'agent'
  id: string
  name: string
}

export type RoleTemplate = 'reader' | 'recorder' | 'editor' | 'admin'

export type AgentPermissions = {
  read: boolean
  createNote: boolean
  editOwn: boolean
  editAny: boolean
  manageTags: boolean
  manageFolders: boolean
  trash: boolean
  readArchived: boolean
  readHistory: boolean
  readTrash: boolean
  createPrivate: boolean
  markPrivate: boolean
  readPrivate: boolean
  editPrivate: boolean
  unsetPrivate: boolean
  deletePrivate: boolean
}

export type AgentConfig = {
  id: string
  name: string
  role: RoleTemplate
  tokenHash: string
  tokenPrefix: string
  permissions: AgentPermissions
  allowedFolders: string[]
  deniedFolders: string[]
  deniedNotes: string[]
  createdAt: number
  expiresAt: number | null
  revokedAt: number | null
}

export type AgentSummary = Omit<AgentConfig, 'tokenHash'>

export type RevisionRecord = {
  revision: string
  parentRevision: string | null
  noteId: string
  at: number
  actor: Actor
  batchId?: string
  summary: string
  snapshot: Entry
}

export type AuditOutcome = 'ok' | 'denied' | 'conflict' | 'pending' | 'error'

export type AuditEntry = {
  id: string
  at: number
  actor: Actor
  action: string
  resourceType: 'note' | 'folder' | 'block' | 'tag' | 'asset' | 'batch' | 'search' | 'system'
  resourceId: string
  outcome: AuditOutcome
  batchId?: string
  code?: string
  summary: string
}

export type NotificationKind =
  | 'bulk_pending'
  | 'bulk_applied'
  | 'unauthorized'
  | 'conflict'
  | 'write_error'

export type NotificationItem = {
  id: string
  at: number
  kind: NotificationKind
  title: string
  message: string
  actorName?: string
  batchId?: string
  read: boolean
}

export type BatchMode = 'dry_run' | 'atomic' | 'best_effort'

export type BatchOperation = {
  op:
    | 'create_note'
    | 'update_note'
    | 'delete_note'
    | 'edit_block'
    | 'note_operations'
    | 'add_tags'
    | 'remove_tags'
  noteId?: string
  blockId?: string
  revision?: string
  payload: Record<string, unknown>
}

export type BatchItemChange = {
  index: number
  op: BatchOperation['op']
  noteId: string
  ok: boolean
  code?: string
  message?: string
  before?: Entry | null
  after?: Entry | null
  beforeRevision?: string | null
  afterRevision?: string | null
}

export type BatchRecord = {
  id: string
  at: number
  actor: Actor
  mode: BatchMode | 'single'
  status: 'committed' | 'partial' | 'pending_approval' | 'rejected' | 'undone' | 'preview'
  operations: BatchOperation[]
  items: BatchItemChange[]
  snapshotRevisions: Record<string, string | null>
  requiresConfirmation: boolean
  previewId?: string
  undoneAt?: number
  resolvedAt?: number
}

export type ServiceInfo = {
  running: boolean
  host: string
  port: number
  baseUrl: string
  openApiUrl: string
  dataDir: string
  pid: number
}

export const ROLE_TEMPLATES: Record<RoleTemplate, AgentPermissions> = {
  reader: {
    read: true,
    createNote: false,
    editOwn: false,
    editAny: false,
    manageTags: false,
    manageFolders: false,
    trash: false,
    readArchived: true,
    readHistory: false,
    readTrash: false,
    createPrivate: false,
    markPrivate: false,
    readPrivate: false,
    editPrivate: false,
    unsetPrivate: false,
    deletePrivate: false,
  },
  recorder: {
    read: true,
    createNote: true,
    editOwn: true,
    editAny: false,
    manageTags: false,
    manageFolders: false,
    trash: false,
    readArchived: true,
    readHistory: false,
    readTrash: false,
    createPrivate: false,
    markPrivate: false,
    readPrivate: false,
    editPrivate: false,
    unsetPrivate: false,
    deletePrivate: false,
  },
  editor: {
    read: true,
    createNote: true,
    editOwn: true,
    editAny: true,
    manageTags: true,
    manageFolders: false,
    trash: false,
    readArchived: true,
    readHistory: false,
    readTrash: false,
    createPrivate: false,
    markPrivate: false,
    readPrivate: false,
    editPrivate: false,
    unsetPrivate: false,
    deletePrivate: false,
  },
  admin: {
    read: true,
    createNote: true,
    editOwn: true,
    editAny: true,
    manageTags: true,
    manageFolders: true,
    trash: true,
    readArchived: true,
    readHistory: false,
    readTrash: false,
    createPrivate: false,
    markPrivate: false,
    readPrivate: false,
    editPrivate: false,
    unsetPrivate: false,
    deletePrivate: false,
  },
}

export const BULK_THRESHOLD = 5
export const USER_ACTOR: Actor = { type: 'user', id: 'user', name: 'Peter' }

export const uid = () => crypto.randomUUID() as string

export const defaults: Prefs = {
  accent: '#bc5834',
  mode: 'system',
  retention: 30,
  current: '',
  hideDone: false,
  privacyMode: false,
  recent: [],
  collapsed: [],
  width: 222,
}

export function block(type: Kind = 'p', text = ''): Block {
  return {
    id: uid(),
    revision: uid(),
    type,
    text,
    depth: 0,
    ...(type === 'table'
      ? {
          cells: [
            ['', ''],
            ['', ''],
          ],
        }
      : {}),
  }
}

export function entry(parent = '', folder = false, title = '', actor: Actor = USER_ACTOR): Entry {
  const now = Date.now()
  return {
    id: uid(),
    folder,
    title,
    parent,
    tags: [],
    fav: false,
    pinned: false,
    locked: false,
    archived: false,
    private: false,
    deletedAt: 0,
    created: now,
    updated: now,
    createdBy: actor.name,
    updatedBy: actor.name,
    revision: uid(),
    order: now,
    blocks: folder ? [] : [block()],
  }
}

export function blockRuns(b: Block): Run[] {
  if (b.runs && b.runs.length) return b.runs
  return b.text ? [{ text: b.text }] : []
}

export function runsToText(runs: Run[]): string {
  return runs.map((r) => r.text).join('')
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function runsToHtml(runs: Run[]): string {
  return runs
    .map((r) => {
      let out = escapeHtml(r.text).replace(/\n/g, '<br>')
      for (const m of r.marks || []) out = `<${m}>${out}</${m}>`
      if (r.privateId) out = `<mark data-private="${escapeHtml(r.privateId)}">${out}</mark>`
      return out
    })
    .join('')
}

export function hasPrivateContent(b: Block): boolean {
  return Boolean(
    b.private ||
      b.runs?.some((r) => r.privateId) ||
      (b.privateCells && Object.keys(b.privateCells).length > 0),
  )
}

export function maskText(text: string): string {
  if (!text) return ''
  return '█'.repeat(Math.min(12, Math.max(4, text.length)))
}

export function displayBlockText(b: Block, privacyMode = false): string {
  if (!privacyMode) return b.text
  if (b.private) return '████████'
  if (b.runs?.some((r) => r.privateId)) {
    return b.runs.map((r) => (r.privateId ? maskText(r.text) : r.text)).join('')
  }
  return b.text
}

export const label = (n: Entry, privacyMode = false) => {
  if (privacyMode && n.private) return n.folder ? '私密資料夾' : '私密筆記'
  const title = n.title.trim()
  if (title) return title
  const firstText = n.blocks
    .map((b) => displayBlockText(b, privacyMode).trim().split('\n')[0])
    .find(Boolean)
    ?.slice(0, 60)
  if (firstText) return firstText
  const firstAsset = n.blocks.find((b) => b.asset)
  if (firstAsset?.asset) {
    if (privacyMode && firstAsset.private) {
      return firstAsset.type === 'image' ? '私密圖片' : '私密附件'
    }
    return firstAsset.asset.name
  }
  return n.folder
    ? '未命名資料夾'
    : new Date(n.created).toLocaleString('zh-TW', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
}

export const sorted = (items: Entry[]) =>
  items.slice().sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.order - b.order)

export function below(items: Entry[], id: string) {
  const set = new Set([id])
  for (const key of set) for (const item of items) if (item.parent === key) set.add(item.id)
  return set
}

export function canMove(items: Entry[], n: Entry, target: string) {
  const p = items.find((x) => x.id === target)
  return (
    !target || !!(p && !p.deletedAt && (!n.folder || p.folder) && !below(items, n.id).has(target))
  )
}

export function change(items: Entry[], id: string, patch: Partial<Entry>, actor?: Actor) {
  return items.map((n) =>
    n.id === id
      ? {
          ...n,
          ...patch,
          updated: Date.now(),
          updatedBy: actor?.name ?? patch.updatedBy ?? n.updatedBy ?? USER_ACTOR.name,
          revision: uid(),
        }
      : n,
  )
}

export function trash(items: Entry[], id: string, at = Date.now(), actor?: Actor) {
  const ids = below(items, id),
    batch = uid()
  return items.map((n) =>
    ids.has(n.id) && !n.deletedAt
      ? {
          ...n,
          batch,
          deletedAt: at,
          updated: at,
          updatedBy: actor?.name ?? n.updatedBy ?? USER_ACTOR.name,
          revision: uid(),
        }
      : n,
  )
}

export function restore(items: Entry[], id: string, actor?: Actor) {
  const n = items.find((x) => x.id === id)!
  const ids = below(items, id)
  return items.map((x) =>
    ids.has(x.id) && x.batch === n.batch
      ? {
          ...x,
          deletedAt: 0,
          batch: undefined,
          updated: Date.now(),
          updatedBy: actor?.name ?? x.updatedBy ?? USER_ACTOR.name,
          revision: uid(),
          parent: x.id === id && !canMove(items, x, x.parent) ? '' : x.parent,
        }
      : x,
  )
}

export function expire({ items, prefs }: Library, now = Date.now()) {
  return prefs.retention
    ? items.filter((x) => !x.deletedAt || now - x.deletedAt < prefs.retention * 86400000)
    : items
}

export function groupEnd(bs: Block[], i: number) {
  let j = i + 1
  while (j < bs.length && bs[j].depth > bs[i].depth) j++
  return j
}

export function normalize(bs: Block[]) {
  const out = bs.map((b) => ({ ...b }))
  for (let i = 0; i < out.length; i++) {
    const b = out[i],
      prev = out[i - 1]
    b.depth =
      b.type === 'check' && prev?.type === 'check'
        ? Math.min(prev.depth + 1, Math.max(0, b.depth))
        : 0
  }
  for (let i = out.length - 1; i >= 0; i--) {
    const b = out[i],
      end = groupEnd(out, i)
    if (end > i + 1) b.checked = out.slice(i + 1, end).every((c) => c.checked)
    if (b.depth !== bs[i].depth || b.checked !== bs[i].checked) b.revision = uid()
  }
  return out.length ? out : [block()]
}

export function toggle(bs: Block[], i: number) {
  const end = groupEnd(bs, i)
  return normalize(
    bs.map((b, k) => (k >= i && k < end ? { ...b, checked: !bs[i].checked, revision: uid() } : b)),
  )
}

export function reorder(bs: Block[], from: number, to: number) {
  const end = groupEnd(bs, from)
  if (to >= from && to <= end) return bs
  const out = bs.slice(),
    group = out.splice(from, end - from)
  out.splice(to > from ? to - group.length : to, 0, ...group)
  return normalize(out)
}

export function searchable(n: Entry) {
  return [
    { block: '', text: [n.title, ...n.tags].join(' ') },
    ...n.blocks.map((b) => ({
      block: b.id,
      text: [b.text, b.asset?.name, b.cells?.flat().join(' ')].filter(Boolean).join(' '),
    })),
  ]
}

export type CreateAgentInput = {
  name: string
  role: RoleTemplate
  permissions?: Partial<AgentPermissions>
  allowedFolders?: string[]
  deniedFolders?: string[]
  deniedNotes?: string[]
  expiresAt?: number | null
}

export type Bridge = {
  load: () => Promise<Library>
  save: (lib: Library) => Promise<void>
  search: (query: string) => Promise<Hit[]>
  add: (name: string, data: Uint8Array) => Promise<Asset>
  download: (a: Asset) => Promise<void>
  open: (url: string) => Promise<void>
  folder: () => Promise<void>
  onClosing: (callback: () => void) => void
  close: () => void
  // Phase 2 IPC
  revisions: (noteId: string) => Promise<RevisionRecord[]>
  restoreRevision: (noteId: string, revision: string) => Promise<Library>
  agentsList: () => Promise<AgentSummary[]>
  agentsCreate: (input: CreateAgentInput) => Promise<{ agent: AgentSummary; token: string }>
  agentsUpdate: (
    id: string,
    patch: Partial<Omit<CreateAgentInput, 'role'> & { role?: RoleTemplate }>,
  ) => Promise<AgentSummary>
  agentsRevoke: (id: string) => Promise<AgentSummary>
  auditList: (limit?: number) => Promise<AuditEntry[]>
  notificationsList: () => Promise<NotificationItem[]>
  notificationsReadAll: () => Promise<void>
  batchesList: () => Promise<BatchRecord[]>
  batchApprove: (id: string) => Promise<{ batch: BatchRecord; library: Library }>
  batchReject: (id: string) => Promise<BatchRecord>
  batchUndo: (id: string) => Promise<{ batch: BatchRecord; library: Library }>
  serviceInfo: () => Promise<ServiceInfo>
  serviceStop: () => Promise<ServiceInfo>
  serviceStart: () => Promise<ServiceInfo>
}

declare global {
  interface Window {
    home: Bridge
  }
}
