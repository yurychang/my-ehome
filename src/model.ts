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
  embed: '同步嵌入',
  image: '圖片',
  audio: '音訊',
  video: '影片',
  pdf: 'PDF 預覽',
  file: '附件',
  date: '日期',
  location: '地點',
  columns: '多欄',
}
export type Kind = keyof typeof types
export type Mark = 'b' | 'i' | 'u' | 's'
export type Run = {
  text: string
  privateId?: string
  marks?: Mark[]
}
export type Asset = { hash: string; name: string; mime: string; size?: number }
export type AssetMeta = {
  hash: string
  name: string
  mime: string
  size: number
  ocrText?: string
  transcript?: string
}
export type TombstoneRecord = { id: string; deletedAt: number; purgedAt: number; revision: string }

export type ImageMeta = {
  rotate?: 0 | 90 | 180 | 270
  crop?: { x: number; y: number; w: number; h: number }
  width?: number
  align?: 'left' | 'center' | 'right'
  caption?: string
  sideBySide?: boolean
}

export type TableColumnType = 'text' | 'number' | 'boolean' | 'select' | 'date'
export type TableColumnSpec = {
  name: string
  type: TableColumnType
  options?: string[]
}
export type TableMeta = {
  columns?: TableColumnSpec[]
  sortCol?: number
  sortDir?: 'asc' | 'desc'
  filterQuery?: string
  filterCol?: number
}

export type LocationMeta = {
  name: string
  address?: string
  lat?: number
  lng?: number
  url?: string
}

export type PropertyType =
  | 'text'
  | 'number'
  | 'boolean'
  | 'select'
  | 'multi_select'
  | 'datetime'
  | 'url'
  | 'location'
  | 'asset'
  | 'relation'
  | 'json'

export type TypedPropertyValue = {
  type: PropertyType
  value: unknown
  options?: string[]
}

export type PageMeta = {
  icon?: string
  cover?: { type: 'color' | 'asset'; value: string } | null
  showToc?: boolean
  fullWidth?: boolean
  font?: 'sans' | 'serif' | 'mono'
  fontSize?: 'sm' | 'md' | 'lg'
  showProperties?: boolean
}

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
  tableMeta?: TableMeta
  asset?: Asset
  imageMeta?: ImageMeta
  ocrText?: string
  transcript?: string
  ocrSourceHash?: string
  dateValue?: string
  location?: LocationMeta
  target?: string
  targetBlockId?: string
  columns?: Block[][]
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
  typedProperties?: Record<string, TypedPropertyValue>
  pageMeta?: PageMeta
  revision: string
  parentRevisions?: string[]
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
  // Phase 4 local-only personalization & multi-view state
  homeNoteId?: string
  fixedToolbar?: boolean
  openTabs?: string[]
  splitNoteId?: string
  splitTabs?: string[]
  fontFamily?: 'sans' | 'serif' | 'mono'
  fontSize?: 'sm' | 'md' | 'lg'
}
export type Library = { items: Entry[]; prefs: Prefs }
export type Hit = { id: string; block: string; snippet: string; hasPrivate?: boolean; matchSource?: string }

export type TemplateItem = {
  id: string
  name: string
  description?: string
  scope: 'note' | 'blocks'
  titleTemplate?: string
  tags?: string[]
  typedProperties?: Record<string, TypedPropertyValue>
  blocks: Block[]
  createdAt: number
  updatedAt: number
}

export type TemplateEdit = Pick<TemplateItem, 'name' | 'titleTemplate' | 'blocks' | 'updatedAt'>

export type CompoundSearchFilter = {
  folderId?: string
  tag?: string
  blockType?: Kind
  property?: { key: string; value?: string; op?: 'eq' | 'contains' | 'exists' }
  createdBy?: string
  dateFrom?: number
  dateTo?: number
  archived?: boolean
  locked?: boolean
  pinned?: boolean
  fav?: boolean
  includeTrash?: boolean
  linkedTo?: string
  hasUnchecked?: boolean
  tableFilter?: { query: string; column?: number }
}

export type SavedSearch = {
  id: string
  name: string
  query: string
  filter: CompoundSearchFilter
  createdAt: number
}

export type BacklinkItem = {
  sourceNoteId: string
  sourceTitle: string
  blockId: string
  kind: 'link' | 'embed' | 'relation'
  snippet: string
}

export type QuickNoteDraft = {
  text: string
  title?: string
  folderId: string
  tags: string[]
  mode: 'new' | 'append'
  targetNoteId: string
  assets: Array<{ kind: 'image' | 'audio' | 'video' | 'pdf' | 'file'; asset: Asset }>
  updatedAt: number
}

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
  parentRevisions?: string[]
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
  resourceType: 'note' | 'folder' | 'block' | 'tag' | 'asset' | 'batch' | 'search' | 'system' | 'sync' | 'exchange'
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
  | 'sync_error'
  | 'sync_conflict'
  | 'external_corrupt'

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
  homeNoteId: '',
  fixedToolbar: false,
  openTabs: [],
  splitNoteId: '',
  fontFamily: 'sans',
  fontSize: 'md',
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
            ['項目', '說明'],
            ['', ''],
          ],
          tableMeta: {
            columns: [
              { name: '項目', type: 'text' },
              { name: '說明', type: 'text' },
            ],
          },
        }
      : {}),
    ...(type === 'date'
      ? { dateValue: new Date().toISOString().slice(0, 10) }
      : {}),
    ...(type === 'location'
      ? { location: { name: text || '', address: '' } }
      : {}),
    ...(type === 'columns'
      ? { columns: [[block('p', '')], [block('p', '')]] }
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

/** 歸屬結構是否有效: 父項存在、資料夾不在筆記內，且沒有循環。父項在垃圾桶內仍屬有效。 */
export function validParent(items: Entry[], n: Entry) {
  if (!n.parent) return true
  const p = items.find((x) => x.id === n.parent)
  return !!p && (!n.folder || p.folder) && !below(items, n.id).has(n.parent)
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
  const flattenBlockText = (b: Block): string => {
    const parts: Array<string | undefined> = [
      b.text,
      b.asset?.name,
      b.imageMeta?.caption,
      b.ocrText,
      b.transcript,
      b.dateValue,
      b.location?.name,
      b.location?.address,
      b.cells?.flat().join(' '),
    ]
    if (b.columns) {
      for (const col of b.columns) {
        for (const sub of col) parts.push(flattenBlockText(sub))
      }
    }
    return parts.filter(Boolean).join(' ')
  }
  const propStrings = [
    ...Object.entries(n.properties || {}).map(([k, v]) => `${k} ${v}`),
    ...Object.entries(n.typedProperties || {}).map(([k, v]) => `${k} ${typeof v.value === 'string' ? v.value : JSON.stringify(v.value ?? '')}`),
  ]
  return [
    { block: '', text: [n.title, ...n.tags, ...propStrings].join(' ') },
    ...n.blocks.map((b) => ({
      block: b.id,
      text: flattenBlockText(b),
    })),
  ]
}

export function filterTableRows(
  b: Block,
  query: string,
  column?: number,
  allowPrivate = true,
): { matchedRows: number[]; hasPrivateMatch: boolean } {
  if (b.type !== 'table' || !b.cells || b.cells.length <= 1) {
    return { matchedRows: [], hasPrivateMatch: false }
  }
  if (b.private && !allowPrivate) {
    return { matchedRows: [], hasPrivateMatch: false }
  }
  const q = query.trim().toLowerCase()
  const matchedRows: number[] = []
  let hasPrivateMatch = false

  for (let r = 1; r < b.cells.length; r++) {
    const row = b.cells[r]
    let rowMatches = false
    for (let c = 0; c < row.length; c++) {
      if (column !== undefined && c !== column) continue
      const isPrivCell = Boolean(b.private || b.privateCells?.[`${r}:${c}`])
      if (isPrivCell && !allowPrivate) continue
      if (!q || row[c].toLowerCase().includes(q)) {
        rowMatches = true
        if (isPrivCell) hasPrivateMatch = true
      }
    }
    if (rowMatches) matchedRows.push(r)
  }
  return { matchedRows, hasPrivateMatch }
}

export type ResolvedUserEmbed =
  | { status: 'deleted' }
  | { status: 'ok'; sourceNote: Entry; blocks: Block[] }

export function resolveEmbedForUser(
  items: Entry[],
  targetNoteId: string | undefined,
  targetBlockId?: string,
): ResolvedUserEmbed {
  if (!targetNoteId) return { status: 'deleted' }
  const src = items.find((x) => x.id === targetNoteId && !x.deletedAt)
  if (!src) return { status: 'deleted' }
  if (targetBlockId) {
    const blk = src.blocks.find((b) => b.id === targetBlockId)
    if (!blk) return { status: 'deleted' }
    return { status: 'ok', sourceNote: src, blocks: [blk] }
  }
  return { status: 'ok', sourceNote: src, blocks: src.blocks }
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

export type SyncProviderKind = 'none' | 'folder' | 'github' | 'gdrive'
export type SyncDownloadMode = 'full' | 'on_demand'
export type SyncInitialMode = 'merge' | 'push_overwrite' | 'pull_overwrite'

export type SyncFolderConfig = {
  path: string
}

export type SyncGitHubConfig = {
  owner: string
  repo: string
  branch: string
  token: string
  private: boolean
  apiBaseUrl?: string
}

export type SyncGDriveConfig = {
  folderId: string
  folderName: string
  /** 測試或自訂端點使用。一般登入的憑證由核心另存於 .local/gdrive-auth.json。 */
  accessToken?: string
  apiBaseUrl?: string
}

export type GDriveAuth = {
  accessToken: string
  refreshToken: string
  expiresAt: number
  accountId: string
  accountName: string
}

/** 可交給畫面顯示的登入狀態，不含任何憑證。 */
export type GDriveAuthSummary = {
  available: boolean
  signedIn: boolean
  accountName: string
}

export type SyncConfig = {
  provider: SyncProviderKind
  autoSync: boolean
  paused: boolean
  downloadMode: SyncDownloadMode
  pinnedOfflineIds: string[]
  plaintextAcknowledged: boolean
  maxAssetBytes?: number
  folder?: SyncFolderConfig
  github?: SyncGitHubConfig
  gdrive?: SyncGDriveConfig
}

export type SyncConfigSummary = {
  provider: SyncProviderKind
  autoSync: boolean
  paused: boolean
  downloadMode: SyncDownloadMode
  pinnedOfflineIds: string[]
  plaintextAcknowledged: boolean
  folder?: { path: string }
  github?: { owner: string; repo: string; branch: string; private: boolean; hasToken: boolean; apiBaseUrl?: string }
  gdrive?: { folderId: string; folderName: string; hasToken: boolean; apiBaseUrl?: string }
  gdriveAuth: GDriveAuthSummary
}

export type SyncPreview = {
  provider: SyncProviderKind
  plaintextWarning: string
  localOnly: Array<{ id: string; title: string; folder: boolean }>
  remoteOnly: Array<{ id: string; title: string; folder: boolean }>
  sameNameDifferentId: Array<{ localId: string; remoteId: string; title: string }>
  bothModified: Array<{ id: string; title: string }>
  toOverwriteLocal: number
  toOverwriteRemote: number
  toDeleteLocal: number
  toDeleteRemote: number
  assetsTotalBytes: number
  pendingDownloadAssets: number
  pendingDownloadBytes: number
}

export type SyncBlockDiff = {
  blockId: string
  kind: 'modified' | 'deleted_local' | 'deleted_remote' | 'added_both' | 'meta'
  localText: string
  remoteText: string
}

export type SyncConflict = {
  id: string
  noteId: string
  detectedAt: number
  reason: string
  localSource: string
  remoteSource: string
  base: Entry | null
  local: Entry | null
  remote: Entry | null
  blockDiffs: SyncBlockDiff[]
}

export type SyncConflictResolution = {
  action: 'keep_local' | 'keep_remote' | 'keep_both' | 'custom'
  customEntry?: Entry
}

export type RecoveryPoint = {
  id: string
  createdAt: number
  reason: string
  provider: SyncProviderKind
  noteCount: number
}

export type SyncFailedItem = {
  kind: 'note' | 'asset' | 'manifest'
  id: string
  name?: string
  reason: string
}

export type SyncStatus = {
  provider: SyncProviderKind
  state: 'disabled' | 'idle' | 'syncing' | 'paused' | 'conflict' | 'error'
  autoSync: boolean
  paused: boolean
  downloadMode: SyncDownloadMode
  lastSyncedAt: number | null
  pendingChanges: number
  conflictCount: number
  missingAssets: string[]
  failedItems: SyncFailedItem[]
  lastError: string | null
  plaintextAcknowledged: boolean
  libraryVersion?: number
}

export type ExternalIssue = {
  id: string
  noteId: string
  filePath: string
  at: number
  reason: string
  quarantinePath?: string
  resolved: boolean
}

export type ExportFormat = 'markdown' | 'json' | 'zip'
export type ImportConflictPolicy = 'keep_both' | 'skip' | 'overwrite'

export type ImportPreview = {
  format: ExportFormat
  newNotes: number
  newFolders: number
  assetCount: number
  idConflicts: Array<{ id: string; incomingTitle: string; existingTitle: string }>
  nameConflicts: Array<{ incomingId: string; existingId: string; title: string }>
  missingRefs: Array<{ noteTitle: string; kind: 'asset' | 'link'; target: string }>
  warnings: string[]
}

export type ImportResult = {
  importedNotes: number
  importedFolders: number
  importedAssets: number
  skipped: number
  overwritten: number
  renamedIds: Record<string, string>
  recoveryPointId?: string
  warnings: string[]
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
  windowAction: (action: 'state' | 'minimize' | 'toggle' | 'close') => Promise<boolean>
  onMaximized: (callback: (maximized: boolean) => void) => () => void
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
  // Phase 3 IPC: Sync, External Watch, Rebuild Index, Exchange
  syncGetConfig: () => Promise<SyncConfigSummary>
  syncStatus: () => Promise<SyncStatus>
  syncPreview: (config: SyncConfig) => Promise<SyncPreview>
  syncConnect: (
    config: SyncConfig,
    mode: SyncInitialMode,
  ) => Promise<{ status: SyncStatus; library: Library; recoveryPointId?: string }>
  syncDisconnect: () => Promise<SyncStatus>
  syncRun: () => Promise<{ status: SyncStatus; library: Library }>
  syncPause: () => Promise<SyncStatus>
  syncResume: () => Promise<{ status: SyncStatus; library: Library }>
  syncUpdateOptions: (patch: {
    autoSync?: boolean
    downloadMode?: SyncDownloadMode
    pinnedOfflineIds?: string[]
  }) => Promise<SyncConfigSummary>
  syncConflicts: () => Promise<SyncConflict[]>
  syncResolveConflict: (
    conflictId: string,
    resolution: SyncConflictResolution,
  ) => Promise<{ status: SyncStatus; library: Library }>
  syncRecoveryPoints: () => Promise<RecoveryPoint[]>
  syncRestoreRecoveryPoint: (id: string) => Promise<{ library: Library }>
  syncDownloadAsset: (hash: string) => Promise<{ ok: boolean; hash: string }>
  syncPickFolder: () => Promise<string | null>
  syncGDriveLogin: () => Promise<{ auth: GDriveAuthSummary; accountChanged: boolean }>
  syncGDriveCancelLogin: () => Promise<void>
  assetLocalStatus: (hashes: string[]) => Promise<Record<string, boolean>>
  externalIssues: () => Promise<ExternalIssue[]>
  externalDismissIssue: (id: string) => Promise<void>
  rebuildIndex: () => Promise<{ indexedNotes: number }>
  exportFile: (format: ExportFormat) => Promise<{ canceled: boolean; filePath?: string }>
  importPickAndPreview: () => Promise<{
    canceled: boolean
    filePath?: string
    format?: ExportFormat
    preview?: ImportPreview
  }>
  importExecute: (
    filePath: string,
    format: ExportFormat,
    policy: ImportConflictPolicy,
  ) => Promise<{ result: ImportResult; library: Library }>
  // Phase 4 IPC: Compound Search, Saved Searches, Templates, Backlinks, Tags, Quick Note, Multi-Window
  compoundSearch: (query: string, filter?: CompoundSearchFilter) => Promise<Hit[]>
  savedSearchesList: () => Promise<SavedSearch[]>
  savedSearchesSave: (input: { name: string; query: string; filter: CompoundSearchFilter }) => Promise<SavedSearch>
  savedSearchesDelete: (id: string) => Promise<void>
  templatesList: () => Promise<TemplateItem[]>
  templatesCreate: (input: {
    name: string
    description?: string
    scope: 'note' | 'blocks'
    noteId?: string
    blockIds?: string[]
    titleTemplate?: string
    tags?: string[]
    blocks?: Block[]
    typedProperties?: TemplateItem['typedProperties']
  }) => Promise<TemplateItem>
  templatesUpdate: (id: string, input: TemplateEdit) => Promise<TemplateItem>
  templatesDelete: (id: string) => Promise<void>
  templatesApply: (
    id: string,
    opts?: { parent?: string; targetNoteId?: string },
  ) => Promise<{ entry: Entry; library: Library }>
  backlinks: (noteId: string) => Promise<BacklinkItem[]>
  tagsMerge: (fromTag: string, toTag: string) => Promise<Library>
  tagsRename: (fromTag: string, toTag: string) => Promise<Library>
  quickDraftLoad: () => Promise<QuickNoteDraft | null>
  quickDraftSave: (draft: QuickNoteDraft) => Promise<void>
  quickDraftClear: () => Promise<void>
  quickCommit: (draft: QuickNoteDraft) => Promise<{ entry: Entry; library: Library }>
  openNoteWindow: (noteId: string) => Promise<void>
  openQuickWindow: () => Promise<void>
}

declare global {
  interface Window {
    home: Bridge
  }
}
