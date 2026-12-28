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

手動執行，由流程建立標籤:

```powershell
npm version minor --no-git-tag-version
git commit -am "發布新版本"
git push
gh workflow run release.yml --ref main
```

最後一步也可在 GitHub 的 Actions 頁面操作。

或自行建立並推送標籤:

```powershell
npm version minor
git push --follow-tags
```

修正版將 `minor` 改為 `patch`，預先發布版改為完整版本，例如 `0.6.0-beta.1`。

失敗時先看 Actions 紀錄，視窗測試的截圖保留 7 天。若是暫時性錯誤，直接重新執行失敗的工作。需要改程式時，修正後發布下一個修正版，不移動已推送的標籤。

## 限制

- 只產出 Windows x64 的 ZIP，沒有安裝程式、簽章或自動更新。
- 私有儲存庫的 Releases 只有具存取權的帳號能下載，Windows 執行時間也會計入 Actions 額度。
