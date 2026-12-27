# My EHome

Windows x64 個人筆記桌面版 · Phase 1。可斷網使用，無需帳號。選取的主色、側欄寬度及筆記都會保存在這台電腦。

## 使用

在已建置的專案中開啟 `release/My EHome/My EHome.exe`。若使用 `release/My-EHome-win-x64.zip`，先完整解壓縮，保留程式旁的資源與 DLL 檔。此版沒有簽章及安裝程式。

| 需求 | 操作 |
| --- | --- |
| 新增 | 左上角加號或 Ctrl+N。標題可以留空。 |
| 混合內容 | 空白行按 / 或選「新增區塊」。貼圖、拖入檔案、選取文字套用樣式，或從左邊把手調整順序。 |
| 清單 | 在勾選框按 Tab 或 Shift+Tab 調整層級。筆記選單可隱藏已完成項目。 |
| 整理 | 在筆記樹按右鍵建立子頁面、移動、改名或置頂。拖曳到項目上緣插入同層，拖到中央改變歸屬。 |
| 查找 | Ctrl+K 搜尋正文、標籤與檔名，點結果定位。 |
| 還原 | 從標籤下方的「垃圾桶」還原。預設 30 天，在開啟資料庫時清理到期筆記。可在設定改為永久保留。 |
| 配色 | 左下「設定」選跟隨系統、淺色或深色。六組主色或自訂選色器立即生效。重設外觀會一併重設側欄寬度。 |

## 資料

從「設定 → 開啟資料目錄」可找到資料。每篇筆記、資料夾分別保存於 notes，原始附件按內容去重存於 assets。root.json 記錄目前項目清單及本機偏好。SQLite 搜尋索引位於 .local，開啟時可重建。關閉前會等待儲存，若顯示寫入失敗，請保留視窗、處理空間或權限問題後重試。

本版尚未支援跨裝置同步、API、私密屏蔽或版本歷史。請勿在執行期間以外部工具同時修改資料。刪除筆記不自動清除附件原檔。檔案目前以複製匯入，沒有只引用原始路徑的選項。

## 開發與驗證

Windows x64、Node.js 24 與 npm。安裝後執行下列命令。打包需要 Windows 內建 tar.exe。

```powershell
npm ci
npm run check
npm test
npm start
npm run smoke
npm run package
```

打包後可在獨立 PowerShell 工作階段設定 `$env:PACKAGED='1'` 並執行 `node tests/smoke.mjs`。測試會在 .test-data 建立隔離資料與視窗截圖，沒有連接正式筆記。

[完整規格](.scratch/my-ehome/spec.md) · [路線圖](docs/product/roadmap.md) · [驗收規格](docs/development/acceptance-criteria.md) · [領域詞彙](GLOSSARY.md)

## Phase 0 互動原型

用瀏覽器開啟[互動原型](prototypes/my-ehome/index.html)，可重現[原型驗證紀錄](.scratch/my-ehome/issues/01-workspace.md)中的操作。這份原型保留早期配色與布局，使用範例資料，重新整理後重置。私密遮蔽只供演示，桌面版的實作時程見路線圖。

在「東北角散步」選取「福隆」後點「設為私密」，或將游標移到插圖右上角，將整張圖片設為私密。按 Ctrl+K 搜尋 SEA-2048，切換眼睛圖示後再搜尋，即可比較遮蔽前後的結果。

| 原型參數 | 畫面 |
| --- | --- |
| `?variant=A` | [筆記樹](output/playwright/A.png) |
| `?variant=B` | [摘要瀏覽](output/playwright/B.png) |
| `?variant=C` | [筆記資訊](output/playwright/C.png) |

另見[窄視窗](output/playwright/narrow.png)、[深色介面](output/playwright/dark.png)與[小螢幕排版](output/playwright/mobile.png)。
