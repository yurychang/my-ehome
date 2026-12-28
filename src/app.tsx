import { toast, Toaster } from './toast'
import { createRoot } from 'react-dom/client'
import { useState, useEffect, useRef, type CSSProperties, type ReactNode } from 'react'
import {
  Minus, Square, Search,
  Star,
  Folder,
  FolderPlus,
  FilePlus2,
  FileText,
  FilePlus,
  FileDown,
  RefreshCw,
  Plus,
  Clock3,
  Settings,
  Trash2,
  ChevronRight,
  ChevronLeft,
  ChevronDown,
  Tag,
  Hash,
  Pin,
  Copy,
  PanelLeft,
  PanelRight,
  List,
  Ellipsis,
  X,
  Check,
  RotateCcw,
  ArrowRightLeft,
  Sun,
  Moon,
  Monitor,
  FolderOpen,
  ArchiveRestore,
  Palette,
  NotebookPen,
  Eye,
  EyeOff,
  Lock,
  Unlock,
  Shield,
  ShieldOff,
  Archive,
  Bell,
  Bot,
  History,
  Server,
  KeyRound,
  Ban,
  Cloud,
  CloudOff,
  AlertTriangle,
  HardDriveDownload,
  Download,
  Zap,
  Columns2,
  ExternalLink,
  LayoutTemplate,
  Link2,
  SlidersHorizontal,
} from 'lucide-react'
import {
  defaults,
  uid,
  block,
  entry,
  label,
  sorted,
  change,
  trash,
  restore,
  canMove,
  displayBlockText,
  addFiles,
  below,
  canOpenExternally,
  embeddersOf,
  fileName,
  formatBytes,
  replacedFile,
  GITHUB_ASSET_LIMIT,
  type Asset,
  type AgentPermissions,
  type AgentSummary,
  type AuditEntry,
  type BacklinkItem,
  type BatchRecord,
  type Entry,
  type ExternalIssue,
  type Prefs,
  type Library,
  type Hit,
  type NotificationItem,
  type RecoveryPoint,
  type RevisionRecord,
  type RoleTemplate,
  type SavedSearch,
  type ServiceInfo,
  type SyncConfigSummary,
  type SyncConflict,
  type SyncStatus,
  type TemplateItem,
  type UpdateState,
} from './model'
import { Editor } from './editor'
import { FileIcon, FileView, droppedFiles, isMissing, reason } from './file-view'
import { SyncTab, ExchangeTab } from './sync-ui'
import {
  CompoundSearchBox,
  PageStyleControls,
  PropertiesSection,
  QuickNotePane,
  TemplatesDialog,
} from './p4-ui'
import './app.css'

const home = window.home,
  root = createRoot(document.getElementById('root')!)

const colors = {
  陶土: '#bc5834',
  琥珀: '#b8751c',
  紅茶: '#965237',
  玫瑰: '#b5495c',
  森林: '#347663',
  靛藍: '#5355b2',
}

const roleLabels: Record<RoleTemplate, string> = {
  reader: '閱讀者',
  recorder: '記錄者',
  editor: '編輯者',
  admin: '管理者',
}

const when = (t: number) =>
  new Date(t).toLocaleString('zh-TW', { dateStyle: 'medium', timeStyle: 'short' })

const shortTime = (t: number) =>
  new Date(t).toLocaleString('zh-TW', { dateStyle: 'short', timeStyle: 'short', hour12: false })

function themeColor(hex: string, dark: boolean) {
  let rgb = hex.match(/[0-9a-f]{2}/gi)!.map((v) => parseInt(v, 16))
  function luminance() {
    const [r, g, b] = rgb
      .map((v) => v / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    return r * 0.2126 + g * 0.7152 + b * 0.722
  }
  while (dark ? luminance() < 0.42 : luminance() > 0.12)
    rgb = rgb.map((c) => (dark ? c + (255 - c) * 0.08 : c * 0.92))
  return 'rgb(' + rgb.map(Math.round).join(',') + ')'
}

function NoteTabs({
  openTabs,
  activeId,
  go,
  onClose,
  get,
  path,
  noteDrag,
  privacyMode,
  secondary = false,
}: {
  openTabs: string[]
  activeId: string
  go: (id: string) => void
  onClose?: (ids: string[], active: string) => void
  get: (id: string) => Entry | undefined
  path: (note: Entry) => Entry[]
  noteDrag: (note: Entry) => React.HTMLAttributes<HTMLButtonElement>
  privacyMode: boolean
  secondary?: boolean
}) {
  const tabStrip = useRef<HTMLDivElement>(null)
  const [tabWidth, setTabWidth] = useState(0)

  useEffect(() => {
    const strip = tabStrip.current
    if (!strip) return
    const observer = new ResizeObserver(() => setTabWidth(strip.clientWidth))
    observer.observe(strip)
    setTabWidth(strip.clientWidth)
    return () => observer.disconnect()
  }, [])
  // 只顯示完整分頁，標題變長時不改變其他分頁的位置。
  const tabsOverflow = openTabs.length * 104 > tabWidth
  const reserved = secondary ? 44 : 25
  const capacity = Math.max(1, Math.floor((tabWidth - (tabsOverflow ? reserved : 0)) / 104))
  const firstTab = Math.max(
    0,
    Math.min(
      openTabs.length - capacity,
      Math.floor(openTabs.indexOf(activeId) / capacity) * capacity,
    ),
  )
  const visibleTabs = openTabs.slice(firstTab, firstTab + capacity)

  return (
    <div className="tabStrip" ref={tabStrip}>
      <div className="tabsBar" role="tablist" aria-label={secondary ? '分割區分頁' : '開啟的分頁'}>
        {visibleTabs.map((tid) => {
          const tabNote = get(tid)
          if (!tabNote) return null
          return (
            <div
              key={tid}
              className={'tabChip' + (tid === activeId ? ' active' : '')}
              role="tab"
              aria-selected={tid === activeId}
            >
              <button
                {...noteDrag(tabNote)}
                className="tabLabel"
                title={path(tabNote)
                  .map((x) => label(x, privacyMode))
                  .join(' / ')}
                onClick={() => go(tid)}
              >
                {tabNote.pageMeta?.icon && !(privacyMode && tabNote.private)
                  ? `${tabNote.pageMeta.icon} `
                  : ''}
                {label(tabNote, privacyMode)}
              </button>
              {onClose && (
                <button
                  className="tabClose"
                  title="關閉分頁"
                  aria-label={'關閉分頁 ' + label(tabNote, privacyMode)}
                  onClick={() => {
                    const nextTabs = openTabs.filter((x) => x !== tid)
                    const nextCurrent =
                      tid === activeId
                        ? nextTabs[Math.min(openTabs.indexOf(tid), nextTabs.length - 1)] || ''
                        : activeId
                    onClose(nextTabs, nextCurrent)
                  }}
                >
                  <X />
                </button>
              )}
            </div>
          )
        })}
      </div>

      {tabsOverflow && secondary && (
        <>
          <button title="上一個分割分頁" onClick={() => go(openTabs[(openTabs.indexOf(activeId) + openTabs.length - 1) % openTabs.length])}>
            <ChevronLeft />
          </button>
          <button title="下一個分割分頁" onClick={() => go(openTabs[(openTabs.indexOf(activeId) + 1) % openTabs.length])}>
            <ChevronRight />
          </button>
        </>
      )}
      {tabsOverflow && !secondary && (
        <label className="tabPicker" title="切換分頁">
          <ChevronDown />
          <select aria-label="切換分頁" value={activeId} onChange={(e) => go(e.target.value)}>
            {openTabs.map((tid) => (
              <option key={tid} value={tid}>
                {label(get(tid)!, privacyMode)}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  )
}

function WindowControls() {
  const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    void home.windowAction('state').then(setMaximized)
    return home.onMaximized(setMaximized)
  }, [])
  return (
    <div className="windowControls">
      <button title="最小化" onClick={() => void home.windowAction('minimize')}><Minus /></button>
      <button title={maximized ? '還原視窗' : '最大化'} onClick={() => void home.windowAction('toggle')}>
        {maximized ? <Copy /> : <Square />}
      </button>
      <button title="關閉視窗" onClick={() => void home.windowAction('close')}><X /></button>
    </div>
  )
}

const updateAction = (u: UpdateState) =>
  u.phase === 'downloading'
    ? `下載中 ${u.percent ?? 0}%`
    : u.phase === 'ready'
      ? '重新啟動以更新'
      : `更新至 v${u.version}`

function App({ initial, standaloneNoteId }: { initial: Library; standaloneNoteId?: string }) {
  const [lib, setLib] = useState(initial),
    latest = useRef(initial)
  const [status, setStatus] = useState('已儲存')
  const warn = toast.error
  const [dialog, modal] = useState(''),
    [settingsTab, setSettingsTab] = useState<
      'general' | 'sync' | 'exchange' | 'agents' | 'audit' | 'service'
    >('general'),
    [panel, show] = useState(''),
    [sidebar, side] = useState(!standaloneNoteId)
  const [query, querySet] = useState(''),
    [hits, results] = useState<Hit[]>([]),
    [input, type] = useState('')
  const [menu, menuSet] = useState<{ id: string; x: number; y: number; create?: boolean } | null>(null)
  const [subject, subjectSet] = useState(''),
    [over, overSet] = useState('')
  const [systemDark, setSystemDark] = useState(matchMedia('(prefers-color-scheme:dark)').matches)
  const [update, setUpdate] = useState<UpdateState | null>(null)
  useEffect(() => {
    const off = home.onUpdate(setUpdate)
    void home.updateState().then(setUpdate)
    return off
  }, [])

  // Phase 2 state
  const [revisions, setRevisions] = useState<RevisionRecord[]>([])
  const [agents, setAgents] = useState<AgentSummary[]>([])
  const [auditLogs, setAuditLogs] = useState<AuditEntry[]>([])
  const [batches, setBatches] = useState<BatchRecord[]>([])
  const [notifications, setNotifications] = useState<NotificationItem[]>([])
  const [serviceInfo, setServiceInfo] = useState<ServiceInfo | null>(null)
  const [issuedToken, setIssuedToken] = useState<{ name: string; token: string } | null>(null)
  const [agentName, setAgentName] = useState('')
  const [agentRole, setAgentRole] = useState<RoleTemplate>('editor')
  const [agentFolder, setAgentFolder] = useState('')
  const [agentExtra, setAgentExtra] = useState<Partial<AgentPermissions>>({})

  // Phase 3 state
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null)
  const [syncConfig, setSyncConfig] = useState<SyncConfigSummary | null>(null)
  const [syncConflicts, setSyncConflicts] = useState<SyncConflict[]>([])
  const [recoveryPoints, setRecoveryPoints] = useState<RecoveryPoint[]>([])
  const [externalIssues, setExternalIssues] = useState<ExternalIssue[]>([])
  const knownLibVersion = useRef(0)

  // Phase 4 state
  const [savedSearches, setSavedSearches] = useState<SavedSearch[]>([])
  const [templates, setTemplates] = useState<TemplateItem[]>([])
  const [templateStart, setTemplateStart] = useState<'list' | 'blank' | 'copy'>('list')
  const templateGuard = useRef<(() => boolean) | null>(null)
  const [backlinks, setBacklinks] = useState<BacklinkItem[]>([])
  const [mergeFromTag, setMergeFromTag] = useState('')
  const [mergeToTag, setMergeToTag] = useState('')
  const [standaloneCurrent, setStandaloneCurrent] = useState(standaloneNoteId || '')

  const draggedNote = useRef('')
  const editorFocus = useRef<HTMLElement | null>(null)
  const [dropPane, setDropPane] = useState<'main' | 'split' | ''>('')
  const splitSearch = useRef(false)
  const drag = useRef(''),
    timer = useRef(0),
    writing = useRef<Promise<void> | null>(null),
    saved = useRef(initial),
    jobs = useRef(new Set<Promise<void>>())

  const { prefs: p, items } = lib,
    privacyMode = Boolean(p.privacyMode),
    live = items.filter((x) => !x.deletedAt),
    activeLive = live.filter((x) => !x.archived),
    archivedItems = live.filter((x) => x.archived),
    dead = items.filter((x) => x.deletedAt)

  const get = (id: string) => live.find((n) => n.id === id)
  const activeId = standaloneNoteId ? standaloneCurrent || standaloneNoteId : p.current
  const n = get(activeId),
    splitNote = p.splitNoteId ? get(p.splitNoteId) : undefined,
    target = get(subject),
    ctx = get(menu?.id || '')
  const doomed = dialog === '永久刪除' ? dead.find((x) => x.id === subject) : undefined
  const embedders = doomed ? embeddersOf(live, below(items, doomed.id)) : []
  const openTabs = (p.openTabs || []).filter((id) => Boolean(get(id)))
  if (n && !openTabs.includes(n.id)) openTabs.push(n.id)
  const splitTabs = (p.splitTabs || []).filter(id => Boolean(get(id)))
  if (splitNote && !splitTabs.includes(splitNote.id)) splitTabs.push(splitNote.id)
  const showTabs = !!splitNote || (!standaloneNoteId && openTabs.length > 0)
  const dark = p.mode === 'system' ? systemDark : p.mode === 'dark'
  const tags = [...new Set(live.flatMap((x) => x.tags))].sort()
  const children = (id: string) => sorted(activeLive.filter((x) => x.parent === id))
  const unreadCount = notifications.filter((x) => !x.read).length
  const pendingBatches = batches.filter((b) => b.status === 'pending_approval')

  const path = (x: Entry) => {
    let a = [x]
    let parent = get(x.parent)
    while (parent && !a.includes(parent)) {
      a.unshift(parent)
      parent = get(parent.parent)
    }
    return a
  }

  const folder = get(panel)
  const showingList = !!panel && panel !== '資訊'
  function showList(id: string) {
    side(true)
    show(id)
  }
  const listing =
    panel === '最近開啟'
      ? p.recent.map(get).filter((x): x is Entry => !!x)
      : panel === '封存'
        ? archivedItems
        : panel === '垃圾桶'
          ? dead
          : panel.startsWith('#')
            ? live.filter((x) => x.tags.includes(panel.slice(1)))
            : children(folder?.id || '')

  function busy(promise: Promise<void>) {
    jobs.current.add(promise)
    promise
      .catch((err) => warn(reason(err) || '無法處理檔案，請確認檔案權限與可用空間。'))
      .finally(() => jobs.current.delete(promise))
  }

  async function flush() {
    clearTimeout(timer.current)
    if (writing.current) return writing.current
    const job = (async () => {
      while (saved.current !== latest.current) {
        const snapshot = latest.current
        try {
          await home.save(snapshot)
          saved.current = snapshot
        } catch {
          setStatus('寫入失敗')
          throw Error('無法儲存')
        }
      }
      setStatus('已儲存')
    })()
    writing.current = job
    try {
      await job
    } finally {
      writing.current = null
    }
  }

  function commit(next: Library) {
    latest.current = next
    setLib(next)
    setStatus('儲存中')
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => flush().catch(() => {}), 280)
  }

  function replaceLibrary(next: Library) {
    latest.current = next
    saved.current = next
    setLib(next)
    setStatus('已儲存')
  }

  function prefs(patchData: Partial<Prefs>) {
    const l = latest.current
    commit({ ...l, prefs: { ...l.prefs, ...patchData } })
  }

  function patch(id: string, data: Partial<Entry>) {
    const l = latest.current
    commit({ ...l, items: change(l.items, id, data) })
  }

  function close() {
    splitSearch.current = false
    modal('')
    menuSet(null)
    type('')
    setIssuedToken(null)
  }

  function open(kind: string, id = n?.id || '') {
    close()
    subjectSet(id)
    modal(kind)
    if (kind === '設定') {
      setSettingsTab('general')
      void refreshAdminData()
    }
    if (kind === '搜尋') querySet('')
    if (kind === '重新命名') type(get(id)?.title || '')
  }

  const lastNotification = useRef<string | undefined>(undefined)
  function receiveNotifications(next: NotificationItem[]) {
    const previous = lastNotification.current
    const newest = next[0]
    if (!standaloneNoteId && previous !== undefined && newest && !newest.read && newest.id !== previous) {
      toast.info(newest.title)
    }
    lastNotification.current = newest?.id || ''
    setNotifications(next)
  }

  async function refreshAdminData() {
    try {
      const [ag, au, bt, nt, sv, ss, sc, cf, rp, ei, ssr, tpl] = await Promise.all([
        home.agentsList(),
        home.auditList(100),
        home.batchesList(),
        home.notificationsList(),
        home.serviceInfo(),
        home.syncStatus(),
        home.syncGetConfig(),
        home.syncConflicts(),
        home.syncRecoveryPoints(),
        home.externalIssues(),
        home.savedSearchesList(),
        home.templatesList(),
      ])
      setAgents(ag)
      setAuditLogs(au)
      setBatches(bt)
      receiveNotifications(nt)
      setServiceInfo(sv)
      setSyncStatus(ss)
      setSyncConfig(sc)
      setSyncConflicts(cf)
      setRecoveryPoints(rp)
      setExternalIssues(ei)
      setSavedSearches(ssr)
      setTemplates(tpl)
      if (ss.libraryVersion) knownLibVersion.current = ss.libraryVersion
    } catch {
      // ignore when core is stopped
    }
  }

  function togglePrivacyMode() {
    const nextMode = !privacyMode
    if (nextMode) {
      menuSet(null)
    }
    prefs({ privacyMode: nextMode })
  }

  function go(id: string, bid = '', all = latest.current.items) {
    close()
    const a = all.find((x) => x.id === id && !x.deletedAt)
    if (!a) return
    if (a.folder) {
      side(true)
      show('')
      const parents = new Set(['筆記', ...path(a).map(node => node.id)])
      prefs({ collapsed: latest.current.prefs.collapsed.filter(k => !parents.has(k)) })
      requestAnimationFrame(() => document.getElementById('tree-' + id)?.scrollIntoView({ block: 'nearest' }))
      return
    }
    const pr = latest.current.prefs
    if (standaloneNoteId) {
      setStandaloneCurrent(id)
      return
    }
    const existingTabs = (pr.openTabs || []).filter((tid) => all.some((x) => x.id === tid && !x.deletedAt))
    if (pr.current && !existingTabs.includes(pr.current) && all.some(x => x.id === pr.current && !x.deletedAt))
      existingTabs.push(pr.current)
    const nextTabs = existingTabs.includes(id)
      ? existingTabs
      : [...existingTabs, id].slice(-8)
    commit({
      items: all,
      prefs: {
        ...pr,
        current: id,
        openTabs: nextTabs,
        recent: [...new Set([id, pr.current, ...pr.recent].filter(Boolean))].slice(0, 25),
        collapsed: pr.collapsed.filter((k) => k !== '筆記' && !path(a).some((x) => x.id === k && k !== id)),
        hideDone: bid ? false : pr.hideDone,
      },
    })
    if (panel === '垃圾桶' || (panel && panel !== '資訊' && !listing.some((x) => x.id === id)))
      show('')
    requestAnimationFrame(() => {
      const scroll = document.querySelector('main')
      if (scroll) scroll.scrollTop = 0
      const row = document.getElementById('b' + bid)
      if (row) {
        row.scrollIntoView({ block: 'center' })
        row.animate([{ background: 'var(--wash)' }, { background: 'transparent' }], {
          duration: 2000,
        })
      }
    })
  }

  function add(parent = '', isFolder = false) {
    const x = entry(parent, isFolder, isFolder ? input.trim() : '')
    if (isFolder && !x.title) return
    const l = latest.current,
      nextItems = [...l.items, x]
    if (isFolder) {
      commit({
        items: nextItems,
        prefs: { ...l.prefs, collapsed: l.prefs.collapsed.filter((k) => k !== parent && k !== '筆記') },
      })
      show('')
      close()
      requestAnimationFrame(() => document.getElementById('tree-' + x.id)?.scrollIntoView({ block: 'nearest' }))
    } else {
      go(x.id, '', nextItems)
      show('')
      requestAnimationFrame(() => {
        if (document.querySelector('.dialog') || document.activeElement?.matches('input, textarea, [contenteditable]')) return
        document.querySelector<HTMLElement>('main .rich')?.focus()
      })
    }
  }

  const filePicker = useRef<HTMLInputElement>(null)
  const picked = useRef<(files: File[]) => void>(() => {})
  function pickFiles(multiple: boolean, done: (files: File[]) => void) {
    picked.current = done
    filePicker.current!.multiple = multiple
    filePicker.current!.click()
  }

  function warnLocalOnly(assets: Asset[]) {
    if (syncStatus?.provider !== 'github') return
    const large = assets.filter((a) => (a.size || 0) > GITHUB_ASSET_LIMIT).map((a) => a.name)
    if (large.length) toast.info(`超過 GitHub 的 50 MB 限制，原檔只保留在這台裝置，沒有雲端副本: ${large.join('、')}`)
  }

  function placeFiles(target: string, assets: Asset[], isPrivate = false) {
    const l = latest.current
    const { items: next, added, skipped, parent } = addFiles(l.items, target, assets)
    if (isPrivate) for (const x of added) x.private = true
    if (added.length) {
      const visible = new Set(['筆記', parent])
      commit({ items: next, prefs: { ...l.prefs, collapsed: l.prefs.collapsed.filter((k) => !visible.has(k)) } })
      const where = next.find((x) => x.id === parent)
      toast.success(`已將 ${added.length} 個檔案放入${where ? `「${label(where, privacyMode)}」` : '根目錄'}`)
      warnLocalOnly(added.map((x) => x.file!))
    }
    if (skipped.length) toast.info(`同一位置已有相同內容，已略過: ${skipped.map((a) => a.name).join('、')}`)
  }

  function dropFiles(target: string, files: File[], folders: string[] = []) {
    if (folders.length) warn(`尚不支援放入整個資料夾: ${folders.join('、')}`)
    if (!files.length) return
    busy(
      (async () => {
        const assets: Asset[] = []
        const failed: string[] = []
        if (files.reduce((sum, f) => sum + f.size, 0) > 200 * 1024 * 1024) toast.info('正在複製檔案，完成後會顯示在樹上。')
        for (const f of files) {
          try {
            assets.push(await home.addFile(f))
          } catch (err) {
            failed.push(`${f.name}: ${reason(err)}`)
          }
        }
        placeFiles(target, assets)
        if (failed.length) warn('部分檔案無法放入。' + failed.join('；'))
      })(),
    )
  }

  function replaceContent(id: string) {
    pickFiles(false, ([file]) => {
      busy(
        (async () => {
          const asset = await home.addFile(file)
          const cur = latest.current.items.find((x) => x.id === id && !x.deletedAt)
          if (!cur?.file || cur.locked) throw Error('檔案已鎖定或刪除，無法取代內容')
          if (cur.file.hash === asset.hash) {
            toast.info('內容相同，未變更')
            return
          }
          patch(id, replacedFile(cur, asset))
          toast.success('已取代檔案內容，舊版保留在歷史中')
          warnLocalOnly([asset])
        })(),
      )
    })
  }

  /** 附件的私密範圍可能來自區塊或上層筆記，轉存到資料夾後仍須維持。 */
  function saveAsFile(note: Entry, asset: Asset, isPrivate: boolean) {
    const inherited = path(note).some((x) => !x.folder && x.private)
    placeFiles(note.id, [asset], isPrivate || inherited)
  }

  function restoreInPlace(id: string) {
    const l = latest.current
    commit({ ...l, items: restore(l.items, id) })
  }

  function purge(id: string) {
    const l = latest.current
    const ids = below(l.items, id)
    commit({ ...l, items: l.items.filter((x) => !(ids.has(x.id) && x.deletedAt)) })
    close()
  }

  async function downloadAsset(hash: string) {
    await home.syncDownloadAsset(hash)
    await refreshAdminData()
  }

  function move(x: Entry, parent: string, before?: Entry, after = false) {
    if (!canMove(items, x, parent)) return
    let next = change(items, x.id, { parent, pinned: before?.pinned ?? x.pinned })
    let siblings = sorted(next.filter((v) => v.parent === parent && v.id !== x.id && !v.deletedAt))
    const index = before ? siblings.findIndex((v) => v.id === before.id) + Number(after) : siblings.length
    siblings.splice(
      index,
      0,
      next.find((v) => v.id === x.id)!,
    )
    const orders = new Map(siblings.map((v, i) => [v.id, i + 1]))
    next = next.map((v) =>
      orders.has(v.id) ? { ...v, order: orders.get(v.id)!, revision: uid() } : v,
    )
    commit({ items: next, prefs: { ...p, collapsed: p.collapsed.filter((k) => k !== parent) } })
    show('')
    close()
  }

  function duplicate(x: Entry) {
    const copy = {
      ...entry(x.parent),
      title: label(x) + ' 副本',
      blocks: x.blocks.map((b) => ({ ...b, id: uid(), revision: uid() })),
      tags: x.tags,
    }
    go(copy.id, '', [...items, copy])
  }

  function remove(x: Entry) {
    const all = trash(items, x.id),
      current =
        all.find((t) => !t.deletedAt && t.id === p.current) ??
        all.find((t) => !t.deletedAt && !t.folder)
    commit({ items: all, prefs: { ...p, current: current?.id || '' } })
    show('')
    close()
    toast.success((x.folder ? '資料夾' : x.file ? '檔案' : '筆記') + '已移至垃圾桶')
  }

  function undoDelete(x: Entry) {
    const all = restore(items, x.id)
    if (x.folder) {
      commit({ items: all, prefs: p })
      show('')
    } else go(x.id, '', all)
  }

  function toggle(k: string) {
    prefs({
      collapsed: p.collapsed.includes(k) ? p.collapsed.filter((v) => v !== k) : [...p.collapsed, k],
    })
  }

  function context(id: string, x: number, y: number) {
    menuSet({ id, x: Math.min(innerWidth - 216, x), y: Math.max(6, Math.min(innerHeight - 426, y)) })
  }

  useEffect(() => {
    const scheme = matchMedia('(prefers-color-scheme:dark)')
    scheme.onchange = () => setSystemDark(scheme.matches)
    home.onClosing(async () => {
      if (templateGuard.current && !templateGuard.current()) return
      await Promise.allSettled(jobs.current)
      try {
        await flush()
        home.close()
      } catch {
        // flush 失敗時保留視窗，由常駐通知提供重試。
      }
    })
    void refreshAdminData()
    const key = (e: KeyboardEvent) => {
      if (e.isComposing) return
      if (templateGuard.current) {
        if (e.key === 'Escape' && !document.querySelector('.dialog .float') && templateGuard.current()) close()
        if (e.ctrlKey && ['n', 's', 'k'].includes(e.key.toLowerCase())) {
          e.preventDefault()
          if (e.key.toLowerCase() === 's') document.querySelector<HTMLButtonElement>('.saveTemplate')?.click()
        }
        return
      }
      if (e.key === 'Escape') {
        close()
        return
      }
      if (e.ctrlKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        open('搜尋')
      }
      if (e.ctrlKey && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        add()
      }
      if (e.ctrlKey && e.key.toLowerCase() === 's') {
        e.preventDefault()
        flush().catch(() => {})
      }
    }
    document.addEventListener('keydown', key)
    document.addEventListener('pointerdown', (e) => {
      if (!(e.target as Element).closest('.options')) menuSet(null)
    })
    // Lightweight poll for external JSON edits or background sync completions (never overwrites unsaved local drafts)
    const notificationPoll = standaloneNoteId ? undefined : window.setInterval(() => {
      void home.notificationsList().then(receiveNotifications).catch(() => {})
    }, 5000)
    const syncPoll = window.setInterval(async () => {
      try {
        const st = await home.syncStatus()
        setSyncStatus(st)
        if (
          st.libraryVersion &&
          knownLibVersion.current &&
          st.libraryVersion !== knownLibVersion.current &&
          saved.current === latest.current &&
          !writing.current
        ) {
          knownLibVersion.current = st.libraryVersion
          const fresh = await home.load()
          replaceLibrary(fresh)
        } else if (st.libraryVersion && !knownLibVersion.current) {
          knownLibVersion.current = st.libraryVersion
        }
      } catch {}
    }, 1200)
    return () => {
      clearInterval(notificationPoll)
      clearInterval(syncPoll)
      document.removeEventListener('keydown', key)
    }
  }, [])

  useEffect(() => {
    if (dialog !== '搜尋') return
    void flush().catch(() => {})
  }, [dialog])

  useEffect(() => {
    if (panel !== '資訊' || !n) return
    let cancel = false
    flush()
      .then(() => Promise.all([home.revisions(n.id), home.backlinks(n.id)]))
      .then(([r, bl]) => {
        if (!cancel) {
          setRevisions(r)
          setBacklinks(bl)
        }
      })
      .catch(() => {
        if (!cancel) {
          setRevisions([])
          setBacklinks([])
        }
      })
    return () => {
      cancel = true
    }
  }, [panel, n?.id, n?.revision])

  function noteDrag(x: Entry) {
    return {
      draggable: !x.folder,
      onDragStart(e: React.DragEvent) {
        if (x.folder) return
        draggedNote.current = x.id
        e.dataTransfer.setData('application/x-ehome-note', x.id)
        if (x.file) e.dataTransfer.setData('application/x-ehome-file', x.id)
      },
      onDragEnd() {
        draggedNote.current = ''
        setDropPane('')
      },
    }
  }

  function openSplit(id: string) {
    if (!get(id) || get(id)?.folder) return
    prefs({ splitNoteId: id, splitTabs: splitTabs.includes(id) ? splitTabs : [...splitTabs, id].slice(-8) })
  }

  function closeMainTab(ids: string[], current: string) {
    // 主區關掉最後一個分頁時，由分割區接手，不留下空白的左半邊。
    if (!current && splitNote)
      prefs({ openTabs: splitTabs, current: splitNote.id, splitTabs: [], splitNoteId: '' })
    else prefs({ openTabs: ids, current })
  }

  function paneTarget(pane: 'main' | 'split') {
    if (!splitNote) return {}
    // 檔案拖到筆記內文代表嵌入，交由編輯器處理
    const embedding = (e: React.DragEvent) =>
      Boolean(get(draggedNote.current)?.file && (e.target as Element).closest?.('.blocks'))
    return {
      'data-drop': dropPane === pane || undefined,
      onDragOverCapture(e: React.DragEvent) {
        if (!draggedNote.current) return
        if (embedding(e)) return setDropPane('')
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = 'copy'
        setDropPane(pane)
      },
      onDragLeaveCapture(e: React.DragEvent) {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropPane('')
      },
      onDropCapture(e: React.DragEvent) {
        const note = get(draggedNote.current)
        if (!note || note.folder || embedding(e)) return
        e.preventDefault()
        e.stopPropagation()
        drag.current = ''
        draggedNote.current = ''
        overSet('')
        setDropPane('')
        if (pane === 'split') openSplit(note.id)
        else if (note.id !== activeId) go(note.id)
      },
    }
  }

  function createMenu(e: React.MouseEvent<HTMLButtonElement>, id = '') {
    const rect = e.currentTarget.getBoundingClientRect()
    menuSet({ id, create: true, x: rect.left, y: Math.min(rect.bottom, innerHeight - 96) })
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.createMenu button')?.focus())
  }

  const hasFiles = (e: React.DragEvent) => !drag.current && e.dataTransfer.types.includes('Files')

  function treeDrop(e: React.DragEvent, x: Entry) {
    const moving = get(drag.current)
    if (!moving || moving.id === x.id) return
    const rect = e.currentTarget.getBoundingClientRect()
    const offset = e.clientY - rect.top
    const zone = offset < 8 ? 'before' : offset > rect.height - 8 ? 'after' : 'inside'
    const parent = zone === 'inside' ? x.id : x.parent
    if (!canMove(items, moving, parent)) return
    return { moving, zone, parent }
  }

  function tree(x: Entry): ReactNode {
    const kids = children(x.id),
      expanded = !p.collapsed.includes(x.id),
      active = !x.folder && activeId === x.id,
      drop = over.startsWith(x.id + ':') ? over.slice(x.id.length + 1) : ''
    return (
      <div key={x.id} className="branch">
        <div
          draggable
          id={'tree-' + x.id}
          onMouseDownCapture={() => {
            const focused = document.activeElement
            editorFocus.current = focused instanceof HTMLElement && focused.closest('main, .splitPaneBody') ? focused : null
          }}
          className={'node ' + (active ? 'active ' : '') + (drop ? 'drop-' + drop : '')}
          onContextMenu={(e) => {
            e.preventDefault()
            context(x.id, e.clientX, e.clientY)
          }}
          onDragStart={(e) => {
            noteDrag(x).onDragStart(e)
            drag.current = x.id
            e.dataTransfer.setData('application/x-ehome-tree', x.id)
          }}
          onDragOver={(e) => {
            if (hasFiles(e)) {
              e.preventDefault()
              e.stopPropagation()
              overSet(x.id + ':inside')
              return
            }
            const target = treeDrop(e, x)
            if (target) e.preventDefault()
            overSet(target ? x.id + ':' + target.zone : '')
          }}
          onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) overSet('') }}
          onDragEnd={() => {
            noteDrag(x).onDragEnd()
            drag.current = ''
            overSet('')
          }}
          onDrop={(e) => {
            e.preventDefault()
            if (hasFiles(e)) {
              e.stopPropagation()
              overSet('')
              const { files, folders } = droppedFiles(e.dataTransfer)
              dropFiles(x.id, files, folders)
              return
            }
            const target = treeDrop(e, x)
            if (target) move(target.moving, target.parent, target.zone === 'inside' ? undefined : x, target.zone === 'after')
            draggedNote.current = ''
            drag.current = ''
            overSet('')
          }}
        >
          {!x.folder && kids.length > 0 && (
            <button aria-expanded={expanded} title={expanded ? '收合' : '展開'} onMouseDown={e => e.preventDefault()} onClick={() => toggle(x.id)}>
              {expanded ? <ChevronDown /> : <ChevronRight />}
            </button>
          )}
          <button className="grow" aria-current={active} title={label(x, privacyMode)} aria-expanded={x.folder ? expanded : undefined}
            onClick={(e) => {
              if (!x.folder) return go(x.id)
              toggle(x.id)
              if (e.detail) editorFocus.current?.focus({ preventScroll: true })
            }}>
            {x.folder ? (expanded ? <FolderOpen className="folderIcon" /> : <Folder className="folderIcon" />) : x.pageMeta?.icon && !(privacyMode && x.private) ? <span className="treeIcon">{x.pageMeta.icon}</span> : x.file ? <FileIcon asset={x.file} /> : <FileText />}
            <span>{label(x, privacyMode)}</span>
            {x.private && <Shield className="tinyIcon" />}
            {x.locked && <Lock className="tinyIcon" />}
            {x.pinned && <Pin />}
          </button>
          {x.folder && <button className="more createChild" title={'在「' + label(x, privacyMode) + '」新增'} onClick={e => createMenu(e, x.id)}><Plus /></button>}
          <button
            className="more"
            aria-label={label(x, privacyMode) + ' 的選單'}
            onClick={(e) => context(x.id, e.clientX, e.clientY)}
          >
            <Ellipsis />
          </button>
        </div>
        {expanded && kids.length > 0 && (
          <div className="nested">
            {kids.map((v) => tree(v))}
          </div>
        )}
      </div>
    )
  }

  function fileView(x: Entry) {
    return (
      <FileView
        key={x.id}
        n={x}
        state={syncStatus?.assetStates[x.file!.hash]}
        privacyMode={privacyMode}
        busy={busy}
        onPatch={(data) => patch(x.id, data)}
        onReplace={() => replaceContent(x.id)}
        onDownload={downloadAsset}
      />
    )
  }

  /** 刪除單一舊版的原檔。版本紀錄保留，之後無法還原該版內容。 */
  function purgeVersion(x: Entry, asset: Asset) {
    const again = syncStatus?.provider === 'github' ? ' GitHub 的提交歷史仍會保留內容。' : ''
    if (!window.confirm(`刪除舊版原檔「${asset.name}」(${formatBytes(asset.size)})？刪除後無法還原此版本。${again}`)) return
    patch(x.id, { purgedContent: [...new Set([...(x.purgedContent || []), asset.hash])] })
  }

  function openTemplates(start: 'list' | 'blank' | 'copy' = 'list') {
    setTemplateStart(start)
    open('範本')
    void refreshAdminData()
  }

  function section(key: string, body: ReactNode, action?: ReactNode) {
    const closed = p.collapsed.includes(key)
    return (
      <section>
        <div className="sec">
          <button aria-expanded={!closed} onClick={() => toggle(key)}>
            {key}
            {closed ? <ChevronRight /> : <ChevronDown />}
          </button>
          {action}
        </div>
        {!closed && body}
      </section>
    )
  }

  const tagAdd = (s: string) => {
    if (n && s.trim()) {
      patch(n.id, { tags: [...new Set([...n.tags, s.trim()])] })
      type('')
    }
  }

  const hit = (h: Hit) => {
    if (splitSearch.current) {
      openSplit(h.id)
      close()
      return
    }
    go(h.id, h.block)
    show('')
  }

  const colorStyle = {
    '--accent': p.accent,
    '--ink': themeColor(p.accent, dark),
    '--width': p.width + 'px',
  } as CSSProperties

  return (
    <div className={'app ' + (dark ? 'dark ' : '') + (privacyMode ? 'privacy-on' : '')} style={colorStyle}>
      <Toaster retry={status === '寫入失敗' ? () => { void flush().catch(() => {}) } : undefined} />
      {sidebar && (
        <aside aria-label="工作區">
          <header className="brand">
            <svg viewBox="0 0 32 32" width="23" height="23">
              <path fill="var(--ink)" d="M2 13 16 2l14 11v15a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z" />
              <path fill="white" opacity=".7" d="m7 12 9 4 9-4v11l-9 4-9-4Z" />
              <path fill="white" d="m16 16 9-4v11l-9 4Z" />
            </svg>{' '}
            My EHome
            <button
              title="切換側邊欄"
              aria-expanded="true"
              onClick={() => {
                if (showingList) show('')
                side(false)
              }}
            >
              <PanelLeft />
            </button>
          </header>
          <button className="search" onClick={() => open('搜尋')}>
            <Search />
            搜尋筆記<kbd>Ctrl K</kbd>
          </button>
          <nav
            hidden={showingList}
            aria-label="筆記樹"
            className={over === 'root:inside' ? 'fileDrop' : ''}
            onDragOver={(e) => {
              if (!hasFiles(e)) return
              e.preventDefault()
              overSet('root:inside')
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) overSet('')
            }}
            onDrop={(e) => {
              if (!hasFiles(e)) return
              e.preventDefault()
              overSet('')
              const { files, folders } = droppedFiles(e.dataTransfer)
              dropFiles('', files, folders)
            }}
          >
            <button
              className={panel === '最近開啟' ? 'wide active' : 'wide'}
              onClick={() => show(panel === '最近開啟' ? '' : '最近開啟')}
            >
              <Clock3 />
              最近開啟
            </button>
            <div className="templateNav">
              <button className="wide" onClick={() => openTemplates()}>
                <LayoutTemplate />
                範本
              </button>
              <button title="新增範本" onClick={() => openTemplates('blank')}>
                <Plus />
              </button>
            </div>
            {archivedItems.length > 0 && (
              <button
                className={'wide' + (panel === '封存' ? ' active' : '')}
                onClick={() => show(panel === '封存' ? '' : '封存')}
              >
                <Archive />
                封存
                <small>{archivedItems.length}</small>
              </button>
            )}
            {activeLive.some((x) => x.fav) &&
              section(
                '我的最愛',
                activeLive
                  .filter((x) => x.fav)
                  .map((x) => (
                    <button
                      {...noteDrag(x)}
                      className="wide favorite"
                      key={x.id}
                      title={label(x, privacyMode)}
                      onClick={() => go(x.id)}
                    >
                      {x.file ? <FileIcon asset={x.file} /> : <FileText />}
                      <span>{label(x, privacyMode)}</span>
                    </button>
                  )),
              )}
            {section(
              '筆記',
              children('').map((x) => tree(x)),
              <button title="在根目錄新增" onClick={(e) => createMenu(e)}>
                <Plus />
              </button>,
            )}
            {section(
              '標籤',
              <div className="tagNav">
                {tags.map((t) => (
                  <button className="wide" key={t} title={t} onClick={() => showList('#' + t)}>
                    <Hash />
                    <span>{t}</span>
                  </button>
                ))}
              </div>,
              n && (
                <button title="編輯標籤" onClick={() => open('標籤')}>
                  <Plus />
                </button>
              ),
            )}
          </nav>
          {showingList && (
            <div className="listing">
              <header>
                <button title="返回筆記樹" onClick={() => show('')}>
                  <ChevronLeft />
                </button>
                <strong>
                  {folder ? label(folder, privacyMode) : panel === 'all' ? '所有筆記' : panel}
                </strong>
                {folder && (
                  <button title="在此新增筆記" onClick={() => add(folder.id)}>
                    <Plus />
                  </button>
                )}
                {folder && (
                  <button title="資料夾選單" onClick={e => context(folder.id, e.clientX, e.clientY)}>
                    <Ellipsis />
                  </button>
                )}
              </header>
              {panel === '垃圾桶' && <p>{p.retention ? '刪除後保留 30 天' : '永久保留'}</p>}
              {!listing.length && <p>這裡尚無項目</p>}
              {listing.map((x) =>
                x.deletedAt ? (
                  <div className="deleted" key={x.id}>
                    <span>
                      {label(x, privacyMode)}
                      <small>{when(x.deletedAt)}</small>
                    </span>
                    <button title="還原" onClick={() => undoDelete(x)}>
                      <ArchiveRestore />
                    </button>
                    <button className="danger" title="永久刪除" onClick={() => open('永久刪除', x.id)}>
                      <X />
                    </button>
                  </div>
                ) : (
                  <button
                    {...noteDrag(x)}
                    key={x.id}
                    className={n === x ? 'active' : ''}
                    onClick={() => (x.folder ? showList(x.id) : go(x.id))}
                  >
                    <strong>
                      {x.pinned && <Pin />}
                      {label(x, privacyMode)}
                    </strong>
                    <small>
                      {x.folder
                        ? '資料夾'
                        : privacyMode && x.private
                          ? '私密內容已遮蔽'
                          : x.file
                          ? [formatBytes(x.file.size), x.description].filter(Boolean).join(' · ')
                          : x.blocks
                              .map((b) => displayBlockText(b, privacyMode))
                              .join(' ')
                              .trim() || '空白筆記'}
                    </small>
                  </button>
                ),
              )}
            </div>
          )}
          <footer>
            <button
              aria-label="垃圾桶"
              className={panel === '垃圾桶' ? 'wide active' : 'wide'}
              onClick={() => show(panel === '垃圾桶' ? '' : '垃圾桶')}
            >
              <Trash2 />
              垃圾桶{!!dead.length && <small>{dead.length}</small>}
            </button>
            {update && ['available', 'downloading', 'ready'].includes(update.phase) && (
              <button
                className="wide"
                disabled={update.phase === 'downloading'}
                onClick={() => busy(home.updateInstall())}
              >
                <Download />
                {updateAction(update)}
              </button>
            )}
            <button className="wide" onClick={() => open('設定')}>
              <Settings />
              設定
            </button>
          </footer>
          <div
            className="resizer"
            onDoubleClick={() => prefs({ width: defaults.width })}
            onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
            onPointerMove={(e) => {
              if (e.currentTarget.hasPointerCapture(e.pointerId))
                prefs({ width: Math.min(340, Math.max(184, e.clientX)) })
            }}
          />
        </aside>
      )}
      <div className="work">
        <header className={splitNote && n ? 'parallelHeader' : ''}>
          <div className="mainPaneHead" {...paneTarget('main')}>
            {!sidebar && (
              <button title="切換側邊欄" aria-expanded="false" onClick={() => side(true)}>
                <PanelLeft />
              </button>
            )}
            <button
              aria-pressed={!!panel && panel !== '資訊'}
              title="摘要列表"
              onClick={() => (showingList ? show('') : showList(n?.parent || 'all'))}
            >
              <List />
            </button>
            {!sidebar && (
              <>
                <button title="搜尋" onClick={() => open('搜尋')}>
                  <Search />
                </button>
                <button title="新增筆記" onClick={() => add()}>
                  <Plus />
                </button>
              </>
            )}
            {showTabs ? (
              <NoteTabs
                get={get}
                path={path}
                noteDrag={noteDrag}
                privacyMode={privacyMode}
                openTabs={standaloneNoteId ? [activeId] : openTabs}
                activeId={activeId}
                go={go}
                onClose={standaloneNoteId ? undefined : closeMainTab}
              />
            ) : (
              <div className="crumbs">
                {n &&
                  path(n)
                    .slice(-3, -1)
                    .map((x, index) => (
                      <button key={x.id} onClick={() => go(x.id)}>
                        {index > 0 && <ChevronRight />}
                        <span>{label(x, privacyMode)}</span>
                      </button>
                    ))}
              </div>
            )}
            {splitNote && n && (
              <button className="toolsTrigger" title="筆記工具" popoverTarget="paneTools">
                <Ellipsis />
              </button>
            )}
            <div
              id="paneTools"
              popover={splitNote && n ? 'auto' : undefined}
              onClick={(e) => {
                if (e.currentTarget.matches(':popover-open')) e.currentTarget.hidePopover()
              }}
            >
              {n?.locked && (
                <span className="pill" title="已鎖定，Agent 無法修改或刪除">
                  <Lock />
                  已鎖定
                </span>
              )}
              {n?.private && (
                <span className="pill" title="私密筆記">
                  <Shield />
                  私密
                </span>
              )}
              {n?.archived && (
                <span className="pill" title="已封存">
                  <Archive />
                  封存
                </span>
              )}
              <small className="status">
                {status === '已儲存' && <Check />}
                {status}
              </small>
              {syncStatus && syncStatus.provider !== 'none' && (
                <button
                  className={
                    'syncPill ' +
                    (syncStatus.state === 'error' || syncStatus.state === 'conflict'
                      ? 'warn'
                      : '')
                  }
                  title="查看同步狀態與衝突"
                  onClick={() => {
                    open('設定')
                    setSettingsTab('sync')
                  }}
                >
                  {syncStatus.state === 'error' || syncStatus.state === 'conflict' ? (
                    <AlertTriangle />
                  ) : syncStatus.state === 'paused' ? (
                    <CloudOff />
                  ) : (
                    <Cloud />
                  )}
                  <span>
                    {syncStatus.state === 'syncing'
                      ? '同步中'
                      : syncStatus.state === 'paused'
                        ? '已暫停'
                        : syncStatus.state === 'conflict'
                          ? `${syncStatus.conflictCount} 衝突`
                          : syncStatus.state === 'error'
                            ? '同步失敗'
                            : '已同步'}
                  </span>
                </button>
              )}
              <button
                className={privacyMode ? 'active' : ''}
                aria-label="隱私模式"
                title={privacyMode ? '關閉隱私模式（顯示原文）' : '開啟隱私模式（遮蔽私密內容）'}
                onClick={togglePrivacyMode}
              >
                {privacyMode ? <EyeOff /> : <Eye />}
                {splitNote && (privacyMode ? '關閉隱私模式' : '開啟隱私模式')}
              </button>
              {(unreadCount > 0 || pendingBatches.length > 0) && (
                <button
                  className="active"
                  title="查看重要通知與待確認批次"
                  onClick={() => {
                    open('設定')
                    setSettingsTab('audit')
                    void home.notificationsReadAll().then(() => refreshAdminData())
                  }}
                >
                  <Bell />
                  {splitNote && '通知'}
                </button>
              )}
              <button
                className="quickAction"
                title="快速記事（保留草稿，Ctrl+Enter 儲存）"
                onClick={() => open('快速記事')}
              >
                <Zap />
                <span>快速記事</span>
              </button>
              {n && (
                <>
                  {!splitNote && (
                    <button
                      title="左右分割檢視"
                      onClick={() => {
                        const other = live.find((x) => !x.folder && x.id !== n.id)
                        openSplit(splitTabs.find((id) => id !== n.id) || other?.id || n.id)
                      }}
                    >
                      <Columns2 />
                    </button>
                  )}
                  <button
                    className={n.fav ? 'gold' : ''}
                    title={n.fav ? '取消最愛' : '加入最愛'}
                    onClick={() => patch(n.id, { fav: !n.fav })}
                  >
                    <Star />
                    {splitNote && (n.fav ? '取消最愛' : '加入最愛')}
                  </button>
                  <button
                    aria-pressed={panel === '資訊'}
                    title="筆記資訊"
                    onClick={() => show(panel === '資訊' ? '' : '資訊')}
                  >
                    <PanelRight />
                    {splitNote && '筆記資訊'}
                  </button>
                  <button title="筆記選單" onClick={(e) => context(n.id, e.clientX, e.clientY)}>
                    <Ellipsis />
                    {splitNote && '筆記選單'}
                  </button>
                </>
              )}
            </div>
          </div>
          {splitNote && n && (
            <div className="splitPaneHead" {...paneTarget('split')}>
              <NoteTabs
                get={get}
                path={path}
                noteDrag={noteDrag}
                privacyMode={privacyMode}
                secondary
                openTabs={splitTabs}
                activeId={splitNote.id}
                go={openSplit}
                onClose={(ids, splitNoteId) => prefs({ splitTabs: ids, splitNoteId })}
              />
              <button
                title="搜尋分割筆記"
                onClick={() => {
                  open('搜尋')
                  splitSearch.current = true
                }}
              >
                <Search />
              </button>
              <button title="關閉分割視窗" onClick={() => prefs({ splitNoteId: '' })}>
                <X />
              </button>
            </div>
          )}
          <WindowControls />
        </header>
        {n ? (
          <div className={splitNote ? 'splitWorkspace' : 'singleWorkspace'}>
            <main
              {...paneTarget('main')}
              key={n.id}
              className={`font-${n.pageMeta?.font || p.fontFamily || 'sans'} size-${n.pageMeta?.fontSize || p.fontSize || 'md'}`}
            >
              {n.pageMeta?.cover && (
                <div
                  className="pageCover"
                  style={{ background: n.pageMeta.cover.value }}
                />
              )}
              <article className={n.pageMeta?.fullWidth || n.file ? 'fullWidth' : ''}>
                <div className="titleRow">
                  {n.pageMeta?.icon && !(privacyMode && n.private) && (
                    <div className="pageIcon">{n.pageMeta.icon}</div>
                  )}
                  {privacyMode && n.private ? (
                    <div className="title maskedTitle">{label(n, true)}（已遮蔽）</div>
                  ) : (
                    <input
                      aria-label={n.file ? '檔案名稱' : '筆記標題'}
                      className="title"
                      placeholder={n.file?.name || '未命名筆記'}
                      value={n.title}
                      title={n.title}
                      onBlur={(e) => {
                        e.currentTarget.scrollLeft = 0
                      }}
                      onChange={(e) => patch(n.id, { title: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing && !n.file) {
                          const first = document.querySelector<HTMLElement>('main .rich')
                          if (!first) {
                            patch(n.id, { blocks: [block(), ...n.blocks] })
                            requestAnimationFrame(() =>
                              document.querySelector<HTMLElement>('main .rich')?.focus(),
                            )
                          } else first.focus()
                        }
                      }}
                    />
                  )}
                </div>
                <div className="meta">
                  {n.tags.map((t) => (
                    <button className="tag" key={t} aria-current={panel === '#' + t} onClick={() => showList('#' + t)}>
                      # {t}
                    </button>
                  ))}
                  <button onClick={() => open('標籤')}>
                    <Tag />
                    {n.tags.length ? '編輯標籤' : '加入標籤'}
                  </button>
                  {!n.file && (
                    <button popoverTarget="pageStyle" className="styleTrigger">
                      <SlidersHorizontal />
                      頁面樣式
                    </button>
                  )}
                </div>
                <div id="pageStyle" popover="auto">
                  <PageStyleControls
                    meta={n.pageMeta}
                    onChange={(nextMeta) => patch(n.id, { pageMeta: nextMeta })}
                  />
                </div>
                {n.pageMeta?.showProperties && (
                  <PropertiesSection
                    note={n}
                    items={items}
                    onUpdate={(typedProperties) => patch(n.id, { typedProperties })}
                  />
                )}
                {n.pageMeta?.showToc && (
                  <div className="tocBox">
                    <strong>目錄</strong>
                    {n.blocks
                      .filter((b) => ['h1', 'h2', 'h3'].includes(b.type) && b.text.trim())
                      .map((hb) => (
                        <button
                          key={hb.id}
                          className={`toc-${hb.type}`}
                          onClick={() =>
                            document.getElementById('b' + hb.id)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
                          }
                        >
                          {displayBlockText(hb, privacyMode)}
                        </button>
                      ))}
                  </div>
                )}
                {n.file ? fileView(n) : <Editor
                  key={n.id}
                  note={n}
                  items={items}
                  hide={p.hideDone}
                  privacyMode={privacyMode}
                  fixedToolbar={Boolean(p.fixedToolbar)}
                  assetStates={syncStatus?.assetStates}
                  onDownloadAsset={downloadAsset}
                  onRestore={restoreInPlace}
                  onSaveAsFile={(asset, isPrivate) => saveAsFile(n, asset, isPrivate)}
                  go={go}
                  update={(id, blocks) => patch(id, { blocks })}
                  busy={busy}
                />}
                {children(n.id).map((x) => (
                  <button className="childPage" key={x.id} onClick={() => go(x.id)}>
                    <FileText />
                    {label(x, privacyMode)}
                    <ChevronRight />
                  </button>
                ))}
              </article>
            </main>
            {splitNote && (
              <section {...paneTarget('split')} className="splitPane" aria-label="分割檢視視窗">
                <div key={splitNote.id} className={`splitPaneBody font-${splitNote.pageMeta?.font || p.fontFamily || 'sans'} size-${splitNote.pageMeta?.fontSize || p.fontSize || 'md'}`}>
                  <article>
                    {privacyMode && splitNote.private ? (
                      <div className="title maskedTitle">{label(splitNote, true)}（已遮蔽）</div>
                    ) : <input
                      aria-label={splitNote.file ? '分割檔案名稱' : '分割筆記標題'}
                      className="title"
                      placeholder={splitNote.file?.name || '未命名筆記'}
                      value={splitNote.title}
                      onChange={(e) => patch(splitNote.id, { title: e.target.value })}
                    />}
                    {splitNote.file ? fileView(splitNote) : <Editor
                      key={'split-' + splitNote.id}
                      note={splitNote}
                      items={items}
                      hide={p.hideDone}
                      privacyMode={privacyMode}
                      fixedToolbar={Boolean(p.fixedToolbar)}
                      assetStates={syncStatus?.assetStates}
                      onDownloadAsset={downloadAsset}
                      onRestore={restoreInPlace}
                      onSaveAsFile={(asset, isPrivate) => saveAsFile(splitNote, asset, isPrivate)}
                      go={openSplit}
                      update={(id, blocks) => patch(id, { blocks })}
                      busy={busy}
                    />}
                  </article>
                </div>
              </section>
            )}
          </div>
        ) : (
          <div className="empty">
            <NotebookPen size={40} />
            <h2>{live.some((x) => !x.folder) ? '沒有開啟的筆記' : '寫下第一篇筆記'}</h2>
            <button className="primary" onClick={() => add(folder?.id)}>
              <Plus />
              新增筆記
            </button>
          </div>
        )}
      </div>
      {panel === '資訊' && n && (
        <div className="info">
          <header>
            <strong>{n.file ? '檔案資訊' : '筆記資訊'}</strong>
            <button onClick={() => show('')}>
              <X />
            </button>
          </header>
          {[
            ['建立者', n.createdBy || 'Peter'],
            ['修改者', n.updatedBy || 'Peter'],
            ['建立', shortTime(n.created)],
            ['修改', shortTime(n.updated)],
            ...(n.file
              ? [
                  ['大小', formatBytes(n.file.size)],
                  ['類型', n.file.mime],
                ]
              : [
                  ['字數', n.blocks.reduce((s, b) => s + b.text.length, 0)],
                  ['區塊', n.blocks.length],
                  ['附件', n.blocks.filter((b) => b.asset).length],
                ]),
          ].map(([k, v]) => (
            <p key={k}>
              {k}
              <b>{v}</b>
            </p>
          ))}
          <div className="infoActions">
            <button onClick={() => patch(n.id, { locked: !n.locked })}>
              {n.locked ? <Unlock /> : <Lock />}
              {n.locked ? '解除鎖定' : n.file ? '鎖定檔案' : '鎖定筆記'}
            </button>
            <button onClick={() => patch(n.id, { private: !n.private })}>
              {n.private ? <ShieldOff /> : <Shield />}
              {n.private ? '取消私密' : '設為私密'}
            </button>
            <button onClick={() => open('移動')}>
              <ArrowRightLeft />
              {n.file ? '移動檔案' : '移動筆記'}
            </button>
            {!n.file && (
              <button
                onClick={() => openTemplates('copy')}
              >
                <LayoutTemplate />
                另存為範本
              </button>
            )}
            {syncConfig && syncConfig.provider !== 'none' && (
              <button
                onClick={async () => {
                  const pinned = syncConfig.pinnedOfflineIds || []
                  const next = pinned.includes(n.id)
                    ? pinned.filter((x) => x !== n.id)
                    : [...pinned, n.id]
                  const updated = await home.syncUpdateOptions({ pinnedOfflineIds: next })
                  setSyncConfig(updated)
                }}
              >
                <HardDriveDownload />
                {syncConfig.pinnedOfflineIds?.includes(n.id) ? '取消離線常駐' : '設為離線常駐'}
              </button>
            )}
          </div>
          <div className="historyBox">
            <h4>
              <Link2 />
              反向連結 ({backlinks.length})
            </h4>
            {!backlinks.length && <small>尚無其他筆記連結或嵌入{n.file ? '此檔案' : '本篇'}</small>}
            {backlinks.map((bl) => (
              <button
                key={bl.sourceNoteId + bl.blockId + bl.kind}
                className="backlinkBtn"
                onClick={() => go(bl.sourceNoteId, bl.blockId)}
              >
                <strong>{bl.sourceTitle}</strong>
                <small>{bl.snippet}</small>
              </button>
            ))}
          </div>
          <div className="historyBox">
            <h4>自訂屬性</h4>
            <PropertiesSection
              note={n}
              items={items}
              onUpdate={(typedProperties) => patch(n.id, { typedProperties })}
            />
          </div>
          <div className="historyBox">
            <h4>
              <History />
              版本歷史 ({revisions.length})
            </h4>
            {!revisions.length && <small>尚無版本紀錄</small>}
            {(n.file ? revisions : revisions.slice(0, 20)).map((rev, idx) => {
              const old = rev.snapshot.file
              const purged = Boolean(old && n.purgedContent?.includes(old.hash))
              return (
              <div className="revItem" key={rev.revision}>
                <div>
                  <strong>{rev.summary}</strong>
                  <small>
                    {rev.actor.name} · {when(rev.at)}
                  </small>
                  {old && (
                    <small>
                      {!(privacyMode && n.private) && old.name} · {formatBytes(old.size)}
                      {purged && ' · 原檔已刪除'}
                    </small>
                  )}
                  {privacyMode && (rev.snapshot.private || rev.snapshot.blocks.some((b) => b.private || b.runs?.some((r) => r.privateId))) && (
                    <small>（隱私模式已遮蔽內容）</small>
                  )}
                </div>
                {old && !purged && old.hash !== n.file?.hash && (
                  <button className="danger" title="刪除此舊版的原檔" disabled={n.locked} onClick={() => purgeVersion(n, old)}>
                    <Trash2 />
                  </button>
                )}
                {idx > 0 && !purged && (
                  <button
                    disabled={Boolean(n.file && n.locked)}
                    title="還原此版本（建立新修訂）"
                    onClick={async () => {
                      try {
                        const updatedLib = await home.restoreRevision(n.id, rev.revision)
                        replaceLibrary(updatedLib)
                        const nextRevs = await home.revisions(n.id)
                        setRevisions(nextRevs)
                      } catch (err) {
                        warn(reason(err) || '無法還原指定版本。')
                      }
                    }}
                  >
                    <RotateCcw />
                  </button>
                )}
              </div>
              )
            })}
          </div>
        </div>
      )}
      <input
        ref={filePicker}
        type="file"
        hidden
        aria-label="選擇檔案"
        onChange={(e) => {
          const files = [...(e.target.files || [])]
          e.target.value = ''
          if (files.length) picked.current(files)
        }}
      />
      {menu?.create && (
        <div className="float options createMenu" style={{left: menu.x, top: menu.y}}>
          <button onClick={() => add(menu.id)}><FilePlus2 />新增筆記</button>
          <button onClick={() => open('新增資料夾', menu.id)}><FolderPlus />新增資料夾</button>
          <button onClick={() => { const target = menu.id; close(); pickFiles(true, (files) => dropFiles(target, files)) }}><FilePlus />放入檔案</button>
        </div>
      )}
      {ctx && menu && !menu.create && (
        <div className="float options noteMenu" style={{ left: menu.x, top: menu.y }}>
          {ctx.folder && panel !== ctx.id && <button onClick={() => { close(); showList(ctx.id) }}><List />摘要列表</button>}
          {!sidebar && (
            <>
              <button onClick={() => openTemplates()}><LayoutTemplate />範本</button>
              <button onClick={() => open('設定')}><Settings />設定</button>
              <hr />
            </>
          )}
          {!ctx.folder && (
            <button onClick={() => { close(); void home.openNoteWindow(ctx.id) }}>
              <ExternalLink />
              在獨立視窗開啟
            </button>
          )}
          {ctx.file ? (
            <>
              <button
                disabled={isMissing(syncStatus?.assetStates[ctx.file.hash]) || !canOpenExternally(fileName(ctx))}
                onClick={() => { close(); busy(home.openFile({ ...ctx.file!, name: fileName(ctx) })) }}
              >
                <FolderOpen />
                用預設程式開啟
              </button>
              <button
                disabled={isMissing(syncStatus?.assetStates[ctx.file.hash])}
                onClick={() => { close(); busy(home.download({ ...ctx.file!, name: fileName(ctx) })) }}
              >
                <FileDown />
                另存新檔
              </button>
              <button disabled={ctx.locked} onClick={() => { close(); replaceContent(ctx.id) }}>
                <RefreshCw />
                取代內容
              </button>
            </>
          ) : (
            <button onClick={() => add(ctx.id)}>
              <FilePlus2 />
              {ctx.folder ? '新增筆記' : '新增子頁面'}
            </button>
          )}
          {ctx.folder && (
            <button onClick={() => open('新增資料夾', ctx.id)}>
              <FolderPlus />
              新增子資料夾
            </button>
          )}
          <button onClick={() => open('重新命名', ctx.id)}>
            <FileText />
            重新命名
          </button>
          <button onClick={() => open('移動', ctx.id)}>
            <ArrowRightLeft />
            移動
          </button>
          {!ctx.folder && !ctx.file && (
            <button onClick={() => duplicate(ctx)}>
              <Copy />
              複製筆記
            </button>
          )}
          <hr />
          <button
            onClick={() => {
              patch(ctx.id, { pinned: !ctx.pinned })
              close()
            }}
          >
            <Pin />
            {ctx.pinned ? '取消置頂' : '置頂'}
          </button>
          <button
            onClick={() => {
              patch(ctx.id, { private: !ctx.private })
              close()
            }}
          >
            {ctx.private ? <ShieldOff /> : <Shield />}
            {ctx.private ? '取消私密' : '設為私密'}
          </button>
          {!ctx.folder && (
            <>
              <button
                onClick={() => {
                  patch(ctx.id, { locked: !ctx.locked })
                  close()
                }}
              >
                {ctx.locked ? <Unlock /> : <Lock />}
                {ctx.locked ? '解除鎖定' : ctx.file ? '鎖定檔案' : '鎖定筆記'}
              </button>
              <button
                onClick={() => {
                  patch(ctx.id, { archived: !ctx.archived })
                  close()
                }}
              >
                <Archive />
                {ctx.archived ? '取消封存' : '封存'}
              </button>
              {!ctx.file && (
                <button
                  onClick={() => {
                    prefs({ hideDone: !p.hideDone })
                    close()
                  }}
                >
                  <Check />
                  {p.hideDone ? '顯示已完成' : '隱藏已完成'}
                </button>
              )}
            </>
          )}
          <hr />
          <button className="danger" onClick={() => remove(ctx)}>
            <Trash2 />
            移至垃圾桶
          </button>
        </div>
      )}
      {dialog && (
        <div
          className="overlay"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && (!templateGuard.current || templateGuard.current())) close()
          }}
        >
          <div className={'dialog' + (dialog === '設定' ? ' wideDialog' : '')} role="dialog" aria-label={dialog}>
            <header>
              <strong>{dialog}</strong>
              <button title="關閉" onClick={() => { if (!templateGuard.current || templateGuard.current()) close() }}>
                <X />
              </button>
            </header>
            {dialog === '搜尋' && (
              <CompoundSearchBox
                recent={p.recent}
                items={items}
                tags={tags}
                privacyMode={privacyMode}
                query={query}
                setQuery={querySet}
                hits={hits}
                setHits={results}
                savedSearches={savedSearches}
                onSavedSearchesChange={setSavedSearches}
                onHit={hit}
                pathOf={path}
                flush={flush}
              />
            )}
            {dialog === '快速記事' && (
              <QuickNotePane
                privacyMode={privacyMode}
                items={items}
                onCommitted={(nextLib, newId) => {
                  replaceLibrary(nextLib)
                  go(newId, '', nextLib.items)
                }}
                onClose={close}
              />
            )}
            {dialog === '範本' && (
              <TemplatesDialog
                start={templateStart}
                guard={templateGuard}
                items={items}
                flush={flush}
                privacyMode={privacyMode}
                currentNote={n}
                templates={templates}
                onRefresh={refreshAdminData}
                onLibraryChange={(nextLib, openId) => {
                  replaceLibrary(nextLib)
                  if (openId) go(openId, '', nextLib.items)
                }}
                onClose={close}
              />
            )}
            {dialog === '設定' && (
              <>
                <div className="choices tabs">
                  <button
                    className={settingsTab === 'general' ? 'active' : ''}
                    onClick={() => setSettingsTab('general')}
                  >
                    <Palette />
                    一般
                  </button>
                  <button
                    className={settingsTab === 'sync' ? 'active' : ''}
                    onClick={() => {
                      setSettingsTab('sync')
                      void refreshAdminData()
                    }}
                  >
                    <Cloud />
                    同步
                    {syncConflicts.length > 0 && <span className="badge">{syncConflicts.length}</span>}
                  </button>
                  <button
                    className={settingsTab === 'exchange' ? 'active' : ''}
                    onClick={() => {
                      setSettingsTab('exchange')
                      void refreshAdminData()
                    }}
                  >
                    <Download />
                    匯入匯出
                    {externalIssues.length > 0 && <span className="badge">{externalIssues.length}</span>}
                  </button>
                  <button
                    className={settingsTab === 'agents' ? 'active' : ''}
                    onClick={() => {
                      setSettingsTab('agents')
                      void refreshAdminData()
                    }}
                  >
                    <Bot />
                    Agent 權限
                  </button>
                  <button
                    className={settingsTab === 'audit' ? 'active' : ''}
                    onClick={() => {
                      setSettingsTab('audit')
                      void home.notificationsReadAll().then(() => refreshAdminData())
                    }}
                  >
                    <History />
                    操作紀錄
                    {pendingBatches.length > 0 && <span className="badge">{pendingBatches.length}</span>}
                  </button>
                  <button
                    className={settingsTab === 'service' ? 'active' : ''}
                    onClick={() => {
                      setSettingsTab('service')
                      void refreshAdminData()
                    }}
                  >
                    <Server />
                    API 服務
                  </button>
                </div>

                <div className="settingsBody" key={settingsTab}>
                {settingsTab === 'general' && (
                  <>
                    <h3>外觀</h3>
                    <div className="choices">
                      {(
                        [
                          ['system', Monitor, '跟隨系統'],
                          ['light', Sun, '淺色'],
                          ['dark', Moon, '深色'],
                        ] as const
                      ).map(([mode, I, name]) => (
                        <button
                          className={p.mode === mode ? 'active' : ''}
                          key={mode}
                          onClick={() => prefs({ mode })}
                        >
                          <I />
                          {name}
                        </button>
                      ))}
                    </div>
                    <h3>
                      <Palette />
                      主色調
                    </h3>
                    <div className="palette">
                      {Object.entries(colors).map(([name, c]) => (
                        <button
                          key={c}
                          title={name}
                          aria-label={name}
                          style={{ background: c }}
                          className={p.accent === c ? 'chosen' : ''}
                          onClick={() => prefs({ accent: c })}
                        >
                          {p.accent === c && <Check />}
                        </button>
                      ))}
                      <label title="自訂主色">
                        <input
                          type="color"
                          aria-label="自訂主色"
                          value={p.accent}
                          onChange={(e) => prefs({ accent: e.target.value })}
                        />
                        自訂
                      </label>
                    </div>
                    <div className="setting">
                      <span>
                        {Object.keys(colors).find(
                          (k) => colors[k as keyof typeof colors] === p.accent,
                        ) || '自訂'}
                         {' · '}{p.accent.toUpperCase()}
                      </span>
                      <button
                        onClick={() =>
                          prefs({ accent: defaults.accent, mode: defaults.mode, width: defaults.width })
                        }
                      >
                        <RotateCcw />
                        重設外觀
                      </button>
                    </div>
                    <div className="setting">
                      <span>垃圾桶保留時間</span>
                      <select
                        aria-label="垃圾桶保留時間"
                        value={p.retention}
                        onChange={(e) => prefs({ retention: e.target.value === '30' ? 30 : 0 })}
                      >
                        <option value="30">30 天</option>
                        <option value="0">永久保留</option>
                      </select>
                    </div>
                    <div className="setting">
                      <span>編輯工具列</span>
                      <label className="permCheck">
                        <input
                          type="checkbox"
                          checked={Boolean(p.fixedToolbar)}
                          onChange={(e) => prefs({ fixedToolbar: e.target.checked })}
                        />
                        固定在頁面上方
                      </label>
                    </div>
                    <div className="setting">
                      <span>啟動時開啟</span>
                      <select
                        aria-label="指定首頁筆記"
                        value={p.homeNoteId || ''}
                        onChange={(e) => prefs({ homeNoteId: e.target.value })}
                      >
                        <option value="">自動開啟上次筆記</option>
                        {live
                          .filter((x) => !x.folder)
                          .map((x) => (
                            <option key={x.id} value={x.id}>
                              {label(x, privacyMode)}
                            </option>
                          ))}
                      </select>
                    </div>
                    {tags.length > 0 && (
                      <div className="setting">
                        <span>合併階層標籤</span>
                        <div className="row">
                          <select
                            aria-label="來源標籤"
                            value={mergeFromTag}
                            onChange={(e) => setMergeFromTag(e.target.value)}
                          >
                            <option value="">選擇來源標籤</option>
                            {tags.map((t) => (
                              <option key={t} value={t}>
                                #{t}
                              </option>
                            ))}
                          </select>
                          <input
                            placeholder="目標標籤"
                            value={mergeToTag}
                            onChange={(e) => setMergeToTag(e.target.value)}
                            style={{ maxWidth: 130 }}
                          />
                          <button
                            disabled={!mergeFromTag || !mergeToTag.trim()}
                            onClick={async () => {
                              const nextLib = await home.tagsMerge(mergeFromTag, mergeToTag.trim())
                              replaceLibrary(nextLib)
                              setMergeFromTag('')
                              setMergeToTag('')
                            }}
                          >
                            合併
                          </button>
                        </div>
                      </div>
                    )}
                    {update && (
                      <div className="setting">
                        <span>
                          版本 {update.current}
                          {update.phase === 'latest' && ' · 已是最新版本'}
                          {update.error && ` · ${update.error}`}
                          {!update.supported && ' · 開發版不自動更新'}
                        </span>
                        {update.supported &&
                          (['available', 'downloading', 'ready'].includes(update.phase) ? (
                            <button
                              className="primary"
                              disabled={update.phase === 'downloading'}
                              onClick={() => busy(home.updateInstall())}
                            >
                              <Download />
                              {updateAction(update)}
                            </button>
                          ) : (
                            <button
                              disabled={update.phase === 'checking'}
                              onClick={() => busy(home.updateCheck().then(() => {}))}
                            >
                              <RotateCcw />
                              {update.phase === 'checking' ? '檢查中' : '檢查更新'}
                            </button>
                          ))}
                      </div>
                    )}
                    <div className="setting">
                      <span>本機儲存</span>
                      <button onClick={() => busy(home.folder())}>
                        <FolderOpen />
                        開啟資料目錄
                      </button>
                    </div>
                  </>
                )}

                {settingsTab === 'sync' && (
                  <SyncTab
                    status={syncStatus}
                    config={syncConfig}
                    conflicts={syncConflicts}
                    recoveryPoints={recoveryPoints}
                    onLibraryChange={replaceLibrary}
                    onRefresh={refreshAdminData}
                    onWarn={warn}
                  />
                )}

                {settingsTab === 'exchange' && (
                  <ExchangeTab
                    externalIssues={externalIssues}
                    onLibraryChange={replaceLibrary}
                    onRefresh={refreshAdminData}
                    onWarn={warn}
                  />
                )}

                {settingsTab === 'agents' && (
                  <div className="adminPane">
                    <h3>
                      <KeyRound />
                      新增 Agent 憑證
                    </h3>
                    <form
                      className="agentForm"
                      onSubmit={async (e) => {
                        e.preventDefault()
                        if (!agentName.trim()) return
                        const created = await home.agentsCreate({
                          name: agentName.trim(),
                          role: agentRole,
                          allowedFolders: agentFolder ? [agentFolder] : [],
                          permissions: agentExtra,
                        })
                        setIssuedToken({ name: created.agent.name, token: created.token })
                        setAgentName('')
                        setAgentFolder('')
                        setAgentExtra({})
                        await refreshAdminData()
                      }}
                    >
                      <div className="row">
                        <input
                          placeholder="Agent 名稱（例如 Codex、Claude Code）"
                          value={agentName}
                          onChange={(e) => setAgentName(e.target.value)}
                        />
                        <select
                          aria-label="權限範本"
                          value={agentRole}
                          onChange={(e) => setAgentRole(e.target.value as RoleTemplate)}
                        >
                          {(Object.keys(roleLabels) as RoleTemplate[]).map((r) => (
                            <option key={r} value={r}>
                              {roleLabels[r]}
                            </option>
                          ))}
                        </select>
                        <button className="primary" disabled={!agentName.trim()}>
                          建立
                        </button>
                      </div>
                      <div className="row">
                        <select
                          aria-label="授權資料夾範圍"
                          value={agentFolder}
                          onChange={(e) => setAgentFolder(e.target.value)}
                        >
                          <option value="">全部非私密資料夾</option>
                          {live
                            .filter((x) => x.folder)
                            .map((f) => (
                              <option key={f.id} value={f.id}>
                                僅限: {label(f, privacyMode)}
                              </option>
                            ))}
                        </select>
                      </div>
                      <div className="permGrid">
                        {(
                          [
                            ['readHistory', '讀取版本歷史'],
                            ['readTrash', '讀取垃圾桶'],
                            ['createPrivate', '建立私密內容'],
                            ['markPrivate', '標記為私密'],
                            ['readPrivate', '讀取私密原文'],
                            ['editPrivate', '修改私密內容'],
                            ['unsetPrivate', '解除私密標記'],
                            ['deletePrivate', '刪除私密內容'],
                          ] as const
                        ).map(([k, lbl]) => (
                          <label key={k} className="permCheck">
                            <input
                              type="checkbox"
                              checked={Boolean(agentExtra[k])}
                              onChange={(e) =>
                                setAgentExtra((prev) => ({ ...prev, [k]: e.target.checked }))
                              }
                            />
                            {lbl}
                          </label>
                        ))}
                      </div>
                    </form>

                    {issuedToken && (
                      <div className="tokenBox">
                        <strong>{issuedToken.name} 憑證（僅顯示一次）</strong>
                        <code>{issuedToken.token}</code>
                        <button
                          onClick={() => {
                            void navigator.clipboard?.writeText(issuedToken.token)
                          }}
                        >
                          <Copy />
                          複製憑證
                        </button>
                      </div>
                    )}

                    <h3>已登記 Agent ({agents.length})</h3>
                    <div className="cardList">
                      {!agents.length && <small>尚未建立任何 Agent 憑證</small>}
                      {agents.map((a) => (
                        <div className="itemCard" key={a.id}>
                          <div>
                            <strong>
                              {a.name} · {roleLabels[a.role]}
                              {a.revokedAt ? '（已撤銷）' : ''}
                            </strong>
                            <small>
                              憑證 {a.tokenPrefix}
                              {a.allowedFolders.length ? ` · 限定 ${a.allowedFolders.length} 個資料夾` : ''}
                              {a.permissions.readPrivate ? ' · 可讀私密' : ''}
                              {a.permissions.createPrivate ? ' · 可寫私密' : ''}
                              {a.permissions.readHistory ? ' · 可查歷史' : ''}
                            </small>
                          </div>
                          {!a.revokedAt && (
                            <button
                              className="danger"
                              onClick={async () => {
                                await home.agentsRevoke(a.id)
                                await refreshAdminData()
                              }}
                            >
                              <Ban />
                              撤銷
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {settingsTab === 'audit' && (
                  <div className="adminPane">
                    {pendingBatches.length > 0 && (
                      <>
                        <h3>待本人確認的大量批次 ({pendingBatches.length})</h3>
                        <div className="cardList">
                          {pendingBatches.map((b) => (
                            <div className="itemCard" key={b.id}>
                              <div>
                                <strong>
                                  {b.actor.name} · {b.operations.length} 項操作 ({b.mode})
                                </strong>
                                <small>{when(b.at)}</small>
                              </div>
                              <div className="row">
                                <button
                                  className="primary"
                                  onClick={async () => {
                                    try {
                                      const res = await home.batchApprove(b.id)
                                      replaceLibrary(res.library)
                                      await refreshAdminData()
                                    } catch (e) {
                                      warn(e instanceof Error ? e.message : '批次核准失敗')
                                    }
                                  }}
                                >
                                  核准執行
                                </button>
                                <button
                                  className="danger"
                                  onClick={async () => {
                                    await home.batchReject(b.id)
                                    await refreshAdminData()
                                  }}
                                >
                                  拒絕
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </>
                    )}

                    <h3>最近操作群組</h3>
                    <div className="cardList">
                      {!batches.filter((b) => b.status === 'committed' || b.status === 'partial').length && (
                        <small>尚無已執行的操作群組</small>
                      )}
                      {batches
                        .filter((b) => b.status === 'committed' || b.status === 'partial')
                        .slice(0, 8)
                        .map((b) => (
                          <div className="itemCard" key={b.id}>
                            <div>
                              <strong>
                                {b.actor.name} · {b.items.length} 項 ({b.status})
                              </strong>
                              <small>{when(b.at)}</small>
                            </div>
                            <button
                              onClick={async () => {
                                try {
                                  const res = await home.batchUndo(b.id)
                                  replaceLibrary(res.library)
                                  await refreshAdminData()
                                } catch (e) {
                                  warn(e instanceof Error ? e.message : '復原失敗')
                                }
                              }}
                            >
                              <RotateCcw />
                              復原
                            </button>
                          </div>
                        ))}
                    </div>

                    <h3>Agent 操作紀錄</h3>
                    <div className="cardList">
                      {!auditLogs.length && <small>尚無操作紀錄</small>}
                      {auditLogs.slice(0, 30).map((a) => (
                        <div className="itemCard" key={a.id}>
                          <div>
                            <strong>
                              [{a.outcome}] {a.actor.name} · {a.action}
                            </strong>
                            <small>
                              {a.summary} · {when(a.at)}
                            </small>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {settingsTab === 'service' && (
                  <div className="adminPane">
                    <div className="setting">
                      <span>本機核心服務狀態</span>
                      <strong>{serviceInfo?.running ? `運行中 (PID ${serviceInfo.pid})` : '已停止'}</strong>
                    </div>
                    {serviceInfo?.running && (
                      <>
                        <div className="setting">
                          <span>REST API 位址</span>
                          <code>{serviceInfo.baseUrl}</code>
                        </div>
                        <div className="setting">
                          <span>OpenAPI 規格</span>
                          <code>{serviceInfo.openApiUrl}</code>
                        </div>
                      </>
                    )}
                    <div className="setting">
                      <span>MCP Stdio 啟動指令</span>
                      <code>node build/mcp.cjs</code>
                    </div>
                    <div className="setting">
                      <span>CLI 命令列</span>
                      <code>node build/cli.cjs capabilities --json</code>
                    </div>
                    <div className="setting">
                      <span>服務控制（關閉視窗後核心仍可獨立運作）</span>
                      {serviceInfo?.running ? (
                        <button
                          className="danger"
                          onClick={async () => {
                            await flush().catch(() => {})
                            const info = await home.serviceStop()
                            setServiceInfo(info)
                          }}
                        >
                          停止核心服務
                        </button>
                      ) : (
                        <button
                          className="primary"
                          onClick={async () => {
                            const info = await home.serviceStart()
                            setServiceInfo(info)
                          }}
                        >
                          啟動核心服務
                        </button>
                      )}
                    </div>
                  </div>
                )}
                </div>
              </>
            )}
            {dialog === '永久刪除' && doomed && (
              <>
                <p>
                  「{label(doomed, privacyMode)}」及其歷史版本將永久刪除，無法還原。
                  {syncStatus?.provider === 'github' && ' GitHub 的提交歷史仍會保留內容。'}
                </p>
                {embedders.length > 0 && (
                  <>
                    <p>以下 {embedders.length} 篇筆記仍嵌入它，刪除後會顯示「{doomed.file ? '檔案' : '來源'}已刪除」:</p>
                    <ul className="purgeList">
                      {embedders.map((x) => (
                        <li key={x.id}>{label(x, privacyMode)}</li>
                      ))}
                    </ul>
                  </>
                )}
                <div className="dialogActions">
                  <button onClick={close}>取消</button>
                  <button className="danger" onClick={() => purge(doomed.id)}>
                    <Trash2 />
                    永久刪除
                  </button>
                </div>
              </>
            )}
            {dialog === '移動' && target && (
              <div className="results">
                <button onClick={() => move(target, '')}>根目錄</button>
                {live
                  .filter((x) => canMove(items, target, x.id))
                  .map((x) => (
                    <button key={x.id} onClick={() => move(target, x.id)}>
                      {x.folder ? <Folder /> : <FileText />}
                      {path(x)
                        .map((i) => label(i, privacyMode))
                        .join(' / ')}
                    </button>
                  ))}
              </div>
            )}
            {dialog === '標籤' && n && (
              <>
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    tagAdd(input)
                  }}
                >
                  <input
                    placeholder="輸入標籤後按 Enter"
                    autoFocus
                    value={input}
                    onChange={(e) => type(e.target.value)}
                  />
                  <button className="primary">加入</button>
                </form>
                <div className="tags">
                  {tags.map((t) => (
                    <button
                      key={t}
                      className={n.tags.includes(t) ? 'active' : ''}
                      onClick={() =>
                        n.tags.includes(t)
                          ? patch(n.id, { tags: n.tags.filter((a) => a !== t) })
                          : tagAdd(t)
                      }
                    >
                      {n.tags.includes(t) && <Check />}
                      {t}
                    </button>
                  ))}
                </div>
              </>
            )}
            {['新增資料夾', '重新命名'].includes(dialog) && (
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  if (dialog === '新增資料夾') add(subject, true)
                  else if (target) {
                    patch(target.id, { title: input.trim() })
                    close()
                  }
                }}
              >
                <input
                  placeholder="名稱"
                  autoFocus
                  onFocus={(e) => e.target.select()}
                  value={input}
                  onChange={(e) => type(e.target.value)}
                />
                <button disabled={!input.trim()} className="primary">
                  確定
                </button>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

const params = new URLSearchParams(location.search)
const windowMode = params.get('mode')
const standaloneNote = params.get('note') || undefined

home
  .load()
  .then((initial) => {
    if (windowMode === 'quick') {
      const { mode, accent, privacyMode } = initial.prefs
      const dark =
        mode === 'system' ? matchMedia('(prefers-color-scheme:dark)').matches : mode === 'dark'
      root.render(
        <div
          className={dark ? 'app dark' : 'app'}
          style={{ '--accent': accent, '--ink': themeColor(accent, dark) } as CSSProperties}
        >
          <WindowControls />
          <Toaster />
          <QuickNotePane items={initial.items} privacyMode={privacyMode} standalone />
        </div>,
      )
      return
    }
    const startLib =
      !standaloneNote &&
      initial.prefs.homeNoteId &&
      initial.items.some((x) => x.id === initial.prefs.homeNoteId && !x.deletedAt)
        ? { ...initial, prefs: { ...initial.prefs, current: initial.prefs.homeNoteId } }
        : initial
    root.render(<App initial={startLib} standaloneNoteId={standaloneNote} />)
  })
  .catch(() =>
    root.render(
      <div className="app empty">
        <WindowControls />
        無法讀取筆記。請檢查資料目錄及權限，原始檔案未被覆寫。
        <button onClick={() => location.reload()}>重新讀取</button>
      </div>,
    ),
  )
