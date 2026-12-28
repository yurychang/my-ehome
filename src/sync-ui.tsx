import { toast } from './toast'
import { useState, useEffect, useRef } from 'react'
import {
  RefreshCw,
  Pause,
  Play,
  FolderOpen,
  AlertTriangle,
  RotateCcw,
  Download,
  Upload,
  Database,
  Cloud,
  CloudOff,
  GitMerge,
  HardDrive,
  X,
} from 'lucide-react'
import type {
  ExportFormat,
  ExternalIssue,
  ImportConflictPolicy,
  ImportPreview,
  Library,
  RecoveryPoint,
  SyncConfig,
  SyncConfigSummary,
  SyncConflict,
  SyncDownloadMode,
  SyncInitialMode,
  SyncPreview,
  SyncProviderKind,
  SyncStatus,
} from './model'
import { formatBytes } from './model'

const when = (t: number) =>
  new Date(t).toLocaleString('zh-TW', { dateStyle: 'medium', timeStyle: 'short' })

const providerNames: Record<SyncProviderKind, string> = {
  none: '關閉',
  folder: '本機資料夾',
  github: 'GitHub',
  gdrive: 'Google Drive',
}

const stateLabels: Record<SyncStatus['state'], string> = {
  disabled: '未啟用',
  idle: '已同步',
  syncing: '同步中…',
  paused: '已暫停',
  conflict: '有衝突待處理',
  error: '同步失敗',
}

export function SyncTab({
  status,
  config,
  conflicts,
  recoveryPoints,
  onLibraryChange,
  onRefresh,
  onWarn,
}: {
  status: SyncStatus | null
  config: SyncConfigSummary | null
  conflicts: SyncConflict[]
  recoveryPoints: RecoveryPoint[]
  onLibraryChange: (lib: Library) => void
  onRefresh: () => Promise<void>
  onWarn: (msg: string) => void
}) {
  const home = window.home
  const [provider, setProvider] = useState<SyncProviderKind>(config?.provider || 'none')
  const [folderPath, setFolderPath] = useState(config?.folder?.path || '')
  const [ghOwner, setGhOwner] = useState(config?.github?.owner || '')
  const [ghRepo, setGhRepo] = useState(config?.github?.repo || 'my-ehome-sync')
  const [ghBranch, setGhBranch] = useState(config?.github?.branch || 'main')
  const [ghToken, setGhToken] = useState('')
  const [ghPrivate, setGhPrivate] = useState(config?.github?.private ?? true)
  const [gdFolderName, setGdFolderName] = useState(config?.gdrive?.folderName || 'My EHome')
  const [gdAuth, setGdAuth] = useState(config?.gdriveAuth)
  const [signingIn, setSigningIn] = useState(false)
  const keepDraft = useRef(false)
  const [autoSync, setAutoSync] = useState(config?.autoSync ?? true)
  const [downloadMode, setDownloadMode] = useState<SyncDownloadMode>(config?.downloadMode || 'full')
  const [ackPlaintext, setAckPlaintext] = useState(config?.plaintextAcknowledged ?? false)

  const [preview, setPreview] = useState<SyncPreview | null>(null)
  const [working, setWorking] = useState(false)
  const localOnly = Object.values(status?.assetStates ?? {}).filter(
    (a) => a.state === 'local_only' || a.state === 'uploading',
  )

  useEffect(() => {
    if (!config) return
    setGdAuth(config.gdriveAuth)
    // 換帳號後重讀設定時，保留使用者正在填寫的連接選項
    if (keepDraft.current) {
      keepDraft.current = false
      return
    }
    setProvider(config.provider)
    if (config.folder?.path) setFolderPath(config.folder.path)
    if (config.github) {
      setGhOwner(config.github.owner)
      setGhRepo(config.github.repo)
      setGhBranch(config.github.branch)
      setGhPrivate(config.github.private)
    }
    if (config.gdrive) {
      setGdFolderName(config.gdrive.folderName)
    }
    setAutoSync(config.autoSync)
    setDownloadMode(config.downloadMode)
    setAckPlaintext(config.plaintextAcknowledged)
  }, [config])

  function buildConfig(): SyncConfig {
    return {
      provider,
      autoSync,
      paused: false,
      downloadMode,
      pinnedOfflineIds: config?.pinnedOfflineIds || [],
      plaintextAcknowledged: ackPlaintext,
      ...(provider === 'folder' ? { folder: { path: folderPath.trim() } } : {}),
      ...(provider === 'github'
        ? {
            github: {
              owner: ghOwner.trim(),
              repo: ghRepo.trim(),
              branch: ghBranch.trim() || 'main',
              token: ghToken.trim(),
              private: ghPrivate,
            },
          }
        : {}),
      ...(provider === 'gdrive'
        ? {
            gdrive: {
              folderId: '',
              folderName: gdFolderName.trim() || 'My EHome',
            },
          }
        : {}),
    }
  }

  async function signIn() {
    setSigningIn(true)
    try {
      const res = await home.syncGDriveLogin()
      setGdAuth(res.auth)
      if (res.accountChanged) {
        keepDraft.current = true
        await onRefresh()
      }
      return res
    } catch (e) {
      // 移除 Electron IPC 加上的英文前綴
      const msg = e instanceof Error ? e.message : ''
      throw new Error(msg.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '') || 'Google 登入失敗')
    } finally {
      setSigningIn(false)
    }
  }

  async function ensureSignedIn() {
    if (provider === 'gdrive' && !gdAuth?.signedIn) await signIn()
  }

  async function handleSignIn() {
    setWorking(true)
    try {
      const { accountChanged } = await signIn()
      setPreview(null)
      if (accountChanged) {
        toast.info('已登入不同的 Google 帳號，原同步已關閉，請重新連接（本機資料保留不變）')
      } else if (status?.provider === 'gdrive' && !status.paused) {
        const res = await home.syncRun()
        onLibraryChange(res.library)
        toast.success('已重新登入並完成同步')
        await onRefresh()
      } else {
        toast.success('已登入 Google Drive')
      }
    } catch (e) {
      onWarn(e instanceof Error ? e.message : 'Google 登入失敗')
    } finally {
      setWorking(false)
    }
  }

  async function handlePreview() {
    setWorking(true)
    try {
      await ensureSignedIn()
      const p = await home.syncPreview(buildConfig())
      setPreview(p)
    } catch (e) {
      onWarn(e instanceof Error ? e.message : '無法預覽同步來源')
    } finally {
      setWorking(false)
    }
  }

  async function handleConnect(mode: SyncInitialMode) {
    if (!ackPlaintext) {
      onWarn('請先勾選確認明文同步風險提示。')
      return
    }
    setWorking(true)
    try {
      await ensureSignedIn()
      const res = await home.syncConnect(buildConfig(), mode)
      onLibraryChange(res.library)
      setPreview(null)
      toast.success(
        res.recoveryPointId
          ? `已完成單向覆蓋同步（復原點: ${res.recoveryPointId}）`
          : '已連接並完成首次同步',
      )
      await onRefresh()
    } catch (e) {
      onWarn(e instanceof Error ? e.message : '同步連接失敗')
    } finally {
      setWorking(false)
    }
  }

  const gdUnavailable = provider === 'gdrive' && !gdAuth?.available

  return (
    <div className="adminPane">
      <div className="setting">
        <span>
          目前同步狀態（{providerNames[status?.provider || 'none']}）
        </span>
        <strong>
          {status ? stateLabels[status.state] : '未啟用'}
          {status?.lastSyncedAt ? ` · ${when(status.lastSyncedAt)}` : ''}
        </strong>
      </div>

      {status && status.provider !== 'none' && (
        <div className="syncToolbar">
          <button
            className="primary"
            disabled={working || status.paused}
            onClick={async () => {
              setWorking(true)
              try {
                const res = await home.syncRun()
                onLibraryChange(res.library)
                toast.success('已完成同步')
                await onRefresh()
              } catch (e) {
                onWarn(e instanceof Error ? e.message : '同步失敗')
              } finally {
                setWorking(false)
              }
            }}
          >
            <RefreshCw />
            立即同步
          </button>
          {status.paused ? (
            <button
              disabled={working}
              onClick={async () => {
                setWorking(true)
                try {
                  const res = await home.syncResume()
                  onLibraryChange(res.library)
                  await onRefresh()
                } catch (e) {
                  onWarn(e instanceof Error ? e.message : '恢復同步失敗')
                } finally {
                  setWorking(false)
                }
              }}
            >
              <Play />
              恢復同步
            </button>
          ) : (
            <button
              disabled={working}
              onClick={async () => {
                await home.syncPause()
                await onRefresh()
              }}
            >
              <Pause />
              暫停同步
            </button>
          )}
          <button
            className="danger"
            disabled={working}
            onClick={async () => {
              await home.syncDisconnect()
              setPreview(null)
              toast.success('已關閉同步（本機資料保留不變）')
              await onRefresh()
            }}
          >
            <CloudOff />
            關閉同步
          </button>
        </div>
      )}

      {status?.lastError && (
        <div className="warnBox">
          <AlertTriangle />
          <div>
            <strong>同步錯誤（未標記為已同步）</strong>
            <small>{status.lastError}</small>
          </div>
        </div>
      )}


      <h3>
        <Cloud />
        同步來源設定（單一根目錄擇一）
      </h3>
      <div className="choices">
        {(['none', 'folder', 'github', 'gdrive'] as SyncProviderKind[]).map((k) => (
          <button
            key={k}
            className={provider === k ? 'active' : ''}
            onClick={() => {
              setProvider(k)
              setPreview(null)
            }}
          >
            {providerNames[k]}
          </button>
        ))}
      </div>

      {provider === 'folder' && (
        <div className="agentForm">
          <div className="row">
            <input
              placeholder="同步資料夾路徑（例如本機同步資料夾或 NAS）"
              value={folderPath}
              onChange={(e) => setFolderPath(e.target.value)}
            />
            <button
              type="button"
              onClick={async () => {
                const picked = await home.syncPickFolder()
                if (picked) setFolderPath(picked)
              }}
            >
              <FolderOpen />
              選擇
            </button>
          </div>
        </div>
      )}

      {provider === 'github' && (
        <div className="agentForm">
          <div className="row">
            <input
              placeholder="擁有者 (owner)"
              value={ghOwner}
              onChange={(e) => setGhOwner(e.target.value)}
            />
            <input
              placeholder="儲存庫名稱 (repo)"
              value={ghRepo}
              onChange={(e) => setGhRepo(e.target.value)}
            />
            <input
              placeholder="分支"
              value={ghBranch}
              onChange={(e) => setGhBranch(e.target.value)}
              style={{ maxWidth: 96 }}
            />
          </div>
          <div className="row">
            <input
              type="password"
              placeholder="GitHub Personal Access Token（僅存本機，不同步）"
              value={ghToken}
              onChange={(e) => setGhToken(e.target.value)}
            />
          </div>
          <label className="permCheck">
            <input
              type="checkbox"
              checked={ghPrivate}
              onChange={(e) => setGhPrivate(e.target.checked)}
            />
            預設建立並使用私人儲存庫 (Private Repo)
          </label>
        </div>
      )}

      {provider === 'gdrive' && (
        <div className="agentForm">
          <div className="row">
            <input
              placeholder="Google Drive 資料夾名稱"
              value={gdFolderName}
              onChange={(e) => setGdFolderName(e.target.value)}
            />
          </div>
          {gdAuth?.available ? (
            <div className="setting">
              <span role="status">
                {signingIn
                  ? '請在瀏覽器完成 Google 登入…'
                  : gdAuth.signedIn
                    ? `已登入 ${gdAuth.accountName}`
                    : '尚未登入，連接時會自動開啟瀏覽器'}
              </span>
              <div className="syncToolbar">
                {signingIn ? (
                  <button type="button" onClick={() => void home.syncGDriveCancelLogin()}>
                    <X />
                    取消登入
                  </button>
                ) : (
                  <button type="button" disabled={working} onClick={handleSignIn}>
                    {gdAuth.signedIn ? '重新登入或更換帳號' : '使用 Google 登入'}
                  </button>
                )}
                {gdAuth.signedIn && !signingIn && (!status || status.provider === 'none') && (
                  <button
                    type="button"
                    disabled={working}
                    onClick={async () => {
                      await home.syncDisconnect()
                      setGdAuth({ ...gdAuth, signedIn: false, accountName: '' })
                      setPreview(null)
                    }}
                  >
                    登出
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="warnBox">
              <AlertTriangle />
              <div>
                <strong>此版本尚未啟用 Google 登入</strong>
                <small>建置時需要 google-oauth.json，設定方式見 docs/development/google-oauth.md。</small>
              </div>
            </div>
          )}
        </div>
      )}

      {localOnly.length > 0 && (
        <div className="warnBox">
          <HardDrive />
          <div>
            <strong>{localOnly.length} 個原檔僅在這台裝置，沒有雲端副本</strong>
            <small>名稱與說明等資訊仍會同步。</small>
            <ul className="assetList">
              {localOnly.map((a, i) => (
                <li key={i}>
                  {a.name}（{formatBytes(a.size || 0)}）{a.state === 'uploading' && '— 背景上傳中'}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {provider !== 'none' && (
        <>
          <div className="setting">
            <span>附件下載模式</span>
            <select
              aria-label="附件下載模式"
              value={downloadMode}
              onChange={async (e) => {
                const mode = e.target.value as SyncDownloadMode
                setDownloadMode(mode)
                if (status?.provider !== 'none') {
                  await home.syncUpdateOptions({ downloadMode: mode })
                  await onRefresh()
                }
              }}
            >
              <option value="full">完整下載（預設，超過 100 MB 的原檔除外）</option>
              <option value="on_demand">按需下載（僅下載常駐項目原檔）</option>
            </select>
          </div>
          <label className="permCheck">
            <input
              type="checkbox"
              checked={autoSync}
              onChange={async (e) => {
                setAutoSync(e.target.checked)
                if (status?.provider !== 'none') {
                  await home.syncUpdateOptions({ autoSync: e.target.checked })
                  await onRefresh()
                }
              }}
            />
            編輯後自動同步（離線與暫停時本機仍可正常編輯）
          </label>
          <div className="warnBox">
            <AlertTriangle />
            <div>
              <strong>明文同步風險提示</strong>
              <small>
                同步會傳輸筆記與私密原文及私密標記，不額外加密，且不保證提供者歷史已清除原文。Agent
                憑證、授權與外觀設定不會同步。
              </small>
              {provider === 'github' && (
                <small>
                  GitHub 單檔上限為 50 MB，超過的原檔只保留在本機。刪除檔案後，提交歷史仍會保留其內容。
                </small>
              )}
              <label className="permCheck" style={{ marginTop: 6 }}>
                <input
                  type="checkbox"
                  checked={ackPlaintext}
                  onChange={(e) => setAckPlaintext(e.target.checked)}
                />
                我已了解上述明文同步風險，同意啟用同步
              </label>
            </div>
          </div>

          <div className="syncToolbar">
            <button disabled={working || gdUnavailable} onClick={handlePreview}>
              預覽連接差異
            </button>
            <button
              className="primary"
              disabled={working || !ackPlaintext || gdUnavailable}
              onClick={() => handleConnect('merge')}
            >
              <GitMerge />
              連接並以 ID 合併
            </button>
          </div>
        </>
      )}

      {preview && (
        <div className="tokenBox">
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>初次連接預覽（{providerNames[preview.provider]}）</strong>
            <button onClick={() => setPreview(null)}>
              <X />
            </button>
          </div>
          <small>
            本機獨有: {preview.localOnly.length} · 遠端獨有: {preview.remoteOnly.length} · 雙端皆改:{' '}
            {preview.bothModified.length} · 同名不同 ID（預設合併均保留）:{' '}
            {preview.sameNameDifferentId.length}
          </small>
          <small>
            遠端附件總容量: {formatBytes(preview.assetsTotalBytes)} · 待下載附件:{' '}
            {preview.pendingDownloadAssets} 個（{formatBytes(preview.pendingDownloadBytes)}）
          </small>
          {preview.oversized.length > 0 && (
            <small>
              以下 {preview.oversized.length} 個原檔超過單檔限制，只會保留在這台裝置:{' '}
              {preview.oversized.map((a) => `${a.name}（${formatBytes(a.size)}）`).join('、')}
            </small>
          )}
          {preview.unavailable > 0 && (
            <small>
              有 {preview.unavailable} 個原檔不在這台裝置，也不在此同步來源。若仍存於目前的同步方式，請先下載再切換。
            </small>
          )}
          <div className="syncToolbar">
            <button
              className="primary"
              disabled={working || !ackPlaintext}
              onClick={() => handleConnect('merge')}
            >
              以 ID 合併（預設）
            </button>
            <button
              disabled={working || !ackPlaintext}
              onClick={() => handleConnect('push_overwrite')}
            >
              以本機覆蓋遠端（建復原點）
            </button>
            <button
              className="danger"
              disabled={working || !ackPlaintext}
              onClick={() => handleConnect('pull_overwrite')}
            >
              以遠端覆蓋本機（建復原點）
            </button>
          </div>
        </div>
      )}

      {conflicts.length > 0 && (
        <>
          <h3>
            <AlertTriangle />
            同步衝突 ({conflicts.length})
          </h3>
          <div className="cardList">
            {conflicts.map((c) => (
              <div className="conflictCard" key={c.id}>
                <div>
                  <strong>
                    {c.local?.title || c.remote?.title || '未命名項目'} — {c.reason}
                  </strong>
                  <small>
                    {c.localSource} vs {c.remoteSource} · {when(c.detectedAt)}
                  </small>
                </div>
                {c.blockDiffs.slice(0, 3).map((d, idx) => (
                  <div className="diffRow" key={idx}>
                    <div>
                      <small>本機</small>
                      <code>{d.localText}</code>
                    </div>
                    <div>
                      <small>遠端</small>
                      <code>{d.remoteText}</code>
                    </div>
                  </div>
                ))}
                <div className="syncToolbar">
                  <button
                    onClick={async () => {
                      const res = await home.syncResolveConflict(c.id, { action: 'keep_local' })
                      onLibraryChange(res.library)
                      await onRefresh()
                    }}
                  >
                    保留本機
                  </button>
                  <button
                    onClick={async () => {
                      const res = await home.syncResolveConflict(c.id, { action: 'keep_remote' })
                      onLibraryChange(res.library)
                      await onRefresh()
                    }}
                  >
                    採用遠端
                  </button>
                  <button
                    className="primary"
                    onClick={async () => {
                      const res = await home.syncResolveConflict(c.id, { action: 'keep_both' })
                      onLibraryChange(res.library)
                      await onRefresh()
                    }}
                  >
                    保留兩版
                  </button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      {recoveryPoints.length > 0 && (
        <>
          <h3>
            <RotateCcw />
            覆蓋前復原點 ({recoveryPoints.length})
          </h3>
          <div className="cardList">
            {recoveryPoints.slice(0, 6).map((rp) => (
              <div className="itemCard" key={rp.id}>
                <div>
                  <strong>{rp.reason}</strong>
                  <small>
                    {when(rp.createdAt)} · {rp.noteCount} 筆項目
                  </small>
                </div>
                <button
                  onClick={async () => {
                    try {
                      const res = await home.syncRestoreRecoveryPoint(rp.id)
                      onLibraryChange(res.library)
                      toast.success(`已從復原點 ${rp.id} 還原`)
                      await onRefresh()
                    } catch (e) {
                      onWarn(e instanceof Error ? e.message : '復原失敗')
                    }
                  }}
                >
                  <RotateCcw />
                  還原
                </button>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

export function ExchangeTab({
  externalIssues,
  onLibraryChange,
  onRefresh,
  onWarn,
}: {
  externalIssues: ExternalIssue[]
  onLibraryChange: (lib: Library) => void
  onRefresh: () => Promise<void>
  onWarn: (msg: string) => void
}) {
  const home = window.home
  const [busy, setBusy] = useState(false)
  const [importDraft, setImportDraft] = useState<{
    filePath: string
    format: ExportFormat
    preview: ImportPreview
  } | null>(null)
  const [missing, setMissing] = useState<string[]>([])
  const [policy, setPolicy] = useState<ImportConflictPolicy>('keep_both')

  async function doExport(format: ExportFormat) {
    setBusy(true)
    setMissing([])
    try {
      const res = await home.exportFile(format)
      if (!res.canceled && res.filePath) {
        toast.success(`已匯出 ${format.toUpperCase()} 至 ${res.filePath}`)
        setMissing(res.missing || [])
      }
    } catch (e) {
      onWarn(e instanceof Error ? e.message : '匯出失敗')
    } finally {
      setBusy(false)
    }
  }

  async function pickImport() {
    setBusy(true)
    try {
      const res = await home.importPickAndPreview()
      if (!res.canceled && res.filePath && res.format && res.preview) {
        setImportDraft({ filePath: res.filePath, format: res.format, preview: res.preview })
      }
    } catch (e) {
      onWarn(e instanceof Error ? e.message : '無法預覽匯入檔案')
    } finally {
      setBusy(false)
    }
  }

  async function executeImport() {
    if (!importDraft) return
    setBusy(true)
    try {
      const { result, library } = await home.importExecute(
        importDraft.filePath,
        importDraft.format,
        policy,
      )
      onLibraryChange(library)
      setImportDraft(null)
      if (result.warnings.length) onWarn(result.warnings.slice(0, 5).join('；'))
      toast.success(
        `匯入完成: 新增 ${result.importedNotes} 篇筆記、${result.importedFiles} 個檔案、${result.importedFolders} 個資料夾` +
          (result.overwritten ? `、覆蓋 ${result.overwritten} 筆` : '') +
          (result.skipped ? `、略過 ${result.skipped} 筆` : ''),
      )
      await onRefresh()
    } catch (e) {
      onWarn(e instanceof Error ? e.message : '匯入失敗')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="adminPane">

      <h3>
        <Download />
        匯出筆記與檔案
      </h3>
      <small>
        Markdown 保證文字可讀；JSON 保留完整結構與私密標記，但不含原檔；ZIP 另含所有附件與檔案的原檔，可完整匯入另一台裝置。
      </small>
      <div className="syncToolbar">
        <button disabled={busy} onClick={() => doExport('markdown')}>
          匯出 Markdown (.md)
        </button>
        <button disabled={busy} onClick={() => doExport('json')}>
          匯出 JSON (.json)
        </button>
        <button className="primary" disabled={busy} onClick={() => doExport('zip')}>
          匯出 ZIP（含原檔）
        </button>
      </div>
      {missing.length > 0 && (
        <div className="warnBox" id="export-missing">
          <AlertTriangle />
          <div>
            <strong>有 {missing.length} 個原檔不在這台裝置，未放入 ZIP</strong>
            <small>名稱與說明仍已匯出。下載原檔後重新匯出即可補齊。</small>
            <ul className="assetList">
              {missing.map((name, i) => (
                <li key={i}>{name}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <h3>
        <Upload />
        匯入筆記與檔案（匯入前預覽衝突與遺失引用）
      </h3>
      <div className="syncToolbar">
        <button disabled={busy} onClick={pickImport}>
          選擇檔案並預覽（.md / .json / .zip）
        </button>
      </div>

      {importDraft && (
        <div className="tokenBox">
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>匯入預覽（{importDraft.format.toUpperCase()}）</strong>
            <button onClick={() => setImportDraft(null)}>
              <X />
            </button>
          </div>
          <small>
            筆記: {importDraft.preview.newNotes} 篇 · 檔案: {importDraft.preview.newFiles} 個 · 資料夾:{' '}
            {importDraft.preview.newFolders} 個 · 原檔: {importDraft.preview.assetCount} 個
          </small>
          <small>
            ID 衝突: {importDraft.preview.idConflicts.length} · 同名衝突:{' '}
            {importDraft.preview.nameConflicts.length} · 遺失引用:{' '}
            {importDraft.preview.missingRefs.length}
          </small>
          {importDraft.preview.missingRefs.length > 0 && (
            <small>
              遺失引用項目:{' '}
              {importDraft.preview.missingRefs
                .slice(0, 5)
                .map((r) => `${r.noteTitle} (${r.kind}: ${r.target})`)
                .join('、')}
            </small>
          )}
          <div className="setting">
            <span>ID 衝突處理方式</span>
            <select
              value={policy}
              onChange={(e) => setPolicy(e.target.value as ImportConflictPolicy)}
            >
              <option value="keep_both">保留兩版（衝突項目配發新 ID）</option>
              <option value="skip">略過衝突項目</option>
              <option value="overwrite">覆蓋既有項目（自動建立復原點）</option>
            </select>
          </div>
          <div className="syncToolbar">
            <button className="primary" disabled={busy} onClick={executeImport}>
              確認匯入
            </button>
            <button onClick={() => setImportDraft(null)}>取消</button>
          </div>
        </div>
      )}

      <h3>
        <Database />
        本機索引與外部 JSON 監控
      </h3>
      <div className="setting">
        <span>重建 SQLite 搜尋索引（不影響筆記內容、關聯與 Agent 權限）</span>
        <button
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            try {
              const res = await home.rebuildIndex()
              toast.success(`已重建 SQLite 搜尋索引，共索引 ${res.indexedNotes} 篇筆記。`)
            } catch (e) {
              onWarn(e instanceof Error ? e.message : '重建索引失敗')
            } finally {
              setBusy(false)
            }
          }}
        >
          <RefreshCw />
          重建索引
        </button>
      </div>

      {externalIssues.length > 0 && (
        <>
          <h4>外部檔案異常紀錄 ({externalIssues.length})</h4>
          <div className="cardList">
            {externalIssues.map((issue) => (
              <div className="itemCard" key={issue.id}>
                <div>
                  <strong>{issue.reason}</strong>
                  <small>
                    {issue.filePath} · {when(issue.at)}
                  </small>
                </div>
                <button
                  onClick={async () => {
                    await home.externalDismissIssue(issue.id)
                    await onRefresh()
                  }}
                >
                  已知悉
                </button>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
