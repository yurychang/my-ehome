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
  type Kind,
  type Entry,
  type Block,
  type Mark,
  type Run,
} from './model'

const icons = {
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
  file: File,
  image: Image,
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
      role="textbox"
      aria-label={types[b.type]}
      data-hint={
        b.type === 'url'
          ? 'https://'
          : b.type === 'p'
            ? '開始書寫，或輸入 / 選擇區塊'
            : types[b.type]
      }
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

function Grid({ b, save }: { b: Block; save: (p: Partial<Block>) => void }) {
  const cells = b.cells!
  const update = (cells: string[][]) => save({ cells })
  return (
    <div className="grid">
      <table>
        <tbody>
          {cells.map((row, r) => (
            <tr key={r}>
              {row.map((v, c) => (
                <td key={c}>
                  <input
                    aria-label={'第' + (r + 1) + '列第' + (c + 1) + '欄'}
                    value={v}
                    onChange={(e) => {
                      const copy = structuredClone(cells)
                      copy[r][c] = e.target.value
                      update(copy)
                    }}
                  />
                </td>
              ))}
            </tr>
          ))}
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

type Props = {
  note: Entry
  items: Entry[]
  hide: boolean
  privacyMode: boolean
  missingAssets?: string[]
  onDownloadAsset?: (hash: string) => Promise<void>
  update: (id: string, blocks: Block[]) => void
  go: (id: string) => void
  busy: (job: Promise<void>) => void
}

type Menu = { x: number; y: number; id: string; action: 'insert' | 'edit' | 'link' }

export function Editor({
  note,
  items,
  hide,
  privacyMode,
  missingAssets = [],
  onDownloadAsset,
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
    const row = document.getElementById('b' + id)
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

  function attach(files: File[], id: string) {
    if (!files.length) return
    busy(
      (async () => {
        const blocks = await Promise.all(
          files.map(async (file) => {
            const asset = await window.home.add(file.name, new Uint8Array(await file.arrayBuffer()))
            return { ...block(asset.mime.startsWith('image/') ? 'image' : 'file'), asset }
          }),
        )
        insert(id, blocks, true)
      })(),
    )
  }

  function choose(k: Kind, id: string) {
    if (k === 'link') {
      setMenu((m) => m && { ...m, action: 'link' })
      setFilter('')
      return
    }
    dismiss()
    if (k === 'file' || k === 'image') {
      anchor.current = id
      picker.current!.accept = k === 'image' ? 'image/*' : ''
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
    const row = document.getElementById('b' + format.blockId)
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
    insert(menu!.id, [{ ...block('link'), target: id }], true)
  }
  let number = 0

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (!e.clipboardData?.files.length || !(e.target as Element).matches('.title,body')) return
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
        if (i >= 0) set(reorder(bs, i, j === -1 ? bs.length : j))
        else attach([...e.dataTransfer.files], drop)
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
          attach([...(e.target.files || [])], anchor.current)
          e.target.value = ''
        }}
      />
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
                    {target ? label(target, privacyMode) : '來源筆記已刪除'}
                  </button>
                ) : b.type === 'table' ? (
                  <Grid b={b} save={save} />
                ) : b.type === 'line' ? (
                  <hr />
                ) : b.asset ? (
                  <figure>
                    {b.private && (
                      <span className="privateBadge" title="未授權的 Agent 無法存取此附件">
                        <Shield />
                        私密{b.type === 'image' ? '圖片' : '附件'}
                      </span>
                    )}
                    {missingAssets.includes(b.asset.hash) ? (
                      <div className="privateMask" aria-label="附件待下載">
                        <FileDown />
                        <span>{b.asset.name} — 待下載（離線缺少原檔）</span>
                        {onDownloadAsset && (
                          <button onClick={() => busy(onDownloadAsset(b.asset!.hash))}>
                            立即下載
                          </button>
                        )}
                      </div>
                    ) : (
                      <>
                        {b.type === 'image' && (
                          <img
                            draggable={false}
                            src={'ehome-asset://' + b.asset.hash + '/original'}
                            alt={b.asset.name}
                          />
                        )}
                        <button title="另存原始檔" onClick={() => busy(window.home.download(b.asset!))}>
                          <FileDown />
                          {b.asset.name}
                        </button>
                      </>
                    )}
                  </figure>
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
              <button className="danger" onClick={() => remove(mi)}>
                <Trash2 />
                刪除區塊
              </button>
            </>
          ) : (
            <>
              <input
                autoFocus
                placeholder={menu.action === 'link' ? '搜尋筆記' : '搜尋區塊'}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Enter') {
                    if (menu.action === 'link') {
                      if (links[0]) link(links[0].id)
                    } else if (available[0]) choose(available[0], menu.id)
                  }
                }}
              />
              {menu.action === 'link' ? (
                links.length ? (
                  links.map((n) => (
                    <button key={n.id} onClick={() => link(n.id)}>
                      <FileText />
                      {label(n, privacyMode)}
                    </button>
                  ))
                ) : (
                  <small>沒有其他符合的筆記</small>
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
