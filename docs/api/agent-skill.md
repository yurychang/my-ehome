# My EHome Agent 操作指南 (Skill)

本文件提供外部 Agent（如 Codex、Claude Code、Antigravity）操作 **My EHome** 本機核心的標準工作流程、介面契約與安全規範。

## 1. 連線與身分驗證

- 本機核心僅監聽回環位址 `127.0.0.1`（預設連接埠 `47831`，實際位址寫入資料目錄下的 `.local/core.json`）。
- 使用者須於桌面版 **設定 → Agent 權限** 建立專屬 Agent 並取得一次性的 `Bearer` 憑證。
- 憑證不可寫入命令列參數或公開檔案，建議以環境變數 `EHOME_TOKEN` 或 `ehome auth set-profile`（由標準輸入讀取）設定。
- 所有請求的身分由憑證決定，禁止於請求主體指定操作者欄位。

## 2. 標準工作流程

1. **探索能力**: 先呼叫 `GET /api/v1/capabilities`（或 MCP `capabilities`、`ehome capabilities --json`）確認自身角色、授權資料夾、私密權限與大量操作確認門檻（預設 `5`）。
2. **定位筆記**: 先用 `search_notes` / `POST /api/v1/search` 或 `list_folders` 找到目標筆記 ID。
3. **先讀大綱再讀區塊**: 先以 `format=outline` 讀取筆記結構，只針對需要編輯的區塊呼叫 `read_block` 取得最新 `revision`。
4. **精準修改**: 修改區塊時務必攜帶 `If-Match: "<revision>"` 與 `Idempotency-Key`，避免覆蓋其他人的編輯或重複寫入。
5. **批次與復原**: 多筆變更請先執行 `mode: "dry_run"` 取得 `previewId` 與影響評估，再送出 `atomic` 或 `best_effort`。若達大量操作門檻，核心會回傳 `202 pending_approval`，須等待使用者於桌面版確認。

## 3. 私密內容與佔位符規範

- 無 `readPrivate` 權限時，核心會將私密文字投影為 `[PRIVATE:pXXXXXXXX]`，私密圖片為 `[PRIVATE_IMAGE:pXXXXXXXX]`，私密附件為 `[PRIVATE_FILE:pXXXXXXXX]`。
- 修改含私密區段的區塊時，**必須原樣保留每一個佔位符且不可重複、遺漏或跨筆記貼上**，否則核心回傳 `422 PLACEHOLDER_*` 並拒絕寫入。
- 若擁有 `createPrivate` 但沒有 `readPrivate`，可以建立私密筆記或私密區段，回應只會回傳佔位符而不回顯原文。
- 鎖定的筆記（`locked: true`）禁止所有寫入、刪除與解鎖嘗試。

## 4. MCP 設定範例

```json
{
  "mcpServers": {
    "my-ehome": {
      "command": "node",
      "args": ["<專案路徑>/build/mcp.cjs"],
      "env": {
        "EHOME_TOKEN": "<由桌面端設定產生的 Bearer 憑證>"
      }
    }
  }
}
```

## 5. CLI 常用指令

```powershell
# 透過標準輸入保存憑證
"ehome_xxx" | node build/cli.cjs auth set-profile default

# 探索授權與版本
node build/cli.cjs capabilities --json

# 搜尋與讀取大綱
node build/cli.cjs search "東北角" --limit 5 --json
node build/cli.cjs note read <noteId> --format outline --json

# 讀取區塊並精準取代文字
node build/cli.cjs block read <noteId> <blockId> --json
node build/cli.cjs block replace-text <noteId> <blockId> --match "中午" --with "下午三點" --revision <rev> --json

# 批次預覽、執行與復原
node build/cli.cjs batch apply changes.json --mode dry_run --json
node build/cli.cjs batch apply changes.json --mode atomic --json
node build/cli.cjs batch undo <batchId> --json

# 獨立檔案: 放入與取代（取代後嵌入會跟著更新）
node build/cli.cjs file add 機票.pdf --folder <folderId> --description "去程" --json
node build/cli.cjs file replace <fileId> 新版機票.pdf --revision <rev> --json

# 格式交換（自動套用授權與隱私投影，絕不包含未授權私密原文或私密附件）
node build/cli.cjs export markdown --out notes.md --json
node build/cli.cjs export json --out notes.json --json
node build/cli.cjs export zip --out notes.zip --json
node build/cli.cjs import json notes.json --dry-run --json
node build/cli.cjs import zip notes.zip --policy keep_both --json
```

### CLI 結束碼

| 結束碼 | 意義 |
| --- | --- |
| `0` | 成功 |
| `2` | 參數、格式或佔位符錯誤 |
| `3` | 授權失敗、憑證無效或資源不可見 |
| `4` | 修訂衝突、比對歧義或部分失敗 |
| `5` | 達大量操作門檻，等待使用者確認 |
| `6` | 本機核心不可用 |
