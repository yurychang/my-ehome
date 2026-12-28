# Agent 介面契約

下列為規格範例，P2 交付可執行的 OpenAPI、MCP、CLI 與操作指南。預設僅監聽回環位址，每個 Agent 以獨立 Bearer 憑證取得權限。P5 區域網路須使用者啟用、加密傳輸及驗證。授權見[私密規則](../architecture/privacy.md)。

| 操作 | /api/v1 下的介面 |
| --- | --- |
| 探索 | GET /capabilities 回傳版本、可用動作、格式、門檻、授權摘要 |
| 資料夾與標籤 | GET、POST /folders 或 /tags，PATCH、DELETE /folders/{id} 或 /tags/{id} |
| 搜尋 | POST /search，接收 query、filter、fields、sort、limit、cursor，只計入可見結果 |
| 筆記 | POST /notes，GET、PATCH、DELETE /notes/{id}，DELETE 移入垃圾桶 |
| 區塊 | GET /notes/{id}/blocks，PATCH /notes/{id}/blocks/{bid}，POST /notes/{id}/operations |
| 附件 | POST /assets，GET /assets/{id}，GET /assets/{id}/content，DELETE /assets/{id} |
| 獨立檔案 | POST /files 以 assetId 放入，PUT /files/{id}/content 取代內容。讀取、改名、說明、搬移與刪除沿用 /notes/{id} |
| 版本 | GET /notes/{id}/revisions，POST /notes/{id}/restore |
| 操作群組 | POST /batches，GET /batches/{id}，POST /batches/{id}/undo |
| 交換與事件 | P3 POST /imports、/exports。P5 GET /changes、/events，POST /webhooks |

上傳大檔案時以原始位元組送至 POST /assets，並在 X-Filename 提供編碼後的檔名。下載支援 Range。JSON 請求與回應的原檔上限為 25 MB。

POST /exports 帶 raw: true 時直接串流檔案，數量放在 X-Note-Count、X-File-Count、X-Asset-Count 與 X-Missing-Count 標頭。POST /imports 可用 application/octet-stream 串流，並將 format、policy、targetFolderId、dryRun 放在查詢參數。匯入內容若只引用雜湊而沒有附上原檔，無權使用與不存在的原檔都以相同方式略過。

讀取筆記支援 format=json、markdown、text、outline。先讀大綱再讀必要區塊。JSON 是精準操作格式。文字格式不表示完整還原能力。

## 實例

取得 n1 的 b1 修訂 r6，文字為「訂房代碼 [PRIVATE:p7]，中午入住」。只將「中午」改為「下午三點」。

```http
PATCH /api/v1/notes/n1/blocks/b1 HTTP/1.1
If-Match: "r6"
Idempotency-Key: sample-operation-17
Content-Type: application/json

{"action":"replace_text","match":"中午","replacement":"下午三點"}
```

成功回傳新修訂、群組 ID 與可見內容。多處命中要求指定範圍。過期修訂回報衝突，重新讀取後再決定。重送同身分同鍵同內容不重複執行。禁止從客戶端指定操作者身分。

## 命令語意

- append、prepend、insert_before、insert_after 以筆記或區塊 ID 定位。replace_text、replace_block、move_block 須指定預期修訂。merge_notes、split_note、duplicate、link_notes、set_property、add_tags 對每個來源和目的地分別驗權。
- mode 為 dry_run 時回傳預估影響及確認需求，atomic 任一失敗不提交，best_effort 逐項回應。復原前比對後繼修改。需要本人確認時回傳待確認狀態，Agent 無權自批。
- 錯誤回傳 code、message、retryable 與安全的修正提示。401 無有效身分、403 動作受限、404 不存在或不可見、409 內容衝突、412 修訂過期、422 格式或佔位符不符。不得回顯敏感原文。
- P5 增量事件帶游標、操作 ID、來源與資源版本。包含新增、修改、移除、標籤、附件、隱私與同步完成。撤權只通知移除曾可見資料。游標失效需重取可見快照。消費者按操作 ID 去重並避開自觸發。
