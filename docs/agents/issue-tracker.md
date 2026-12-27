# 本機 Markdown 議題追蹤

每個功能使用獨立目錄 `.scratch/<功能代稱>/`。發布時按需建立目錄。

- 規格放在 `spec.md`。
- 每張任務單各用一個 `issues/<NN>-<簡稱>.md`，從 `01` 開始編號。
- 在檔案開頭以 `Status:` 記錄分類，標籤見 `triage-labels.md`。
- 在 `## Comments` 下方依時間順序追加留言。
- 讀取任務單時，依路徑或功能目錄內的編號查找。

## /wayfinder 探索流程

- 在功能目錄的 `map.md` 記錄筆記、既有決策和待釐清事項。
- 每個問題各用一張任務單，正文寫明問題。`Type:` 可填 `research`、`prototype`、`grilling` 或 `task`。
- 探索單使用獨立的 `Status:` 狀態。以 `Blocked by: 01, 02` 列出相依任務，全部 `resolved` 後才可開始。
- 從尚未解決、未受阻且無人認領的任務中，選編號最小的一張。先寫入 `Status: claimed` 並儲存，再開始工作。
- 完成時在 `## Answer` 下追加答案，改為 `Status: resolved`，並將摘要和連結加入 `map.md` 的既有決策。
