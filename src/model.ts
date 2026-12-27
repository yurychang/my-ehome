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
export type Asset = { hash: string; name: string; mime: string }
export type Block = {
  id: string
  type: Kind
  text: string
  html?: string
  depth: number
  checked?: boolean
  cells?: string[][]
  asset?: Asset
  target?: string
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
  deletedAt: number
  batch?: string
  order: number
  created: number
  updated: number
  revision: string
  blocks: Block[]
}
export type Prefs = {
  accent: string
  mode: 'system' | 'light' | 'dark'
  retention: 0 | 30
  current: string
  hideDone: boolean
  recent: string[]
  collapsed: string[]
  width: number
}
export type Library = { items: Entry[]; prefs: Prefs }
export type Hit = { id: string; block: string; snippet: string }
export const uid = () => crypto.randomUUID() as string
export const defaults: Prefs = {
  accent: '#bc5834',
  mode: 'system',
  retention: 30,
  current: '',
  hideDone: false,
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
export function entry(parent = '', folder = false, title = ''): Entry {
  const now = Date.now()
  return {
    id: uid(),
    folder,
    title,
    parent,
    tags: [],
    fav: false,
    pinned: false,
    deletedAt: 0,
    created: now,
    updated: now,
    revision: uid(),
    order: now,
    blocks: folder ? [] : [block()],
  }
}
export const label = (n: Entry) =>
  n.title.trim() ||
  n.blocks
    .map((b) => b.text.trim().split('\n')[0])
    .find(Boolean)
    ?.slice(0, 60) ||
  n.blocks.find((b) => b.asset)?.asset?.name ||
  (n.folder
    ? '未命名資料夾'
    : new Date(n.created).toLocaleString('zh-TW', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }))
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
export function change(items: Entry[], id: string, patch: Partial<Entry>) {
  return items.map((n) =>
    n.id === id ? { ...n, ...patch, updated: Date.now(), revision: uid() } : n,
  )
}
export function trash(items: Entry[], id: string, at = Date.now()) {
  const ids = below(items, id),
    batch = uid()
  return items.map((n) =>
    ids.has(n.id) && !n.deletedAt ? { ...n, batch, deletedAt: at, revision: uid() } : n,
  )
}
export function restore(items: Entry[], id: string) {
  const n = items.find((x) => x.id === id)!
  const ids = below(items, id)
  return items.map((x) =>
    ids.has(x.id) && x.batch === n.batch
      ? {
          ...x,
          deletedAt: 0,
          batch: undefined,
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
}
declare global {
  interface Window {
    home: Bridge
  }
}
