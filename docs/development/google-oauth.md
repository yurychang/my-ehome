# Google 登入用戶端設定

Google 要求每個程式先註冊自己的 OAuth 用戶端。開發者只需設定一次，使用者只會看到瀏覽器登入畫面。

1. 在 [Google Cloud Console](https://console.cloud.google.com/) 建立專案，並啟用 Google Drive API。
2. 設定 OAuth 同意畫面，使用者類型選「外部」，範圍加入 `https://www.googleapis.com/auth/drive.file`。
3. 將發布狀態改為「正式版」。停在「測試」時，登入會在 7 天後失效。
4. 建立 OAuth 用戶端 ID，類型選「桌面應用程式」，下載 JSON。
5. 將 JSON 存成專案根目錄的 `google-oauth.json`，再執行 `npm start` 或 `npm run package`。

`google-oauth.json` 已列入 `.gitignore`。也可改用環境變數 `EHOME_GOOGLE_CLIENT_ID` 與 `EHOME_GOOGLE_CLIENT_SECRET`。

用戶端資訊會寫入建置結果。桌面程式無法保密 client secret，安全性由 PKCE 與 loopback 位址提供。

所有裝置必須使用同一個 Google Cloud 專案的用戶端，否則 `drive.file` 權限看不到彼此建立的檔案。
