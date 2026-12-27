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
  type Kind,
  type Entry,
  type Block,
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
  return ['b', 'i', 'u', 's', 'strong', 'em', 'strike'].includes(name)
    ? '<' + name + '>' + body + '</' + name + '>'
    : body
}
function Rich({
  b,
  save,
  split,
  remove,
  menu,
  indent,
}: {
  b: Block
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
      if (b.html) el.innerHTML = clean(new DOMParser().parseFromString(b.html, 'text/html').body)
      else el.textContent = b.text
    }
  }, [b.id, b.text, b.html])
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
      onInput={(e) => {
        const el = e.currentTarget
        save({ html: clean(el), text: el.innerText.replace(/\n$/, '') })
      }}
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
          split(
            { text: el.innerText, html: clean(el) },
            { text: rest.textContent || '', html: clean(rest) },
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
  update: (id: string, blocks: Block[]) => void
  go: (id: string) => void
  busy: (job: Promise<void>) => void
}
type Menu = { x: number; y: number; id: string; action: 'insert' | 'edit' | 'link' }
export function Editor({ note, items, hide, update, go, busy }: Props) {
  const bs = note.blocks
  const current = useRef(bs)
  current.current = bs
  const [menu, setMenu] = useState<Menu | null>(null),
    [format, setFormat] = useState<{ x: number; y: number } | null>(null)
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
    const s = getSelection()
    if (!s?.rangeCount || s.isCollapsed) return
    const r = s.getRangeAt(0),
      rect = r.getBoundingClientRect()
    if (!root.current?.contains(r.commonAncestorContainer)) return
    setFormat({
      x: Math.min(innerWidth - 164, Math.max(6, rect.left)),
      y: Math.max(6, rect.top - 46),
    })
  }
  const mi = bs.findIndex((b) => b.id === menu?.id)
  const available = (Object.keys(types) as Kind[]).filter(
    (k) => types[k].includes(filter) || k.includes(filter.toLowerCase()),
  )
  const links = items.filter(
    (x) => !x.folder && !x.deletedAt && x.id !== note.id && label(x).includes(filter),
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
      className="blocks"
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
        return (
          <div
            key={b.id}
            data-block={b.id}
            id={'b' + b.id}
            className={
              'block ' + b.type + (drop === b.id ? ' over' : '') + (b.checked ? ' done' : '')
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
                {target ? label(target) : '來源筆記已刪除'}
              </button>
            ) : b.type === 'table' ? (
              <Grid b={b} save={save} />
            ) : b.type === 'line' ? (
              <hr />
            ) : b.asset ? (
              <figure>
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
              </figure>
            ) : (
              <>
                <Rich
                  b={b}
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
      {format && (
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
                      {label(n)}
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
