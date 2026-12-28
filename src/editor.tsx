import { useRef, useState, useEffect, useLayoutEffect } from 'react'
import {
  Bold,
  Italic,
  Underline,
  Strikethrough,
  GripVertical,
  Plus,
  Link2,
  ExternalLink,
  FileDown,
  Image,
  Trash2,
  ArrowUp,
  ArrowDown,
  IndentIncrease,
  IndentDecrease,
  CheckSquare,
  Table2,
  File,
  Code,
  Heading1,
  Heading2,
  Heading3,
  Quote,
  Minus,
  List,
  ListOrdered,
  Type,
  FileText,
  EyeOff,
  Shield,
  ShieldOff,
  Music,
  Mic,
  Square,
  Video,
  FileType,
  Calendar,
  MapPin,
  Columns2,
  Layers,
  RotateCw,
  Crop,
  Maximize2,
  AlignLeft,
  AlignCenter,
  AlignRight,
  Copy,
  ArrowUpDown,
  Search,
  RefreshCw,
  X,
} from 'lucide-react'
import {
  types,
  block,
  normalize,
  uid,
  toggle,
  groupEnd,
  reorder,
  label,
  runsToHtml,
  displayBlockText,
  maskText,
  filterTableRows,
  resolveEmbedForUser,
  fileKind,
  type Kind,
  type Entry,
  type Block,
  type Mark,
  type Run,
  type Asset,
  type AssetState,
} from './model'
import { CloudNote, FileEmbed, FileIcon, MissingAsset, droppedFiles, isMissing, pdfSource, reason } from './file-view'
import { toast } from './toast'

const icons: Record<Kind, typeof Type> = {
  p: Type,
  h1: Heading1,
  h2: Heading2,
  h3: Heading3,
  check: CheckSquare,
  bullet: List,
  number: ListOrdered,
  quote: Quote,
  line: Minus,
  code: Code,
  table: Table2,
  url: Link2,
  link: FileText,
  embed: Layers,
  image: Image,
  audio: Music,
  video: Video,
  pdf: FileType,
  file: File,
  date: Calendar,
  location: MapPin,
  columns: Columns2,
}

function clean(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    const el = document.createElement('span')
    el.textContent = node.textContent
    return el.innerHTML
  }
  const name = node.nodeName.toLowerCase()
  if (name === 'br') return '<br>'
  const body = Array.from(node.childNodes, clean).join('')
  if (name === 'mark') {
    const pid = (node as HTMLElement).getAttribute('data-private')
    if (pid && body) {
      const safe = pid.replace(/[^a-zA-Z0-9_-]/g, '')
      return `<mark data-private="${safe}" title="私密區段，未授權的 Agent 無法讀取">${body}</mark>`
    }
    return body
  }
  return ['b', 'i', 'u', 's', 'strong', 'em', 'strike'].includes(name)
    ? '<' + name + '>' + body + '</' + name + '>'
    : body
}

function domToRuns(node: Node, privateId?: string, marks: Mark[] = []): Run[] {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent || ''
    if (!text) return []
    return [
      {
        text,
        ...(privateId ? { privateId } : {}),
        ...(marks.length ? { marks: [...marks] } : {}),
      },
    ]
  }
  const name = node.nodeName.toLowerCase()
  if (name === 'br') {
    return [
      {
        text: '\n',
        ...(privateId ? { privateId } : {}),
        ...(marks.length ? { marks: [...marks] } : {}),
      },
    ]
  }
  let nextPriv = privateId
  const nextMarks = [...marks]
  if (name === 'mark') {
    const pid = (node as HTMLElement).getAttribute('data-private')
    if (pid) nextPriv = pid
  } else if (name === 'b' || name === 'strong') {
    if (!nextMarks.includes('b')) nextMarks.push('b')
  } else if (name === 'i' || name === 'em') {
    if (!nextMarks.includes('i')) nextMarks.push('i')
  } else if (name === 'u') {
    if (!nextMarks.includes('u')) nextMarks.push('u')
  } else if (name === 's' || name === 'strike') {
    if (!nextMarks.includes('s')) nextMarks.push('s')
  }

  const out: Run[] = []
  for (const child of Array.from(node.childNodes)) {
    for (const r of domToRuns(child, nextPriv, nextMarks)) {
      const prev = out.at(-1)
      if (
        prev &&
        prev.privateId === r.privateId &&
        JSON.stringify(prev.marks || []) === JSON.stringify(r.marks || [])
      ) {
        prev.text += r.text
      } else {
        out.push(r)
      }
    }
  }
  return out
}

function Rich({
  b,
  privacyMode,
  save,
  split,
  remove,
  menu,
  indent,
}: {
  b: Block
  privacyMode: boolean
  save: (p: Partial<Block>) => void
  split: (a: Partial<Block>, z: Partial<Block>) => void
  remove: () => void
  menu: (el: HTMLElement) => void
  indent: (d: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    if (document.activeElement !== el) {
      if (b.html) {
        el.innerHTML = clean(new DOMParser().parseFromString(b.html, 'text/html').body)
      } else if (b.runs?.some((r) => r.privateId || r.marks?.length)) {
        el.innerHTML = clean(new DOMParser().parseFromString(runsToHtml(b.runs), 'text/html').body)
      } else {
        el.textContent = b.text
      }
    }
  }, [b.id, b.text, b.html, b.runs, privacyMode])

  const syncFromEl = (el: HTMLElement) => {
    const runs = domToRuns(el)
    const text = el.innerText.replace(/\n$/, '')
    save({
      html: clean(el),
      text,
      ...(runs.some((r) => r.privateId) ? { runs } : { runs: undefined }),
    })
  }

  return (
    <div
      ref={ref}
      className="rich"
      data-empty={!b.text && b.type === 'p' ? true : undefined}
      role="textbox"
      aria-label={types[b.type]}
      contentEditable
      suppressContentEditableWarning
      spellCheck={false}
      onInput={(e) => syncFromEl(e.currentTarget)}
      onPaste={(e) => {
        if (!e.clipboardData.files.length) {
          e.preventDefault()
          document.execCommand('insertText', false, e.clipboardData.getData('text/plain'))
        }
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        const el = e.currentTarget
        if (e.key === '/' && !b.text) {
          e.preventDefault()
          menu(el)
        }
        if (e.key === 'Tab' && b.type === 'check') {
          e.preventDefault()
          indent(e.shiftKey ? -1 : 1)
        }
        if (e.key === 'Backspace' && !b.text) {
          e.preventDefault()
          remove()
        }
        if (e.key === 'Enter' && !e.shiftKey && (b.type !== 'code' || e.ctrlKey)) {
          e.preventDefault()
          const s = window.getSelection()
          if (!s?.rangeCount) return
          const r = s.getRangeAt(0)
          r.deleteContents()
          r.setEnd(el, el.childNodes.length)
          const rest = document.createElement('div')
          rest.append(r.extractContents())
          const leftRuns = domToRuns(el)
          const rightRuns = domToRuns(rest)
          split(
            {
              text: el.innerText,
              html: clean(el),
              ...(leftRuns.some((x) => x.privateId) ? { runs: leftRuns } : { runs: undefined }),
            },
            {
              text: rest.textContent || '',
              html: clean(rest),
              ...(rightRuns.some((x) => x.privateId) ? { runs: rightRuns } : { runs: undefined }),
            },
          )
        }
      }}
    />
  )
}

function Grid({
  b,
  privacyMode,
  save,
}: {
  b: Block
  privacyMode: boolean
  save: (p: Partial<Block>) => void
}) {
  const cells = b.cells!
  const [filterText, setFilterText] = useState('')
  const [sortCol, setSortCol] = useState<number | null>(b.tableMeta?.sortCol ?? null)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>(b.tableMeta?.sortDir ?? 'asc')
  const [focusedCell, setFocusedCell] = useState<string | null>(null)
  const update = (nextCells: string[][]) => save({ cells: nextCells })

  const dataIndices: number[] = []
  if (filterText.trim()) {
    const tf = filterTableRows(b, filterText, undefined, !privacyMode)
    dataIndices.push(...tf.matchedRows)
  } else {
    for (let r = 1; r < cells.length; r++) dataIndices.push(r)
  }

  if (sortCol !== null && sortCol < (cells[0]?.length || 0)) {
    dataIndices.sort((ia, ib) => {
      const va = privacyMode && b.privateCells?.[`${ia}:${sortCol}`] ? '' : cells[ia][sortCol] || ''
      const vb = privacyMode && b.privateCells?.[`${ib}:${sortCol}`] ? '' : cells[ib][sortCol] || ''
      const na = Number(va)
      const nb = Number(vb)
      const cmp =
        va !== '' && vb !== '' && !Number.isNaN(na) && !Number.isNaN(nb)
          ? na - nb
          : va.localeCompare(vb, 'zh-Hant')
      return sortDir === 'asc' ? cmp : -cmp
    })
  }

  const toggleSort = (col: number) => {
    const nextDir: 'asc' | 'desc' = sortCol === col && sortDir === 'asc' ? 'desc' : 'asc'
    setSortCol(col)
    setSortDir(nextDir)
    save({ tableMeta: { ...(b.tableMeta || {}), sortCol: col, sortDir: nextDir } })
  }

  const toggleCellPrivate = () => {
    if (!focusedCell) return
    const nextPriv = { ...(b.privateCells || {}) }
    if (nextPriv[focusedCell]) delete nextPriv[focusedCell]
    else nextPriv[focusedCell] = 'c_' + uid().slice(0, 8)
    save({ privateCells: Object.keys(nextPriv).length ? nextPriv : undefined })
  }

  const displayRowOrder = cells.length ? [0, ...dataIndices] : []

  return (
    <div className="grid">
      <div className="tableFilterBar">
        <Search className="tinyIcon" />
        <input
          aria-label="篩選表格列"
          placeholder="篩選表格…"
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
        />
        {filterText && (
          <button onClick={() => setFilterText('')} title="清除篩選">
            <X />
          </button>
        )}
        {focusedCell && !privacyMode && (
          <button onClick={toggleCellPrivate} title="切換此格私密標記">
            <Shield />
            {b.privateCells?.[focusedCell] ? '取消格私密' : '設格私密'}
          </button>
        )}
      </div>
      <table>
        <tbody>
          {displayRowOrder.map((r) => {
            const row = cells[r]
            return (
              <tr key={r}>
                {row.map((v, c) => {
                  const cellKey = `${r}:${c}`
                  const isCellPriv = Boolean(b.privateCells?.[cellKey])
                  const masked = privacyMode && isCellPriv
                  return (
                    <td key={c} className={isCellPriv ? 'privateCell' : ''}>
                      <div className="cellWrap">
                        <input
                          aria-label={'第' + (r + 1) + '列第' + (c + 1) + '欄'}
                          value={masked ? maskText(v) : v}
                          readOnly={masked}
                          onFocus={() => setFocusedCell(cellKey)}
                          onChange={(e) => {
                            const copy = structuredClone(cells)
                            copy[r][c] = e.target.value
                            update(copy)
                          }}
                        />
                        {r === 0 && (
                          <button
                            className="sortBtn"
                            title="依此欄排序"
                            onClick={() => toggleSort(c)}
                          >
                            <ArrowUpDown />
                          </button>
                        )}
                      </div>
                    </td>
                  )
                })}
              </tr>
            )
          })}
        </tbody>
      </table>
      <div className="tools">
        <button onClick={() => update([...cells, cells[0].map(() => '')])}>＋ 列</button>
        <button onClick={() => update(cells.map((r) => [...r, '']))}>＋ 欄</button>
        <button disabled={cells.length === 1} onClick={() => update(cells.slice(0, -1))}>
          移除末列
        </button>
        <button
          disabled={cells[0].length === 1}
          onClick={() => update(cells.map((r) => r.slice(0, -1)))}
        >
          移除末欄
        </button>
      </div>
    </div>
  )
}

function ImageFigure({
  b,
  save,
  busy,
}: {
  b: Block
  save: (p: Partial<Block>) => void
  busy: (job: Promise<void>) => void
}) {
  const [lightbox, setLightbox] = useState(false)
  const replacePicker = useRef<HTMLInputElement>(null)
  const meta = b.imageMeta || {}
  const widthPct = meta.width ?? 100
  const rotate = meta.rotate ?? 0
  const align = meta.align || 'left'
  const cropped = Boolean(meta.crop)

  const patchMeta = (p: Partial<NonNullable<Block['imageMeta']>>) =>
    save({ imageMeta: { ...meta, ...p } })

  return (
    <figure className={`imgFigure align-${align} ${meta.sideBySide ? 'sideBySide' : ''}`}>
      <input
        ref={replacePicker}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0]
          e.target.value = ''
          if (!f) return
          busy(
            (async () => {
              const asset = await window.home.addFile(f)
              save({ asset })
            })(),
          )
        }}
      />
      {b.private && (
        <span className="privateBadge" title="未授權的 Agent 無法存取此圖片">
          <Shield />
          私密圖片
        </span>
      )}
      <div className={`imgFrame ${cropped ? 'cropped' : ''}`} style={{ width: `${widthPct}%` }}>
        <img
          draggable={false}
          src={'ehome-asset://' + b.asset!.hash + '/original'}
          alt={meta.caption || b.asset!.name}
          style={{ transform: rotate ? `rotate(${rotate}deg)` : undefined }}
          onClick={() => setLightbox(true)}
        />
      </div>
      <div className="imgControls">
        <button
          title="旋轉 90°"
          onClick={() => patchMeta({ rotate: (((rotate + 90) % 360) as 0 | 90 | 180 | 270) })}
        >
          <RotateCw />
        </button>
        <button
          title={cropped ? '取消裁切' : '裁切 16:9'}
          className={cropped ? 'active' : ''}
          onClick={() =>
            patchMeta({ crop: cropped ? undefined : { x: 0, y: 15, w: 100, h: 70 } })
          }
        >
          <Crop />
        </button>
        <button
          title="調整縮放比例"
          onClick={() => {
            const steps = [100, 75, 50, 35]
            const next = steps[(steps.indexOf(widthPct) + 1) % steps.length]
            patchMeta({ width: next })
          }}
        >
          {widthPct}%
        </button>
        <button
          title="置左對齊"
          className={align === 'left' ? 'active' : ''}
          onClick={() => patchMeta({ align: 'left' })}
        >
          <AlignLeft />
        </button>
        <button
          title="置中對齊"
          className={align === 'center' ? 'active' : ''}
          onClick={() => patchMeta({ align: 'center' })}
        >
          <AlignCenter />
        </button>
        <button
          title="置右對齊"
          className={align === 'right' ? 'active' : ''}
          onClick={() => patchMeta({ align: 'right' })}
        >
          <AlignRight />
        </button>
        <button
          title="並排顯示"
          className={meta.sideBySide ? 'active' : ''}
          onClick={() => patchMeta({ sideBySide: !meta.sideBySide })}
        >
          <Columns2 />
        </button>
        <button title="放大檢視" onClick={() => setLightbox(true)}>
          <Maximize2 />
        </button>
        <button title="替換圖片" onClick={() => replacePicker.current?.click()}>
          <RefreshCw />
        </button>
        <button title="另存原始檔" onClick={() => busy(window.home.download(b.asset!))}>
          <FileDown />
          {b.asset!.name}
        </button>
      </div>
      <input
        className="captionInput"
        placeholder="新增圖片說明…"
        value={meta.caption || ''}
        onChange={(e) => patchMeta({ caption: e.target.value })}
      />
      {lightbox && (
        <div className="overlay" onClick={() => setLightbox(false)}>
          <div className="lightbox" onClick={(e) => e.stopPropagation()}>
            <button className="lightboxClose" onClick={() => setLightbox(false)}>
              <X />
            </button>
            <img
              src={'ehome-asset://' + b.asset!.hash + '/original'}
              alt={meta.caption || b.asset!.name}
              style={{ transform: rotate ? `rotate(${rotate}deg)` : undefined }}
            />
            {meta.caption && <p>{meta.caption}</p>}
          </div>
        </div>
      )}
    </figure>
  )
}

function AudioBlock({
  b,
  save,
  busy,
}: {
  b: Block
  save: (p: Partial<Block>) => void
  busy: (job: Promise<void>) => void
}) {
  const [recording, setRecording] = useState(false)
  const [recError, setRecError] = useState('')
  const mediaRecRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])

  const startRec = async () => {
    setRecError('')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const rec = new MediaRecorder(stream)
      chunksRef.current = []
      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data)
      }
      rec.onstop = () => {
        stream.getTracks().forEach((t) => t.stop())
        const blob = new Blob(chunksRef.current, { type: 'audio/webm' })
        busy(
          (async () => {
            const bytes = new Uint8Array(await blob.arrayBuffer())
            const name = `voice-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.webm`
            const asset = await window.home.add(name, bytes)
            save({ asset })
          })(),
        )
      }
      mediaRecRef.current = rec
      rec.start()
      setRecording(true)
    } catch {
      setRecError('無法存取麥克風，請檢查系統權限或改由檔案插入音訊。')
    }
  }

  const stopRec = () => {
    mediaRecRef.current?.stop()
    mediaRecRef.current = null
    setRecording(false)
  }

  return (
    <div className="mediaCard">
      {b.private && (
        <span className="privateBadge">
          <Shield />
          私密音訊
        </span>
      )}
      {b.asset ? (
        <>
          <audio controls src={'ehome-asset://' + b.asset.hash + '/original'} />
          <div className="syncToolbar">
            <button onClick={() => busy(window.home.download(b.asset!))}>
              <FileDown />
              {b.asset.name}
            </button>
            <button onClick={recording ? stopRec : startRec}>
              {recording ? <Square /> : <Mic />}
              {recording ? '停止錄音' : '重新錄音'}
            </button>
          </div>
        </>
      ) : (
        <div className="syncToolbar">
          <button className={recording ? 'danger' : 'primary'} onClick={recording ? stopRec : startRec}>
            {recording ? <Square /> : <Mic />}
            {recording ? '停止錄音並儲存' : '開始錄音'}
          </button>
          <small>錄音會自動存入本機去重附件庫</small>
        </div>
      )}
      {recError && <small className="dangerText">{recError}</small>}
      <input
        className="captionInput"
        placeholder="逐字稿 / 音訊備註（沿用此區塊私密權限）…"
        value={b.transcript || ''}
        onChange={(e) => save({ transcript: e.target.value })}
      />
    </div>
  )
}

type Props = {
  note: Entry
  items: Entry[]
  hide: boolean
  privacyMode: boolean
  fixedToolbar?: boolean
  assetStates?: Record<string, AssetState>
  onDownloadAsset?: (hash: string) => Promise<void>
  onRestore?: (id: string) => void
  onSaveAsFile?: (asset: Asset, isPrivate: boolean) => void
  update: (id: string, blocks: Block[]) => void
  go: (id: string) => void
  busy: (job: Promise<void>) => void
}

type Menu = { x: number; y: number; id: string; action: 'insert' | 'edit' | 'link' | 'embed' }

export function Editor({
  note,
  items,
  hide,
  privacyMode,
  fixedToolbar = false,
  assetStates = {},
  onDownloadAsset,
  onRestore,
  onSaveAsFile,
  update,
  go,
  busy,
}: Props) {
  const bs = note.blocks
  const current = useRef(bs)
  current.current = bs
  const [menu, setMenu] = useState<Menu | null>(null),
    [format, setFormat] = useState<{ x: number; y: number; blockId: string; isPrivate: boolean } | null>(null)
  const picker = useRef<HTMLInputElement>(null),
    anchor = useRef(''),
    drag = useRef(''),
    root = useRef<HTMLDivElement>(null)
  const [drop, setDrop] = useState(''),
    [filter, setFilter] = useState('')

  function dismiss() {
    setMenu(null)
    setFormat(null)
  }

  useEffect(() => {
    if (privacyMode) dismiss()
  }, [privacyMode])

  useEffect(() => {
    const outside = (e: Event) => {
      if (!(e.target as Element).closest?.('.float')) dismiss()
    }
    const esc = (e: KeyboardEvent) => {
      if (e.isComposing) return
      if (e.key === 'Escape') {
        dismiss()
        return
      }
      const current = (e.target as Element).closest('.options')
      if (!current || !['ArrowUp', 'ArrowDown'].includes(e.key)) return
      const choices = [...current.querySelectorAll<HTMLElement>('input,button:not(:disabled)')]
      const index = choices.indexOf(e.target as HTMLElement)
      if (index < 0) return
      e.preventDefault()
      choices[(index + choices.length + (e.key === 'ArrowDown' ? 1 : -1)) % choices.length]?.focus()
    }
    const scroll = () => setFormat(null)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', esc)
    document.addEventListener('scroll', scroll, true)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', esc)
      document.removeEventListener('scroll', scroll, true)
    }
  }, [])

  function set(next: Block[]) {
    current.current = normalize(next)
    update(note.id, current.current)
  }

  function patch(id: string, p: Partial<Block>) {
    set(current.current.map((b) => (b.id === id ? { ...b, ...p, revision: uid() } : b)))
  }

  function open(el: HTMLElement, id: string, action: Menu['action']) {
    const rect = el.getBoundingClientRect()
    setFilter('')
    setMenu({
      x: Math.min(rect.left, innerWidth - 232),
      y: Math.min(rect.bottom + 3, innerHeight - 366),
      id,
      action,
    })
  }

  const pending = useRef<{ id: string; last: boolean } | null>(null)
  function focus(id: string, last = false) {
    pending.current = { id, last }
  }

  useLayoutEffect(() => {
    if (!pending.current) return
    const { id, last } = pending.current
    pending.current = null
    const row = root.current?.querySelector<HTMLElement>('#' + CSS.escape('b' + id))
    const el = row?.querySelector<HTMLElement>('.rich,input:not([type=checkbox])')
    row?.scrollIntoView({ block: 'nearest' })
    el?.focus()
    if (el?.isContentEditable) {
      const r = document.createRange()
      r.selectNodeContents(el)
      r.collapse(!last)
      const sel = getSelection()
      sel?.removeAllRanges()
      sel?.addRange(r)
    }
  })

  function insert(id: string, add: Block[], replace = false) {
    const next = current.current.slice(),
      i = next.findIndex((b) => b.id === id)
    const reuse = replace && i >= 0 && next[i].type === 'p' && !next[i].text
    next.splice(i < 0 ? next.length : i + (reuse ? 0 : 1), reuse ? 1 : 0, ...add)
    set(next)
    dismiss()
    focus(add[0].id)
  }

  const pickKind = useRef<Kind | undefined>(undefined)

  function attach(files: File[], id: string, forcedKind?: Kind) {
    if (!files.length) return
    busy(
      (async () => {
        const blocks: Block[] = []
        const failed: string[] = []
        for (const file of files) {
          try {
            const asset = await window.home.addFile(file)
            const kind = fileKind(asset)
            blocks.push({ ...block(forcedKind || kind), asset })
          } catch (err) {
            failed.push(`${file.name}: ${reason(err)}`)
          }
        }
        if (blocks.length) insert(id, blocks, true)
        if (failed.length) toast.error('部分附件無法加入。' + failed.join('；'))
      })(),
    )
  }

  function choose(k: Kind, id: string) {
    if (k === 'link' || k === 'embed') {
      setMenu((m) => m && { ...m, action: k })
      setFilter('')
      return
    }
    dismiss()
    if (k === 'file' || k === 'image' || k === 'video' || k === 'pdf') {
      anchor.current = id
      pickKind.current = k
      picker.current!.accept =
        k === 'image'
          ? 'image/*'
          : k === 'video'
            ? 'video/*'
            : k === 'pdf'
              ? 'application/pdf,.pdf'
              : ''
      picker.current!.click()
      return
    }
    insert(id, [block(k)], true)
  }

  function remove(i: number) {
    const next = bs.slice()
    next.splice(i, groupEnd(bs, i) - i)
    if (!next.length) next.push(block())
    set(next)
    dismiss()
    focus(next[Math.max(0, i - 1)].id, true)
  }

  function indent(i: number, delta: number) {
    const b = bs[i],
      end = groupEnd(bs, i)
    if (
      (delta > 0 && (!i || bs[i - 1].type !== 'check' || bs[i - 1].depth < b.depth)) ||
      (delta < 0 && b.depth === 0)
    )
      return
    set(
      bs.map((x, j) => (j >= i && j < end ? { ...x, depth: x.depth + delta, revision: uid() } : x)),
    )
    dismiss()
    focus(b.id, true)
  }

  function selected() {
    if (privacyMode) return
    const s = getSelection()
    if (!s?.rangeCount || s.isCollapsed) return
    const r = s.getRangeAt(0),
      rect = r.getBoundingClientRect()
    if (!root.current?.contains(r.commonAncestorContainer)) return
    const containerEl =
      r.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
        ? (r.commonAncestorContainer as Element)
        : r.commonAncestorContainer.parentElement
    const richEl = containerEl?.closest<HTMLElement>('[data-block]')
    const blockId = richEl?.dataset.block || ''
    if (!blockId) return
    const insideMark = Boolean(containerEl?.closest('mark[data-private]'))
    setFormat({
      x: Math.min(innerWidth - 230, Math.max(6, rect.left)),
      y: Math.max(6, rect.top - 46),
      blockId,
      isPrivate: insideMark,
    })
  }

  function toggleInlinePrivate() {
    if (!format) return
    const s = getSelection()
    if (!s?.rangeCount || s.isCollapsed) return
    const r = s.getRangeAt(0)
    const row = root.current?.querySelector<HTMLElement>('#' + CSS.escape('b' + format.blockId))
    const rich = row?.querySelector<HTMLElement>('.rich')
    if (!rich || !rich.contains(r.commonAncestorContainer)) return

    const containerEl =
      r.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
        ? (r.commonAncestorContainer as Element)
        : r.commonAncestorContainer.parentElement
    const existingMark = containerEl?.closest('mark[data-private]')

    if (existingMark && rich.contains(existingMark)) {
      // Unwrap private mark
      const parent = existingMark.parentNode!
      while (existingMark.firstChild) parent.insertBefore(existingMark.firstChild, existingMark)
      parent.removeChild(existingMark)
    } else {
      const frag = r.extractContents()
      const mark = document.createElement('mark')
      mark.setAttribute('data-private', 's_' + uid().slice(0, 8))
      mark.setAttribute('title', '私密區段，未授權的 Agent 無法讀取')
      mark.appendChild(frag)
      r.insertNode(mark)
    }
    s.removeAllRanges()
    const runs = domToRuns(rich)
    patch(format.blockId, {
      html: clean(rich),
      text: rich.innerText.replace(/\n$/, ''),
      ...(runs.some((x) => x.privateId) ? { runs } : { runs: undefined }),
    })
    setFormat(null)
  }

  const mi = bs.findIndex((b) => b.id === menu?.id)
  const available = (Object.keys(types) as Kind[]).filter(
    (k) => types[k].includes(filter) || k.includes(filter.toLowerCase()),
  )
  const links = items.filter(
    (x) => !x.folder && !x.deletedAt && x.id !== note.id && label(x, privacyMode).includes(filter),
  )
  function link(id: string) {
    const kind: Kind = menu?.action === 'embed' ? 'embed' : 'link'
    insert(menu!.id, [reference(kind, id)], true)
  }
  function reference(kind: Kind, id: string): Block {
    const isFile = Boolean(items.find((x) => x.id === id)?.file)
    return { ...block(kind), target: id, ...(kind === 'embed' && isFile ? { targetFile: true } : {}) }
  }
  let number = 0

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (!e.clipboardData?.files.length || !(e.target as Element).matches('.title,body')) return
      if (document.querySelector('.templateEditor')) return
      e.preventDefault()
      attach([...e.clipboardData.files], bs.at(-1)?.id || '')
    }
    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
  })

  return (
    <div
      ref={root}
      className={'blocks' + (privacyMode ? ' privacy-mode' : '')}
      onMouseUp={() => setTimeout(selected, 0)}
      onKeyUp={(e) => {
        if (e.shiftKey) selected()
      }}
      onPaste={(e) => {
        if (e.clipboardData.files.length) {
          e.preventDefault()
          attach(
            [...e.clipboardData.files],
            (e.target as Element).closest<HTMLElement>('[data-block]')?.dataset.block || '',
          )
        }
      }}
      onDragOver={(e) => {
        e.preventDefault()
        setDrop((e.target as Element).closest<HTMLElement>('[data-block]')?.dataset.block || 'end')
      }}
      onDragEnd={() => {
        drag.current = ''
        setDrop('')
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrop('')
      }}
      onDrop={(e) => {
        e.preventDefault()
        const i = bs.findIndex((x) => x.id === drag.current),
          j = bs.findIndex((x) => x.id === drop)
        const fileId = e.dataTransfer.getData('application/x-ehome-file')
        const { files, folders } = droppedFiles(e.dataTransfer)
        if (i >= 0) set(reorder(bs, i, j === -1 ? bs.length : j))
        else if (fileId) insert(drop, [reference('embed', fileId)], true)
        else {
          if (folders.length) toast.error(`無法加入資料夾: ${folders.join('、')}`)
          attach(files, drop)
        }
        drag.current = ''
        setDrop('')
      }}
    >
      <input
        type="file"
        multiple
        hidden
        ref={picker}
        onChange={(e) => {
          attach([...(e.target.files || [])], anchor.current, pickKind.current)
          pickKind.current = undefined
          e.target.value = ''
        }}
      />
      {fixedToolbar && !privacyMode && (
        <div className="fixedToolbar" onMouseDown={(e) => e.preventDefault()}>
          {[Bold, Italic, Underline, Strikethrough].map((Icon, idx) => (
            <button
              key={idx}
              title={['粗體', '斜體', '底線', '刪除線'][idx]}
              onClick={() =>
                document.execCommand(['bold', 'italic', 'underline', 'strikeThrough'][idx])
              }
            >
              <Icon />
            </button>
          ))}
          <span className="sep" />
          <button
            title="插入勾選框"
            onClick={() => insert(bs.at(-1)?.id || '', [block('check')])}
          >
            <CheckSquare />
          </button>
          <button
            title="插入表格"
            onClick={() => insert(bs.at(-1)?.id || '', [block('table')])}
          >
            <Table2 />
          </button>
          <button
            title="插入錄音 / 音訊"
            onClick={() => insert(bs.at(-1)?.id || '', [block('audio')])}
          >
            <Mic />
          </button>
          <button
            title="插入多欄"
            onClick={() => insert(bs.at(-1)?.id || '', [block('columns')])}
          >
            <Columns2 />
          </button>
          <button
            title="插入日期標記"
            onClick={() => insert(bs.at(-1)?.id || '', [block('date')])}
          >
            <Calendar />
          </button>
          <button
            title="插入地點"
            onClick={() => insert(bs.at(-1)?.id || '', [block('location')])}
          >
            <MapPin />
          </button>
        </div>
      )}
      {bs.map((b, i) => {
        number = b.type === 'number' ? number + 1 : 0
        if (hide && b.type === 'check' && b.checked) return null
        const target = items.find((n) => n.id === b.target && !n.deletedAt)
        const save = (p: Partial<Block>) => patch(b.id, p)
        const maskedWhole = Boolean(privacyMode && (b.private || note.private))
        return (
          <div
            key={b.id}
            data-block={b.id}
            id={'b' + b.id}
            className={
              'block ' +
              b.type +
              (drop === b.id ? ' over' : '') +
              (b.checked ? ' done' : '') +
              (b.private ? ' privateBlock' : '')
            }
            style={{ marginLeft: Math.min(b.depth * 23, 290) }}
          >
            <div className="grips">
              <button title="在下方新增" onClick={(e) => open(e.currentTarget, b.id, 'insert')}>
                <Plus />
              </button>
              <button
                title="區塊操作，拖曳排序"
                draggable
                onDragStart={(e) => {
                  drag.current = b.id
                  e.dataTransfer.setData('text/plain', b.id)
                }}
                onClick={(e) => open(e.currentTarget, b.id, 'edit')}
              >
                <GripVertical />
              </button>
            </div>
            {maskedWhole ? (
              <div className="privateMask" aria-label="私密內容已遮蔽">
                <EyeOff />
                <span>
                  {b.type === 'image'
                    ? '私密圖片已遮蔽'
                    : b.type === 'file'
                      ? '私密附件已遮蔽'
                      : '私密區塊已遮蔽'}
                </span>
              </div>
            ) : (
              <>
                {b.type === 'check' && (
                  <input
                    type="checkbox"
                    aria-label="切換勾選"
                    checked={!!b.checked}
                    ref={(el) => {
                      if (el)
                        el.indeterminate =
                          !b.checked && bs.slice(i + 1, groupEnd(bs, i)).some((x) => x.checked)
                    }}
                    onChange={() => set(toggle(bs, i))}
                  />
                )}
                {b.type === 'bullet' && <span>•</span>}
                {b.type === 'number' && <span>{number}.</span>}
                {b.type === 'link' ? (
                  <button
                    className="reference"
                    disabled={!target}
                    onClick={() => target && go(target.id)}
                  >
                    <Link2 />
                    {target ? label(target, privacyMode) : '來源已刪除'}
                  </button>
                ) : b.type === 'embed' ? (
                  (() => {
                    const resolved = resolveEmbedForUser(items, b.target, b.targetBlockId)
                    if (resolved.status === 'trashed') {
                      return (
                        <div className="embedCard deleted" aria-label="檔案在垃圾桶">
                          <Trash2 />
                          <span>檔案在垃圾桶</span>
                          {onRestore && (
                            <button onClick={() => onRestore(resolved.sourceNote.id)}>還原</button>
                          )}
                        </div>
                      )
                    }
                    if (resolved.status === 'deleted') {
                      return (
                        <div className="embedCard deleted" aria-label="嵌入來源已刪除">
                          <Layers />
                          <span>{b.targetFile ? '檔案已刪除' : '來源已刪除（不顯示舊內容）'}</span>
                        </div>
                      )
                    }
                    const srcNote = resolved.sourceNote
                    if (srcNote.file) {
                      return (
                        <FileEmbed
                          n={srcNote}
                          title={label(srcNote, privacyMode)}
                          masked={Boolean(privacyMode && srcNote.private)}
                          state={assetStates[srcNote.file.hash]}
                          busy={busy}
                          onOpen={() => go(srcNote.id)}
                          onDownload={onDownloadAsset}
                        />
                      )
                    }
                    const copyAsIndependent = () => {
                      const cloned = resolved.blocks.map((sb) => ({
                        ...structuredClone(sb),
                        id: uid(),
                        revision: uid(),
                      }))
                      const next = bs.slice()
                      next.splice(i, 1, ...cloned)
                      set(next)
                    }
                    return (
                      <div className="embedCard" aria-label="同步嵌入">
                        <div className="embedHead">
                          <strong>
                            <Layers className="tinyIcon" />
                            {label(srcNote, privacyMode)}
                          </strong>
                          <div className="embedActions">
                            <button onClick={() => go(srcNote.id)} title="前往來源編輯">
                              <ExternalLink />
                              編輯來源
                            </button>
                            <button onClick={copyAsIndependent} title="複製為獨立副本（不再隨來源變動）">
                              <Copy />
                              轉獨立副本
                            </button>
                          </div>
                        </div>
                        <div className="embedBody">
                          {privacyMode && srcNote.private ? (
                            <small>私密來源已遮蔽</small>
                          ) : (
                            resolved.blocks.slice(0, 6).map((sb) => (
                              <p key={sb.id}>
                                {displayBlockText(sb, privacyMode) ||
                                  sb.asset?.name ||
                                  sb.dateValue ||
                                  sb.location?.name ||
                                  ''}
                              </p>
                            ))
                          )}
                        </div>
                      </div>
                    )
                  })()
                ) : b.type === 'table' ? (
                  <Grid b={b} privacyMode={privacyMode} save={save} />
                ) : b.type === 'date' ? (
                  <div className="inlineFieldCard">
                    <Calendar className="tinyIcon" />
                    <input
                      type="date"
                      aria-label="日期"
                      value={b.dateValue || ''}
                      onChange={(e) => save({ dateValue: e.target.value })}
                    />
                    <input
                      placeholder="日期附註…"
                      value={b.text}
                      onChange={(e) => save({ text: e.target.value })}
                    />
                  </div>
                ) : b.type === 'location' ? (
                  <div className="inlineFieldCard">
                    <MapPin className="tinyIcon" />
                    <input
                      placeholder="地點名稱"
                      value={b.location?.name || ''}
                      onChange={(e) =>
                        save({
                          text: e.target.value,
                          location: { ...(b.location || { name: '' }), name: e.target.value },
                        })
                      }
                    />
                    <input
                      placeholder="地址或備註"
                      value={b.location?.address || ''}
                      onChange={(e) =>
                        save({
                          location: { ...(b.location || { name: '' }), address: e.target.value },
                        })
                      }
                    />
                    {b.location?.url && (
                      <button
                        title="開啟地圖"
                        onClick={() => busy(window.home.open(b.location!.url!))}
                      >
                        <ExternalLink />
                      </button>
                    )}
                  </div>
                ) : b.type === 'columns' ? (
                  <div className="columnsBlock">
                    <div
                      className="columnsGrid"
                      style={{
                        gridTemplateColumns: `repeat(${Math.max(2, b.columns?.length || 2)}, minmax(0, 1fr))`,
                      }}
                    >
                      {(b.columns || [[block('p', '')], [block('p', '')]]).map((col, ci) => (
                        <div className="columnCell" key={ci}>
                          {col.map((sub, si) => (
                            <textarea
                              key={sub.id}
                              rows={2}
                              placeholder={`第 ${ci + 1} 欄內容…`}
                              value={sub.text}
                              onChange={(e) => {
                                const cols = structuredClone(
                                  b.columns || [[block('p', '')], [block('p', '')]],
                                )
                                cols[ci][si] = {
                                  ...cols[ci][si],
                                  text: e.target.value,
                                  revision: uid(),
                                }
                                save({ columns: cols })
                              }}
                            />
                          ))}
                        </div>
                      ))}
                    </div>
                    <div className="tools">
                      <button
                        disabled={(b.columns?.length || 2) >= 3}
                        onClick={() =>
                          save({ columns: [...(b.columns || []), [block('p', '')]] })
                        }
                      >
                        ＋ 欄
                      </button>
                      <button
                        disabled={(b.columns?.length || 2) <= 2}
                        onClick={() => save({ columns: (b.columns || []).slice(0, -1) })}
                      >
                        移除末欄
                      </button>
                    </div>
                  </div>
                ) : b.type === 'audio' ? (
                  b.asset && isMissing(assetStates[b.asset.hash]) ? (
                    <MissingAsset
                      name={b.asset.name}
                      state={assetStates[b.asset.hash]}
                      onDownload={onDownloadAsset && (() => busy(onDownloadAsset(b.asset!.hash)))}
                    />
                  ) : (
                    <AudioBlock b={b} save={save} busy={busy} />
                  )
                ) : b.type === 'line' ? (
                  <hr />
                ) : b.asset ? (
                  isMissing(assetStates[b.asset.hash]) ? (
                    <MissingAsset
                      name={b.asset.name}
                      state={assetStates[b.asset.hash]}
                      onDownload={onDownloadAsset && (() => busy(onDownloadAsset(b.asset!.hash)))}
                    />
                  ) : b.type === 'image' ? (
                    <ImageFigure b={b} save={save} busy={busy} />
                  ) : b.type === 'video' ? (
                    <div className="mediaCard">
                      {b.private && (
                        <span className="privateBadge">
                          <Shield />
                          私密影片
                        </span>
                      )}
                      <video controls src={'ehome-asset://' + b.asset.hash + '/original'} />
                      <button onClick={() => busy(window.home.download(b.asset!))}>
                        <FileDown />
                        {b.asset.name}
                      </button>
                    </div>
                  ) : b.type === 'pdf' ? (
                    <div className="mediaCard">
                      {b.private && (
                        <span className="privateBadge">
                          <Shield />
                          私密 PDF
                        </span>
                      )}
                      <iframe
                        className="pdfPreview"
                        title={b.asset.name}
                        src={pdfSource(b.asset, b.asset.name)}
                      />
                      <button onClick={() => busy(window.home.download(b.asset!))}>
                        <FileDown />
                        {b.asset.name}
                      </button>
                    </div>
                  ) : (
                    <figure>
                      {b.private && (
                        <span className="privateBadge" title="未授權的 Agent 無法存取此附件">
                          <Shield />
                          私密附件
                        </span>
                      )}
                      <button title="另存原始檔" onClick={() => busy(window.home.download(b.asset!))}>
                        <FileDown />
                        {b.asset.name}
                      </button>
                    </figure>
                  )
                ) : (
                  <>
                    <Rich
                      b={b}
                      privacyMode={privacyMode}
                      save={save}
                      menu={(el) => open(el, b.id, 'insert')}
                      indent={(d) => indent(i, d)}
                      remove={() => {
                        if (b.type !== 'p') save({ type: 'p', checked: false, depth: 0 })
                        else if (bs.length > 1) remove(i)
                      }}
                      split={(left, right) => {
                        if (!b.text && ['check', 'bullet', 'number'].includes(b.type)) {
                          save({ type: 'p', depth: 0, checked: false })
                          return
                        }
                        const n = {
                          ...block(['check', 'bullet', 'number'].includes(b.type) ? b.type : 'p'),
                          depth: b.depth,
                          ...right,
                        }
                        const next = bs.slice()
                        next.splice(i, 1, { ...b, ...left, revision: uid() }, n)
                        set(next)
                        focus(n.id)
                      }}
                    />
                    {b.type === 'url' && (
                      <button
                        title="在瀏覽器開啟"
                        disabled={!/^https?:\/\//i.test(b.text)}
                        onClick={() => busy(window.home.open(b.text))}
                      >
                        <ExternalLink />
                      </button>
                    )}
                  </>
                )}
                {b.asset && <CloudNote state={assetStates[b.asset.hash]} />}
              </>
            )}
          </div>
        )
      })}
      <button
        className={'addBlock ' + (drop === 'end' ? 'over' : '')}
        onClick={(e) => open(e.currentTarget, '', 'insert')}
      >
        <Plus />
        新增區塊
      </button>
      {format && !privacyMode && (
        <div
          className="float formatting"
          style={{ left: format.x, top: format.y }}
          onMouseDown={(e) => e.preventDefault()}
        >
          {[Bold, Italic, Underline, Strikethrough].map((Icon, i) => (
            <button
              key={i}
              title={['粗體', '斜體', '底線', '刪除線'][i]}
              onClick={() =>
                document.execCommand(['bold', 'italic', 'underline', 'strikeThrough'][i])
              }
            >
              <Icon />
            </button>
          ))}
          <span className="sep" />
          <button
            className={format.isPrivate ? 'active' : ''}
            title={format.isPrivate ? '解除私密標記' : '設為私密區段'}
            onClick={toggleInlinePrivate}
          >
            {format.isPrivate ? <ShieldOff /> : <Shield />}
            <span>{format.isPrivate ? '解除私密' : '設為私密'}</span>
          </button>
        </div>
      )}
      {menu && (
        <div className="float options" style={{ left: menu.x, top: menu.y }}>
          {menu.action === 'edit' && mi >= 0 ? (
            <>
              <button
                disabled={!mi}
                onClick={() => {
                  set(reorder(bs, mi, mi - 1))
                  dismiss()
                }}
              >
                <ArrowUp />
                上移
              </button>
              <button
                disabled={groupEnd(bs, mi) === bs.length}
                onClick={() => {
                  const end = groupEnd(bs, mi)
                  set(reorder(bs, mi, groupEnd(bs, end)))
                  dismiss()
                }}
              >
                <ArrowDown />
                下移
              </button>
              {bs[mi].type === 'check' && (
                <>
                  <button onClick={() => indent(mi, 1)}>
                    <IndentIncrease />
                    增加縮排
                  </button>
                  <button onClick={() => indent(mi, -1)}>
                    <IndentDecrease />
                    減少縮排
                  </button>
                </>
              )}
              <button
                onClick={() => {
                  patch(bs[mi].id, { private: !bs[mi].private })
                  dismiss()
                }}
              >
                {bs[mi].private ? <ShieldOff /> : <Shield />}
                {bs[mi].private ? '取消區塊私密' : '將區塊設為私密'}
              </button>
              {bs[mi].asset && onSaveAsFile && (
                <button
                  onClick={() => {
                    onSaveAsFile(bs[mi].asset!, Boolean(bs[mi].private))
                    dismiss()
                  }}
                >
                  <File />
                  另存為檔案
                </button>
              )}
              <button className="danger" onClick={() => remove(mi)}>
                <Trash2 />
                刪除區塊
              </button>
            </>
          ) : (
            <>
              <input
                autoFocus
                placeholder={
                  menu.action === 'link'
                    ? '搜尋連結項目'
                    : menu.action === 'embed'
                      ? '搜尋要嵌入的筆記或檔案'
                      : '搜尋區塊'
                }
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Enter') {
                    if (menu.action === 'link' || menu.action === 'embed') {
                      if (links[0]) link(links[0].id)
                    } else if (available[0]) choose(available[0], menu.id)
                  }
                }}
              />
              {menu.action === 'link' || menu.action === 'embed' ? (
                links.length ? (
                  links.map((n) => (
                    <button key={n.id} onClick={() => link(n.id)}>
                      {n.file ? <FileIcon asset={n.file} /> : menu.action === 'embed' ? <Layers /> : <FileText />}
                      {label(n, privacyMode)}
                    </button>
                  ))
                ) : (
                  <small>沒有其他符合的項目</small>
                )
              ) : (
                available.map((k) => {
                  const Icon = icons[k]
                  return (
                    <button key={k} onClick={() => choose(k, menu.id)}>
                      <Icon />
                      {types[k]}
                    </button>
                  )
                })
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
