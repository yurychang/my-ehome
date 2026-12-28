# 發布流程

`.github/workflows/release.yml` 負責驗證與發布。

| 觸發 | 執行內容 |
| --- | --- |
| 推送 `main`、PR 或手動執行 | 型別檢查、打包、單元測試、對打包版執行全部視窗測試 |
| 推送 `v*` 標籤 | 通過相同檢查後，將測過的 ZIP 與 SHA-256 發布到 GitHub Releases |

## 首次設定

發布版需要 Google OAuth 用戶端才能登入 Google Drive。在專案根目錄放好 `google-oauth.json` 後 (見 [Google 登入用戶端設定](google-oauth.md))，用 PowerShell 存入儲存庫的 Actions secrets:

```powershell
$google = (Get-Content google-oauth.json -Raw | ConvertFrom-Json).installed
gh secret set EHOME_GOOGLE_CLIENT_ID --body $google.client_id
gh secret set EHOME_GOOGLE_CLIENT_SECRET --body $google.client_secret
```

缺少任一項時，標籤發布會直接失敗。一般推送仍會執行，但產出的建置無法登入 Google Drive。

## 發布新版本

```powershell
npm version minor
git push --follow-tags
```

`npm version` 會更新 `package.json` 與 `package-lock.json`、建立提交和標籤。修正版用 `patch`，預先發布版用 `npm version 0.6.0-beta.1`。標籤須與 `package.json` 的版本一致，否則停止發布。

失敗時先看 Actions 紀錄，視窗測試的截圖保留 7 天。若是暫時性錯誤，直接重新執行失敗的工作。需要改程式時，修正後發布下一個修正版，不移動已推送的標籤。

## 限制

- 只產出 Windows x64 的 ZIP，沒有安裝程式、簽章或自動更新。
- 私有儲存庫的 Releases 只有具存取權的帳號能下載，Windows 執行時間也會計入 Actions 額度。
