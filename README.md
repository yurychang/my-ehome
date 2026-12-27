# My EHome

個人多媒體筆記的產品規格與互動原型。正式 Windows 應用程式尚未實作。

- [規格入口](.scratch/my-ehome/spec.md) · [產品路線圖](docs/product/roadmap.md) · [驗收案例](docs/development/acceptance-criteria.md)
- [互動原型](prototypes/my-ehome/index.html) · [原型驗證紀錄](.scratch/my-ehome/issues/01-workspace.md)

## 試用

在檔案總管直接雙擊 `prototypes/my-ehome/index.html`。不需安裝、連網或啟動服務。資料只存在當次頁面中，重新整理會清空編輯。請使用示例資料，隱私遮蔽只在畫面上模擬。

1. 在「東北角散步」選取「福隆」，點「設為私密」。標記會以鎖頭和淡色底顯示。選回已標記的文字即可解除。
2. 點資料夾或頂列的摘要按鈕瀏覽筆記，按右側資訊按鈕查看字數、圖片及私密標記數量。
3. Ctrl+K 搜尋 SEA-2048。切換眼睛圖示後再搜尋，對照本人與畫面遮蔽模式。將游標移至插圖右上，可整張設為私密。
4. 新增筆記，Enter 從標題進正文。空白行按 / 插入勾選框，從區塊左側把手拖曳排序。圖片可以從本機選取或直接貼上。
5. 從頂列收合側欄與摘要列表，也可以收合最愛、資料夾或標籤。拖曳分欄線改變寬度，雙擊恢復。桌面瀏覽器最適合比較三種布局。

## 畫面

| 參數 | 驗證重點 | 截圖 |
| --- | --- | --- |
| ?variant=A | 樹狀目錄配合寬正文 | [筆記樹](output/playwright/A.png) |
| ?variant=B | 資料夾、摘要與正文同時瀏覽 | [摘要瀏覽](output/playwright/B.png) |
| ?variant=C | 核對字數、標籤與私密標記 | [筆記資訊](output/playwright/C.png) |

另見 [窄視窗](output/playwright/narrow.png)、[深色介面](output/playwright/dark.png)與[小螢幕排版檢查](output/playwright/mobile.png)。
