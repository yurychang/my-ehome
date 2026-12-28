# 發布流程

`.github/workflows/release.yml` 負責驗證與發布。

| 觸發 | 發布的版本 |
| --- | --- |
| 在 `main` 手動執行 | 依 `package.json` 的版本自動建立 `v*` 標籤。該標籤已存在時停止 |
| 推送 `v*` 標籤 | 該標籤，須與 `package.json` 的版本一致 |

兩者都先執行型別檢查、打包、單元測試，以及對打包版的全部視窗測試。全部通過才將測過的 ZIP 與 SHA-256 發布到 GitHub Releases。推送 `main` 或開 PR 不會觸發。

## 首次設定

發布版需要 Google OAuth 用戶端才能登入 Google Drive。在專案根目錄放好 `google-oauth.json` 後 (見 [Google 登入用戶端設定](google-oauth.md))，用 PowerShell 存入儲存庫的 Actions secrets:

```powershell
$google = (Get-Content google-oauth.json -Raw | ConvertFrom-Json).installed
gh secret set EHOME_GOOGLE_CLIENT_ID --body $google.client_id
gh secret set EHOME_GOOGLE_CLIENT_SECRET --body $google.client_secret
```

缺少任一項時會停止發布。

## 發布新版本

在 `main` 提交所有變更後執行:

```powershell
npm run release -- minor
```

| 參數 | 作用 |
| --- | --- |
| `patch`、`minor`、`major` | 遞增版本後發布 |
| `0.6.0-beta.1` | 指定版本。含連字號時標為預先發布版 |
| 不帶參數 | 發布 `package.json` 目前的版本，也用於推送失敗後重試 |
| `--dry-run` | 只檢查，不變更也不推送 |

指令會確認分支、工作區、遠端進度與 Actions secrets，再更新版本、建立標籤，並推送 `main` 與標籤。需要已登入的 [GitHub CLI](https://cli.github.com/)。

不用這個指令時，也可在 GitHub 的 Actions 頁面從 `main` 手動執行，或用 `gh workflow run release.yml --ref main`。版本須先更新並推送。

失敗時先看 Actions 紀錄，視窗測試的截圖保留 7 天。若是暫時性錯誤，直接重新執行失敗的工作。需要改程式時，修正後發布下一個修正版，不移動已推送的標籤。

## 程式內更新

打包版啟動時與之後每 6 小時查詢本儲存庫的最新正式版本 (`src/updater.ts`)。有新版本時，側欄與「設定」顯示更新按鈕。按下後:

1. 下載 `My-EHome-win-x64.zip`，比對 `SHA256SUMS.txt`，解壓縮到使用者資料目錄的 `update/`。
2. 各視窗儲存後關閉，停止本機核心。
3. PowerShell 覆蓋安裝資料夾中同名的項目並重新開啟程式。失敗時還原舊版，下次啟動顯示原因。

發布時須注意:

- 儲存庫必須公開，程式不帶任何 GitHub 憑證。
- 兩個下載檔的名稱與 ZIP 內的 `My EHome` 資料夾名稱不可改，否則舊版無法更新。
- 預先發布版不會提供給使用者。
- SHA-256 只能發現下載損毀，沒有簽章可驗證來源。

## 限制

- 只產出 Windows x64 的 ZIP，沒有安裝程式與簽章。
