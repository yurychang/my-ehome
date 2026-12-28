import { useEffect, useRef } from 'react'
import { ExternalLink, File, FileDown, FileType, Image, Lock, Music, RefreshCw, Shield, Video } from 'lucide-react'
import {
  canOpenExternally,
  fileKind,
  fileName,
  formatBytes,
  type Asset,
  type AssetState,
  type Entry,
} from './model'

const kindNames = { image: '圖片', audio: '音訊', video: '影片', pdf: 'PDF', file: '檔案' }
const kindIcons = { image: Image, audio: Music, video: Video, pdf: FileType, file: File }

/** 移除 Electron 加在錯誤訊息前的通道資訊。 */
export function reason(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '')
}

/** 取出拖入的檔案。資料夾沒有可讀取的內容，另外列出名稱。 */
export function droppedFiles(dt: DataTransfer): { files: File[]; folders: string[] } {
  const files: File[] = []
  const folders: string[] = []
  for (const item of dt.items) {
    if (item.kind !== 'file') continue
    const entry = item.webkitGetAsEntry()
    const file = item.getAsFile()
    if (entry?.isDirectory) folders.push(entry.name)
    else if (file) files.push(file)
  }
  return { files, folders }
}

export function FileIcon({ asset, className }: { asset: Asset; className?: string }) {
  const Icon = kindIcons[fileKind(asset)]
  return <Icon className={className} />
}

export const isMissing = (s?: AssetState) =>
  Boolean(s && ['pending', 'downloading', 'elsewhere', 'deleted', 'absent'].includes(s.state))

/** 本機可開啟，但尚無雲端副本時的說明。 */
export function CloudNote({ state }: { state?: AssetState }) {
  if (state?.state === 'local_only') return <small className="cloudNote">原檔僅在這台裝置，沒有雲端副本</small>
  if (state?.state === 'uploading') return <small className="cloudNote">原檔正在背景上傳，完成前沒有雲端副本</small>
  return null
}

export function MissingAsset({
  name,
  state,
  onDownload,
}: {
  name: string
  state: AssetState
  onDownload?: () => void
}) {
  const text = {
    deleted: '原檔已刪除',
    absent: '原檔不在這台裝置',
    elsewhere: `原檔僅在「${state.device || '另一台裝置'}」`,
    downloading: '正在下載原檔…',
    pending: '待下載（離線缺少原檔）',
    local_only: '',
    uploading: '',
  }[state.state]
  return (
    <div className="privateMask" aria-label={state.state === 'pending' ? '附件待下載' : text}>
      <FileDown />
      <span>
        {name} — {text}
      </span>
      {state.state === 'pending' && onDownload && <button onClick={onDownload}>立即下載</button>}
    </div>
  )
}

/** 網址帶入檔名供 PDF 檢視器顯示，並預設收合縮圖欄。 */
export const pdfSource = (asset: Asset, name: string) =>
  `ehome-asset://${asset.hash}/${encodeURIComponent(name)}#navpanes=0`

export function AssetPreview({ asset, name }: { asset: Asset; name: string }) {
  const src = `ehome-asset://${asset.hash}/original`
  switch (fileKind(asset)) {
    case 'image':
      return <img className="filePreview" draggable={false} src={src} alt={name} />
    case 'audio':
      return <audio controls preload="metadata" src={src} />
    case 'video':
      return <video className="filePreview" controls preload="metadata" src={src} />
    case 'pdf':
      return <iframe className="pdfPreview" title={name} src={pdfSource(asset, name)} />
    default:
      return (
        <div className="fileCard">
          <File />
          <strong>{name}</strong>
          <small>此類型無法預覽</small>
        </div>
      )
  }
}

export function FileActions({
  n,
  state,
  busy,
  onReplace,
}: {
  n: Entry
  state?: AssetState
  busy: (job: Promise<void>) => void
  onReplace?: () => void
}) {
  const asset = { ...n.file!, name: fileName(n) }
  const openable = canOpenExternally(asset.name)
  const missing = isMissing(state)
  return (
    <div className="fileActions">
      <button
        disabled={missing || !openable}
        title={openable ? '開啟唯讀副本，外部修改不會存回' : '執行檔、腳本與未知類型只能另存'}
        onClick={() => busy(window.home.openFile(asset))}
      >
        <ExternalLink />
        用預設程式開啟
      </button>
      <button disabled={missing} onClick={() => busy(window.home.download(asset))}>
        <FileDown />
        另存新檔
      </button>
      {onReplace && (
        <button disabled={n.locked} title={n.locked ? '檔案已鎖定' : '保留名稱、標籤、說明與嵌入'} onClick={onReplace}>
          {n.locked ? <Lock /> : <RefreshCw />}
          取代內容
        </button>
      )}
    </div>
  )
}

export function FileView({
  n,
  state,
  privacyMode,
  busy,
  onPatch,
  onReplace,
  onDownload,
}: {
  n: Entry
  state?: AssetState
  privacyMode: boolean
  busy: (job: Promise<void>) => void
  onPatch: (p: Partial<Entry>) => void
  onReplace: () => void
  onDownload: (hash: string) => Promise<void>
}) {
  const asset = n.file!
  const requested = useRef('')
  const hidden = privacyMode && n.private
  // 開啟檔案即代表需要原檔。每次開啟只自動嘗試一次，失敗後由使用者決定是否重試
  useEffect(() => {
    if (hidden || state?.state !== 'pending' || requested.current === asset.hash) return
    requested.current = asset.hash
    busy(onDownload(asset.hash))
  }, [asset.hash, state?.state, hidden])

  if (hidden) return <div className="privateMask">私密檔案已遮蔽</div>
  return (
    <div className="fileView">
      {state && isMissing(state) ? (
        <MissingAsset name={fileName(n)} state={state} onDownload={() => busy(onDownload(asset.hash))} />
      ) : (
        <AssetPreview asset={asset} name={fileName(n)} />
      )}
      <div className="fileMeta">
        <span>
          {kindNames[fileKind(asset)]} · {formatBytes(asset.size)} · {asset.name}
        </span>
        <CloudNote state={state} />
      </div>
      <FileActions n={n} state={state} busy={busy} onReplace={onReplace} />
      <textarea
        className="fileDescription"
        aria-label="檔案說明"
        placeholder="新增說明…"
        value={n.description || ''}
        onChange={(e) => onPatch({ description: e.target.value })}
      />
    </div>
  )
}

/** 嵌入筆記中的檔案，內容、名稱與說明都跟隨來源。 */
export function FileEmbed({
  n,
  title,
  masked,
  state,
  busy,
  onOpen,
  onDownload,
}: {
  n: Entry
  title: string
  masked: boolean
  state?: AssetState
  busy: (job: Promise<void>) => void
  onOpen: () => void
  onDownload?: (hash: string) => Promise<void>
}) {
  const asset = n.file!
  return (
    <div className="embedCard" aria-label="嵌入檔案">
      <div className="embedHead">
        <strong>
          <FileIcon asset={asset} className="tinyIcon" />
          {title}
          {n.private && <Shield className="tinyIcon" />}
        </strong>
        <div className="embedActions">
          <button onClick={onOpen} title="前往檔案">
            <ExternalLink />
            前往檔案
          </button>
        </div>
      </div>
      {masked ? (
        <small>私密檔案已遮蔽</small>
      ) : (
        <>
          {state && isMissing(state) ? (
            <MissingAsset
              name={fileName(n)}
              state={state}
              onDownload={onDownload && (() => busy(onDownload(asset.hash)))}
            />
          ) : (
            <AssetPreview asset={asset} name={fileName(n)} />
          )}
          <div className="fileMeta">
            <span>{formatBytes(asset.size)}</span>
            {n.description && <span>{n.description}</span>}
            <CloudNote state={state} />
          </div>
        </>
      )}
    </div>
  )
}
