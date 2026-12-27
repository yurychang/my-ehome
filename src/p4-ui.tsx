import { Editor } from './editor'
import { useLayoutEffect, useState, useEffect, useRef } from 'react'
import {
  ChevronLeft, Pencil, Zap,
  Mic,
  Square,
  Paperclip,
  Trash2,
  Plus,
  Bookmark,
  X,
  FilePlus2,
  Layers,
  Check,
  SlidersHorizontal,
} from 'lucide-react'
import {
  entry, label,
  types,
  type CompoundSearchFilter,
  type Entry,
  type Hit,
  type Kind,
  type Library,
  type PageMeta,
  type PropertyType,
  type QuickNoteDraft,
  type SavedSearch,
  type TemplateItem,
  type TypedPropertyValue,
} from './model'

const EMPTY_DRAFT: QuickNoteDraft = {
  text: '',
  title: '',
  folderId: '',
  tags: [],
  mode: 'new',
  targetNoteId: '',
  assets: [],
  updatedAt: 0,
}

export function QuickNotePane({
  items,
  standalone = false,
  privacyMode = false,
  onCommitted,
  onClose,
}: {
  items: Entry[]
  standalone?: boolean
  privacyMode?: boolean
  onCommitted?: (lib: Library, entryId: string) => void
  onClose?: () => void
}) {
  const home = window.home
  const [draft, setDraft] = useState<QuickNoteDraft>(EMPTY_DRAFT)
  const [tagInput, setTagInput] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [recording, setRecording] = useState(false)
  const [statusMsg, setStatusMsg] = useState('')
  const recRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const filePicker = useRef<HTMLInputElement>(null)
  const saveTimer = useRef(0)
  const unsaved = useRef<QuickNoteDraft | null>(null)
  useEffect(() => {
    if (!standalone) return
    home.onClosing(async () => {
      clearTimeout(saveTimer.current)
      try {
        if (unsaved.current) await home.quickDraftSave(unsaved.current)
        home.close()
      } catch {
        setStatusMsg('草稿儲存失敗，請重試後再關閉。')
      }
    })
  }, [standalone])

  const live = items.filter((x) => !x.deletedAt)
  const folders = live.filter((x) => x.folder)
  const notes = live.filter((x) => !x.folder)

  useEffect(() => {
    void home
      .quickDraftLoad()
      .then((d) => {
        if (d) setDraft({ ...EMPTY_DRAFT, ...d })
        setLoaded(true)
      })
      .catch(() => setLoaded(true))
  }, [])

  const updateDraft = (patch: Partial<QuickNoteDraft>) => {
    setStatusMsg('')
    setDraft((prev) => {
      const next = { ...prev, ...patch, updatedAt: Date.now() }
      unsaved.current = next
      clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(() => {
        void home.quickDraftSave(next).then(() => {
          if (unsaved.current === next) unsaved.current = null
        }).catch(() => setStatusMsg('草稿儲存失敗'))
      }, 150)
      return next
    })
  }

  const flushDraftNow = async (cur: QuickNoteDraft) => {
    clearTimeout(saveTimer.current)
    await home.quickDraftSave(cur).catch(() => {})
  }

  const attachFiles = async (files: File[]) => {
    if (!files.length) return
    const added = await Promise.all(
      files.map(async (f) => {
        const asset = await home.add(f.name, new Uint8Array(await f.arrayBuffer()))
        const kind: QuickNoteDraft['assets'][number]['kind'] = asset.mime.startsWith('image/')
          ? 'image'
          : asset.mime.startsWith('audio/')
            ? 'audio'
            : asset.mime.startsWith('video/')
              ? 'video'
              : asset.mime === 'application/pdf'
                ? 'pdf'
                : 'file'
        return { kind, asset }
      }),
    )
    updateDraft({ assets: [...draft.assets, ...added] })
  }

  const toggleRecording = async () => {
    if (recording) {
      recRef.current?.stop()
      recRef.current = null
      setRecording(false)
      return
    }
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
        void (async () => {
          const asset = await home.add(
            `quick-voice-${Date.now()}.webm`,
            new Uint8Array(await blob.arrayBuffer()),
          )
          updateDraft({ assets: [...draft.assets, { kind: 'audio', asset }] })
        })()
      }
      recRef.current = rec
      rec.start()
      setRecording(true)
    } catch {
      setStatusMsg('無法存取麥克風')
    }
  }

  const commit = async () => {
    if (!draft.text.trim() && !draft.assets.length) {
      setStatusMsg('請先輸入文字或附加檔案')
      return
    }
    clearTimeout(saveTimer.current)
    try {
      const res = await home.quickCommit(draft)
      unsaved.current = null
      setDraft(EMPTY_DRAFT)
      onCommitted?.(res.library, res.entry.id)
      if (standalone) window.close()
      else onClose?.()
    } catch (e) {
      setStatusMsg(e instanceof Error ? e.message : '儲存失敗，草稿已保留')
      await flushDraftNow(draft)
    }
  }

  if (!loaded) return null

  return (
    <div
      className={standalone ? 'quickStandalone' : 'adminPane'}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault()
        if (e.dataTransfer.files.length) void attachFiles([...e.dataTransfer.files])
      }}
      onPaste={(e) => {
        if (e.clipboardData.files.length) {
          e.preventDefault()
          void attachFiles([...e.clipboardData.files])
        }
      }}
      onKeyDown={(e) => {
        if (!e.nativeEvent.isComposing && e.ctrlKey && e.key === 'Enter') {
          e.preventDefault()
          void commit()
        }
      }}
    >
      {standalone && (
        <div className="quickHeader">
          <strong>
            <Zap className="tinyIcon" />
            快速記事
          </strong>
          <small>關閉視窗會保留草稿</small>
        </div>
      )}

      <div className="choices">
        <button
          className={draft.mode === 'new' ? 'active' : ''}
          onClick={() => updateDraft({ mode: 'new' })}
        >
          建立新筆記
        </button>
        <button
          className={draft.mode === 'append' ? 'active' : ''}
          onClick={() =>
            updateDraft({
              mode: 'append',
              targetNoteId: draft.targetNoteId || notes[0]?.id || '',
            })
          }
        >
          追加至既有筆記
        </button>
      </div>

      {draft.mode === 'new' ? (
        <div className="row">
          <input
            aria-label="快速記事標題"
            placeholder="標題（可留空）"
            value={draft.title || ''}
            onChange={(e) => updateDraft({ title: e.target.value })}
          />
          <select
            aria-label="目標資料夾"
            value={draft.folderId}
            onChange={(e) => updateDraft({ folderId: e.target.value })}
          >
            <option value="">根目錄</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {label(f, privacyMode)}
              </option>
            ))}
          </select>
        </div>
      ) : (
        <select
          aria-label="選擇追加目標筆記"
          value={draft.targetNoteId}
          onChange={(e) => updateDraft({ targetNoteId: e.target.value })}
        >
          {notes.map((x) => (
            <option key={x.id} value={x.id}>
              {label(x, privacyMode)}
            </option>
          ))}
        </select>
      )}

      <textarea
        aria-label="快速記事內容"
        className="quickTextarea"
        autoFocus
        rows={6}
        placeholder="寫下想法、貼上圖片或拖入檔案…"
        value={draft.text}
        onChange={(e) => updateDraft({ text: e.target.value })}
      />

      <div className="row">
        <input
          placeholder="加入標籤（按 Enter）"
          value={tagInput}
          onChange={(e) => setTagInput(e.target.value)}
          onKeyDown={(e) => {
            if (!e.nativeEvent.isComposing && e.key === 'Enter' && tagInput.trim()) {
              e.preventDefault()
              const t = tagInput.trim().replace(/^#/, '')
              if (!draft.tags.includes(t)) updateDraft({ tags: [...draft.tags, t] })
              setTagInput('')
            }
          }}
        />
        <input
          ref={filePicker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            void attachFiles([...(e.target.files || [])])
            e.target.value = ''
          }}
        />
        <button type="button" onClick={() => filePicker.current?.click()} title="附加檔案或圖片">
          <Paperclip />
          附加
        </button>
        <button
          type="button"
          className={recording ? 'danger' : ''}
          onClick={() => void toggleRecording()}
          title="錄音"
        >
          {recording ? <Square /> : <Mic />}
          {recording ? '停止' : '錄音'}
        </button>
      </div>

      {draft.tags.length > 0 && (
        <div className="tags">
          {draft.tags.map((t) => (
            <button
              key={t}
              className="tag"
              onClick={() => updateDraft({ tags: draft.tags.filter((x) => x !== t) })}
            >
              #{t} ×
            </button>
          ))}
        </div>
      )}

      {draft.assets.length > 0 && (
        <div className="cardList">
          {draft.assets.map((a, idx) => (
            <div className="itemCard" key={a.asset.hash + idx}>
              <span>
                [{a.kind}] {a.asset.name}
              </span>
              <button
                onClick={() =>
                  updateDraft({ assets: draft.assets.filter((_, k) => k !== idx) })
                }
              >
                <Trash2 />
              </button>
            </div>
          ))}
        </div>
      )}

      {statusMsg && <small className="dangerText">{statusMsg}</small>}

      <div className="syncToolbar" style={{ justifyContent: 'space-between' }}>
        <button
          type="button"
          onClick={async () => {
            clearTimeout(saveTimer.current)
            await home.quickDraftClear()
            unsaved.current = null
            setDraft(EMPTY_DRAFT)
            setStatusMsg('')
          }}
        >
          清空草稿
        </button>
        <div className="row">
          {!standalone && (
            <button
              type="button"
              onClick={async () => {
                await flushDraftNow(draft)
                onClose?.()
              }}
            >
              暫存並關閉
            </button>
          )}
          <button type="button" className="primary" onClick={() => void commit()}>
            <Check />
            儲存 <kbd>Ctrl Enter</kbd>
          </button>
        </div>
      </div>
    </div>
  )
}

export function CompoundSearchBox({
  recent,
  items,
  tags,
  privacyMode,
  query,
  setQuery,
  hits,
  setHits,
  savedSearches,
  onSavedSearchesChange,
  onHit,
  pathOf,
  flush,
}: {
  recent: string[]
  items: Entry[]
  tags: string[]
  privacyMode: boolean
  query: string
  setQuery: (q: string) => void
  hits: Hit[]
  setHits: (h: Hit[]) => void
  savedSearches: SavedSearch[]
  onSavedSearchesChange: (next: SavedSearch[]) => void
  onHit: (h: Hit) => void
  pathOf: (e: Entry) => Entry[]
  flush: () => Promise<void>
}) {
  const home = window.home
  const [showFilters, setShowFilters] = useState(false)
  const [filter, setFilter] = useState<CompoundSearchFilter>({})
  const [saveName, setSaveName] = useState('')
  const [searching, setSearching] = useState(false)
  const [failed, setFailed] = useState(false)
  const [cursor, setCursor] = useState(0)
  const resultList = useRef<HTMLDivElement>(null)
  const live = items.filter((x) => !x.deletedAt)
  const folders = live.filter((x) => x.folder)

  const hasFilter = Boolean(
    filter.folderId ||
      filter.tag ||
      filter.blockType ||
      filter.hasUnchecked ||
      filter.archived !== undefined ||
      filter.tableFilter?.query,
  )

  useEffect(() => {
    let cancel = false
    setCursor(0)
    setFailed(false)
    const run = async () => {
      if (!query.trim() && !hasFilter) {
        setHits([])
        setSearching(false)
        return
      }
      setHits([])
      setSearching(true)
      try {
        await flush().catch(() => {})
        const res = hasFilter || /\b(AND|OR|NOT)\b/.test(query)
          ? await home.compoundSearch(query.trim(), filter)
          : await home.search(query.trim())
        if (!cancel) setHits(res)
      } catch {
        if (!cancel) setFailed(true)
      } finally {
        if (!cancel) setSearching(false)
      }
    }
    void run()
    return () => {
      cancel = true
    }
  }, [query, JSON.stringify(filter)])

  const browsing = !query.trim() && !hasFilter
  const rows: Hit[] = (browsing
    ? recent.slice(0, 8).map(id => ({ id, block: '', snippet: '' }))
    : hits).filter(h => live.some(x => x.id === h.id))
  useEffect(() => {
    resultList.current?.children[cursor]?.scrollIntoView({ block: 'nearest' })
  }, [cursor])

  return (
    <>
      <div className="row" style={{ marginBottom: 8 }}>
        <input
          placeholder="搜尋正文、標籤、檔名或 OCR"
          aria-label="搜尋筆記"
          role="combobox"
          aria-controls="searchResults"
          aria-expanded={rows.length > 0}
          aria-activedescendant={rows[cursor] ? 'hit-' + cursor : undefined}
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || !rows.length) return
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              setCursor((cursor + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length)
            }
            if (e.key === 'Enter' && rows[cursor]) onHit(rows[cursor])
          }}
        />
        <button
          className={showFilters || hasFilter ? 'active' : ''}
          title="複合條件篩選"
          onClick={() => setShowFilters((v) => !v)}
        >
          <SlidersHorizontal />篩選
        </button>
      </div>

      {showFilters && (
        <div className="compoundFilterBox">
          <small>可用 AND、OR、NOT 組合關鍵字</small>
          <div className="row">
            <select
              aria-label="篩選資料夾"
              value={filter.folderId || ''}
              onChange={(e) =>
                setFilter((f) => ({ ...f, folderId: e.target.value || undefined }))
              }
            >
              <option value="">全部資料夾</option>
              {folders.map((f) => (
                <option key={f.id} value={f.id}>
                  {label(f, privacyMode)}
                </option>
              ))}
            </select>
            <select
              aria-label="篩選階層標籤"
              value={filter.tag || ''}
              onChange={(e) => setFilter((f) => ({ ...f, tag: e.target.value || undefined }))}
            >
              <option value="">全部標籤（父標籤含子標籤）</option>
              {tags.map((t) => (
                <option key={t} value={t}>
                  #{t}
                </option>
              ))}
            </select>
            <select
              aria-label="篩選區塊類型"
              value={filter.blockType || ''}
              onChange={(e) =>
                setFilter((f) => ({
                  ...f,
                  blockType: (e.target.value || undefined) as Kind | undefined,
                }))
              }
            >
              <option value="">全部內容類型</option>
              {(Object.keys(types) as Kind[]).map((k) => (
                <option key={k} value={k}>
                  {types[k]}
                </option>
              ))}
            </select>
          </div>
          <div className="row">
            <label className="permCheck">
              <input
                type="checkbox"
                checked={Boolean(filter.hasUnchecked)}
                onChange={(e) =>
                  setFilter((f) => ({ ...f, hasUnchecked: e.target.checked || undefined }))
                }
              />
              含未勾選項目
            </label>
            <input
              placeholder="表格篩選關鍵字…"
              value={filter.tableFilter?.query || ''}
              onChange={(e) =>
                setFilter((f) => ({
                  ...f,
                  tableFilter: e.target.value ? { query: e.target.value } : undefined,
                }))
              }
            />
            <button onClick={() => setFilter({})}>清除條件</button>
          </div>
          <div className="row">
            <input
              placeholder="儲存此搜尋條件名稱…"
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
            />
            <button
              disabled={!saveName.trim()}
              onClick={async () => {
                const created = await home.savedSearchesSave({
                  name: saveName.trim(),
                  query,
                  filter,
                })
                onSavedSearchesChange([...savedSearches, created])
                setSaveName('')
              }}
            >
              <Bookmark />
              儲存搜尋
            </button>
          </div>
        </div>
      )}

      {savedSearches.length > 0 && (
        <div className="savedSearchesBar">
          {savedSearches.map((ss) => (
            <span className="savedChip" key={ss.id}>
              <button
                onClick={() => {
                  setQuery(ss.query)
                  setFilter(ss.filter || {})
                  setShowFilters(true)
                }}
              >
                <Bookmark className="tinyIcon" />
                {ss.name}
              </button>
              <button
                title="刪除已儲存搜尋"
                onClick={async () => {
                  await home.savedSearchesDelete(ss.id)
                  onSavedSearchesChange(savedSearches.filter((x) => x.id !== ss.id))
                }}
              >
                <X className="tinyIcon" />
              </button>
            </span>
          ))}
        </div>
      )}

      {searching && <small role="status">搜尋中…</small>}
      {failed && <p role="alert">搜尋失敗，請確認核心服務是否已啟動。</p>}
      {!browsing && !searching && !failed && !rows.length && (
        <div className="setting">
          <span>找不到相符內容</span>
          <button
            onClick={() => {
              setQuery('')
              setFilter({})
            }}
          >
            清除條件
          </button>
        </div>
      )}
      {!!rows.length && <div className="searchCaption">
        {browsing ? '最近開啟' : '搜尋結果'}
        <kbd>↑ ↓ 選擇　Enter 開啟</kbd>
      </div>}
      <div className="results" id="searchResults" role="listbox" aria-label="筆記" ref={resultList}>
        {rows.map((h, index) => {
          const matchedNote = live.find((x) => x.id === h.id)
          if (!matchedNote) return null
          const maskedSnippet = privacyMode && (h.hasPrivate || matchedNote.private)
          return (
            <button key={h.id + h.block} role="option" aria-selected={index === cursor} id={'hit-' + index} onClick={() => onHit(h)}>
              <strong>{label(matchedNote, privacyMode)}</strong>
              {!browsing && <small>
                {maskedSnippet
                  ? '████████（私密內容已遮蔽）'
                  : h.block
                    ? h.snippet
                    : pathOf(matchedNote)
                        .map((x) => label(x, privacyMode))
                        .join(' / ')}
              </small>}
            </button>
          )
        })}
      </div>
    </>
  )
}

type TemplateDraft = { original?: TemplateItem; note: Entry; name: string; title: string }

function templateDraft(source?: Entry | TemplateItem): TemplateDraft {
  const note = entry()
  if (!source) return { note, name: '', title: '' }
  note.blocks = structuredClone(source.blocks)
  note.tags = [...(source.tags || [])]
  note.typedProperties = structuredClone(source.typedProperties)
  if ('scope' in source)
    return { original: source, note, name: source.name, title: source.titleTemplate || '' }
  return { note, name: source.title, title: source.title }
}

export function TemplatesDialog({
  currentNote,
  templates,
  items,
  start,
  privacyMode,
  guard,
  flush,
  onRefresh,
  onLibraryChange,
  onClose,
}: {
  currentNote?: Entry
  templates: TemplateItem[]
  items: Entry[]
  start: 'list' | 'blank' | 'copy'
  privacyMode: boolean
  guard: { current: (() => boolean) | null }
  flush: () => Promise<void>
  onRefresh: () => Promise<void>
  onLibraryChange: (lib: Library, openNoteId?: string) => void
  onClose: () => void
}) {
  const home = window.home
  const canCopy = currentNote && !(privacyMode && currentNote.private)
  const [draft, setDraft] = useState<TemplateDraft | null>(() =>
    start === 'blank'
      ? templateDraft()
      : start === 'copy' && canCopy
        ? templateDraft(currentNote)
        : null,
  )
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [pending, setPending] = useState(0)
  const [error, setError] = useState('')
  const blocked = saving || pending > 0
  useLayoutEffect(() => {
    guard.current = () => !blocked && (!dirty || window.confirm('捨棄未儲存的範本變更？'))
    return () => {
      guard.current = null
    }
  }, [guard, dirty, blocked])

  function edit(next: TemplateDraft | null) {
    setDraft(next)
    setDirty(false)
    setError('')
  }
  function changeDraft(patch: Partial<TemplateDraft>) {
    setDraft((prev) => prev && { ...prev, ...patch })
    setDirty(true)
    setError('')
  }
  async function run(action: () => Promise<void>) {
    if (blocked) return
    setSaving(true)
    setError('')
    try {
      await flush()
      await action()
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失敗，請再試一次。')
    } finally {
      setSaving(false)
    }
  }

  if (draft) {
    const { original, note, name, title } = draft
    const save = () =>
      run(async () => {
        const data = { name: name.trim(), titleTemplate: title.trim(), blocks: note.blocks }
        if (original)
          await home.templatesUpdate(original.id, { ...data, updatedAt: original.updatedAt })
        else
          await home.templatesCreate({
            ...data,
            scope: 'note',
            tags: note.tags,
            typedProperties: note.typedProperties,
          })
        await onRefresh()
        edit(null)
      })
    return (
      <div className="templateEditor">
        <div className="templateActions">
          <button
            disabled={blocked}
            onClick={() => {
              if (guard.current?.()) edit(null)
            }}
          >
            <ChevronLeft />
            所有範本
          </button>
          <small>
            {pending ? '處理附件中' : dirty ? '尚未儲存' : original ? '編輯範本' : '新增範本'}
          </small>
          <button
            className="primary saveTemplate"
            disabled={!name.trim() || blocked}
            onClick={save}
          >
            <Check />
            {saving ? '儲存中' : '儲存範本'}
          </button>
        </div>
        {error && (
          <div className="dangerText" role="alert">
            {error}
          </div>
        )}
        <div className="templateBody" inert={saving}>
          <input
            autoFocus
            className="templateName"
            aria-label="範本名稱"
            placeholder="範本名稱"
            value={name}
            onChange={(e) => changeDraft({ name: e.target.value })}
          />
          <label className="templateTitle">
            筆記標題
            <input
              aria-label="套用後的筆記標題"
              placeholder="留空時沿用範本名稱"
              value={title}
              onChange={(e) => changeDraft({ title: e.target.value })}
            />
          </label>
          <small>
            標題與內容可使用 {'{{date}}'}、{'{{time}}'}、{'{{datetime}}'}
          </small>
          <Editor
            note={note}
            items={items}
            hide={false}
            privacyMode={privacyMode}
            update={(_, blocks) => changeDraft({ note: { ...note, blocks } })}
            go={(id) => {
              void home.openNoteWindow(id)
            }}
            busy={(job) => {
              setPending((n) => n + 1)
              void job
                .catch(() => setError('無法處理附件，請再試一次。'))
                .finally(() => setPending((n) => n - 1))
            }}
          />
        </div>
      </div>
    )
  }
  return (
    <div className="templateList">
      <div className="templateActions">
        <button className="primary" disabled={blocked} onClick={() => edit(templateDraft())}>
          <Plus />
          新增範本
        </button>
        {canCopy && (
          <button disabled={blocked} onClick={() => edit(templateDraft(currentNote))}>
            從目前筆記建立
          </button>
        )}
      </div>
      {error && (
        <div className="dangerText" role="alert">
          {error}
        </div>
      )}
      {!templates.length && <p className="muted">尚未建立範本</p>}
      {templates.map((t) => (
        <div className="templateRow" key={t.id}>
          <button
            className="editTemplate"
            disabled={blocked}
            onClick={() => edit(templateDraft(t))}
            title={'編輯範本 ' + t.name}
          >
            <Pencil />
            <span>{t.name}</span>
          </button>
          <button
            disabled={blocked}
            onClick={() =>
              run(async () => {
                const res = await home.templatesApply(t.id, { parent: currentNote?.parent || '' })
                onLibraryChange(res.library, res.entry.id)
                onClose()
              })
            }
          >
            <FilePlus2 />
            建立新筆記
          </button>
          {currentNote && (
            <button
              disabled={blocked}
              onClick={() =>
                run(async () => {
                  const res = await home.templatesApply(t.id, { targetNoteId: currentNote.id })
                  onLibraryChange(res.library, currentNote.id)
                  onClose()
                })
              }
            >
              <Layers />
              插入本篇
            </button>
          )}
          <button
            className="danger"
            title={'刪除範本 ' + t.name}
            disabled={blocked}
            onClick={() => {
              if (window.confirm('刪除範本「' + t.name + '」？'))
                void run(async () => {
                  await home.templatesDelete(t.id)
                  await onRefresh()
                })
            }}
          >
            <Trash2 />
          </button>
        </div>
      ))}
    </div>
  )
}

const PROP_TYPE_LABELS: Record<PropertyType, string> = {
  text: '文字',
  number: '數值',
  boolean: '布林',
  select: '單選',
  multi_select: '多選',
  datetime: '日期時間',
  url: '網址',
  location: '地點',
  asset: '附件',
  relation: '關聯筆記',
  json: 'JSON',
}

export function PropertiesSection({
  note,
  items,
  onUpdate,
}: {
  note: Entry
  items: Entry[]
  onUpdate: (props: Record<string, TypedPropertyValue>) => void
}) {
  const props = note.typedProperties || {}
  const [keyName, setKeyName] = useState('')
  const [propType, setPropType] = useState<PropertyType>('text')
  const [val, setVal] = useState('')
  const notes = items.filter((x) => !x.folder && !x.deletedAt && x.id !== note.id)

  const addProp = () => {
    const k = keyName.trim()
    if (!k) return
    let parsed: unknown = val
    if (propType === 'number') parsed = Number(val) || 0
    else if (propType === 'boolean') parsed = val === 'true' || val === '1'
    else if (propType === 'multi_select') parsed = val.split(',').map((s) => s.trim()).filter(Boolean)
    else if (propType === 'json') {
      try {
        parsed = JSON.parse(val || '{}')
      } catch {
        parsed = val
      }
    }
    onUpdate({ ...props, [k]: { type: propType, value: parsed } })
    setKeyName('')
    setVal('')
  }

  return (
    <div className="propsBox">
      {Object.entries(props).map(([k, pv]) => (
        <div className="propRow" key={k}>
          <span className="propKey">
            {k} <small>({PROP_TYPE_LABELS[pv.type]})</small>
          </span>
          {pv.type === 'boolean' ? (
            <input
              type="checkbox"
              checked={Boolean(pv.value)}
              onChange={(e) =>
                onUpdate({ ...props, [k]: { ...pv, value: e.target.checked } })
              }
            />
          ) : pv.type === 'relation' ? (
            <select
              value={String(pv.value || '')}
              onChange={(e) => onUpdate({ ...props, [k]: { ...pv, value: e.target.value } })}
            >
              <option value="">（未指定）</option>
              {notes.map((x) => (
                <option key={x.id} value={x.id}>
                  {label(x)}
                </option>
              ))}
            </select>
          ) : (
            <input
              value={
                typeof pv.value === 'string'
                  ? pv.value
                  : Array.isArray(pv.value)
                    ? pv.value.join(', ')
                    : JSON.stringify(pv.value ?? '')
              }
              onChange={(e) => {
                const raw = e.target.value
                const nextVal =
                  pv.type === 'number'
                    ? Number(raw)
                    : pv.type === 'multi_select'
                      ? raw.split(',').map((s) => s.trim()).filter(Boolean)
                      : raw
                onUpdate({ ...props, [k]: { ...pv, value: nextVal } })
              }}
            />
          )}
          <button
            title="刪除屬性"
            onClick={() => {
              const copy = { ...props }
              delete copy[k]
              onUpdate(copy)
            }}
          >
            <X className="tinyIcon" />
          </button>
        </div>
      ))}
      <div className="propAddRow">
        <input
          placeholder="新增屬性名"
          value={keyName}
          onChange={(e) => setKeyName(e.target.value)}
        />
        <select value={propType} onChange={(e) => setPropType(e.target.value as PropertyType)}>
          {(Object.keys(PROP_TYPE_LABELS) as PropertyType[]).map((t) => (
            <option key={t} value={t}>
              {PROP_TYPE_LABELS[t]}
            </option>
          ))}
        </select>
        <input placeholder="值" value={val} onChange={(e) => setVal(e.target.value)} />
        <button onClick={addProp} disabled={!keyName.trim()}>
          <Plus />
        </button>
      </div>
    </div>
  )
}

const COVER_PRESETS = [
  'linear-gradient(120deg, #e7d4c6 0%, #c87b56 100%)',
  'linear-gradient(120deg, #d8e4dc 0%, #5b8c79 100%)',
  'linear-gradient(120deg, #dde1f0 0%, #6c72b8 100%)',
  'linear-gradient(120deg, #efe2c8 0%, #c99442 100%)',
]
const ICON_PRESETS = ['📝', '🌊', '🗺️', '📷', '🎧', '📌', '🌿', '⭐']

export function PageStyleControls({
  meta,
  onChange,
}: {
  meta?: PageMeta
  onChange: (next: PageMeta) => void
}) {
  const m = meta || {}
  return (
    <div className="pageStyleBar">
      <div className="styleRow">
        <button
          onClick={() =>
            onChange({
              ...m,
              icon: m.icon ? '' : ICON_PRESETS[0],
            })
          }
        >
          {m.icon ? '移除圖示' : '加入圖示'}
        </button>
        {m.icon && (
          <div className="iconChoices">
            {ICON_PRESETS.map((ic) => (
              <button
                key={ic}
                className={m.icon === ic ? 'active' : ''}
                onClick={() => onChange({ ...m, icon: ic })}
              >
                {ic}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="styleRow">
        <button
          onClick={() =>
            onChange({
              ...m,
              cover: m.cover ? null : { type: 'color', value: COVER_PRESETS[0] },
            })
          }
        >
          {m.cover ? '移除封面' : '加入封面'}
        </button>
        {m.cover &&
          COVER_PRESETS.map((value, i) => (
            <button
              key={value}
              className="coverChoice"
              aria-label={['陶土', '松綠', '靛藍', '麥黃'][i] + '封面'}
              aria-pressed={m.cover?.value === value}
              style={{ background: value }}
              onClick={() => onChange({ ...m, cover: { type: 'color', value } })}
            />
          ))}
      </div>
      <div className="styleRow">
        <button
          aria-pressed={!!m.showToc}
          className={m.showToc ? 'active' : ''}
          onClick={() => onChange({ ...m, showToc: !m.showToc })}
        >
          目錄
        </button>
        <button
          aria-pressed={!!m.showProperties}
          className={m.showProperties ? 'active' : ''}
          onClick={() => onChange({ ...m, showProperties: !m.showProperties })}
        >
          屬性
        </button>
        <button
          aria-pressed={!!m.fullWidth}
          className={m.fullWidth ? 'active' : ''}
          onClick={() => onChange({ ...m, fullWidth: !m.fullWidth })}
        >
          全寬
        </button>
      </div>
      <div className="styleRow">
        <select
          aria-label="頁面字型"
          value={m.font || 'sans'}
          onChange={(e) => onChange({ ...m, font: e.target.value as PageMeta['font'] })}
        >
          <option value="sans">預設黑體</option>
          <option value="serif">明體襯線</option>
          <option value="mono">等寬字體</option>
        </select>
        <select
          aria-label="頁面字級"
          value={m.fontSize || 'md'}
          onChange={(e) => onChange({ ...m, fontSize: e.target.value as PageMeta['fontSize'] })}
        >
          <option value="sm">小字</option>
          <option value="md">中字</option>
          <option value="lg">大字</option>
        </select>
      </div>
    </div>
  )
}
