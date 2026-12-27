# My EHome

Windows x64 個人筆記桌面版 · Phase 3 (MVP)。Local First、Agent Friendly，可斷網使用，無需帳號。支援本機資料夾、GitHub（預設私人庫）與 Google Drive 同步、三方合併與衝突解決、按需附件下載、外部 JSON 自動更新與 Markdown / JSON / ZIP 交換。選取的主色、側欄寬度、Agent 授權與憑證皆僅保存於本機，不會同步至其他裝置。

## 使用

在已建置的專案中開啟 `release/My EHome/My EHome.exe`。若使用 `release/My-EHome-win-x64.zip`，先完整解壓縮，保留程式旁的資源與 DLL 檔。此版沒有簽章及安裝程式。

| 需求 | 操作 |
| --- | --- |
| 新增 | 左上角加號或 Ctrl+N。標題可以留空。 |
| 混合內容 | 空白行按 / 或選「新增區塊」。貼圖、拖入檔案、選取文字套用樣式，或從左邊把手調整順序。 |
| 清單 | 在勾選框按 Tab 或 Shift+Tab 調整層級。筆記選單可隱藏已完成項目。 |
| 整理 | 在筆記樹按右鍵建立子頁面、移動、改名、置頂、封存、鎖定或設為私密。拖曳到項目上緣插入同層，拖到中央改變歸屬。 |
| 私密與隱私模式 | 選取文字點「設為私密」，或由區塊/筆記選單設為私密。右上角眼睛圖示一鍵切換全域隱私模式，遮蔽畫面與搜尋摘要而不重寫原檔。 |
| 版本歷史 | 點右上角「筆記資訊」查看建立者、修改者與版本歷史，可一鍵還原並保留原有紀錄。 |
| 查找 | Ctrl+K 搜尋正文、標籤與檔名，點結果定位。本人可搜尋私密原文。 |
| 還原 | 從標籤下方的「垃圾桶」還原。預設 30 天，在開啟資料庫時清理到期筆記。可在設定改為永久保留。 |
| 配色 | 左下「設定」選跟隨系統、淺色或深色。六組主色或自訂選色器立即生效。重設外觀會一併重設側欄寬度。 |
| Agent 與 API | 左下「設定 → Agent 權限 / 操作紀錄 / API 服務」建立專屬 Bearer 憑證、檢視操作紀錄、審核大量批次或控制本機常駐核心。 |
| 跨裝置同步 | 左下「設定 → 同步」擇一連接本機資料夾、GitHub（預設私人庫）或 Google Drive。支援初次連接預覽、同名不同 ID 保留、單向覆蓋前自動建立復原點、自動/手動同步、暫停、按需下載與衝突解決中心。 |
| 匯入匯出與維護 | 左下「設定 → 匯入匯出」支援 Markdown、JSON、ZIP（含原始附件）匯出與匯入預覽、外部 JSON 異常提示，以及一鍵重建 SQLite 搜尋索引。 |

## Agent 整合（REST / MCP / CLI）

桌面端與外部 Agent 共用獨立常駐的本機核心（僅監聽 `127.0.0.1`），關閉視窗後核心可繼續處理已授權請求，也可於設定中手動停止。完整操作指南見 [Agent 操作指南](docs/api/agent-skill.md)。

- **REST API 與 OpenAPI**: `GET http://127.0.0.1:<port>/api/v1/openapi.json`、`GET /api/v1/capabilities`
- **MCP Stdio 伺服器**: `node build/mcp.cjs`（透過 `EHOME_TOKEN` 或本機設定檔驗證）
- **CLI 命令列**: `node build/cli.cjs capabilities --json`（支援 `search`、`note`、`block`、`folder`、`tag`、`asset`、`revision`、`batch`、`export`、`import`、`auth`、`service`）

## 資料

從「設定 → 開啟資料目錄」可找到資料。每篇筆記與資料夾保存於 `notes/`，原始附件按內容去重存於 `assets/`，不可變修訂存於 `history/`，操作群組存於 `changes/`。`root.json` 記錄共用項目清單、垃圾桶保留期限、刪除紀錄 (tombstones) 與附件描述。SQLite 搜尋索引、本機外觀偏好 (`device-prefs.json`)、Agent 憑證、同步憑證與衝突草稿、覆蓋前復原點、操作紀錄、通知與核心狀態皆位於 `.local/`（絕不參與同步）。

執行期間若以外部工具直接改寫 `notes/*.json`，核心會自動驗證並更新有效 JSON，遇到損壞 JSON 則保留上一有效版並發出通知。刪除筆記不自動清除附件原檔。

## 開發與驗證

Windows x64、Node.js 24 與 npm。安裝後執行下列命令。打包需要 Windows 內建 `tar.exe`。

```powershell
npm ci
npm run check
npm test
npm start
npm run smoke
npm run smoke:p2
npm run smoke:p3
npm run package
```

打包後可在獨立 PowerShell 工作階段設定 `$env:PACKAGED='1'` 並執行 `node tests/smoke.mjs`、`node tests/smoke-phase2.mjs` 與 `node tests/smoke-phase3.mjs`。測試會在 `.test-data` 建立隔離資料與視窗截圖，不影響正式筆記。

[完整規格](.scratch/my-ehome/spec.md) · [路線圖](docs/product/roadmap.md) · [驗收規格](docs/development/acceptance-criteria.md) · [Agent 操作指南](docs/api/agent-skill.md) · [領域詞彙](GLOSSARY.md)

## Phase 0 互動原型

用瀏覽器開啟[互動原型](prototypes/my-ehome/index.html)，可重現[原型驗證紀錄](.scratch/my-ehome/issues/01-workspace.md)中的操作。這份原型保留早期配色與布局，使用範例資料，重新整理後重置。

| 原型參數 | 畫面 |
| --- | --- |
| `?variant=A` | [筆記樹](output/playwright/A.png) |
| `?variant=B` | [摘要瀏覽](output/playwright/B.png) |
| `?variant=C` | [筆記資訊](output/playwright/C.png) |

另見[窄視窗](output/playwright/narrow.png)、[深色介面](output/playwright/dark.png)與[小螢幕排版](output/playwright/mobile.png)。
