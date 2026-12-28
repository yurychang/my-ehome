# MCP 介面

本機透過標準輸入輸出啟動。每個連線映射至一個 Agent，沿用核心授權、交易和錯誤語意。啟動程式不可自動取得本人權限。

| 意圖 | 工具與必要輸入 |
| --- | --- |
| 探索能力 | capabilities，不需要筆記 ID |
| 列出及搜尋 | list_folders、search_notes，接受條件與游標 |
| 閱讀 | read_note 指定 note_id 及格式，read_block 另指定 block_id |
| 建立或改寫 | create_note、edit_block、apply_operations，修改附預期修訂 |
| 附件 | upload_asset、attach_asset、read_asset，使用可見的附件 ID |
| 獨立檔案 | 先 upload_asset，再以 create_file 放入或 replace_file 取代，讀取與搬移沿用筆記工具 |
| 批次與復原 | preview_batch、apply_batch、undo_batch，帶入群組或預覽識別碼 |

## 使用範例

「在住宿說明後插入照片」先搜尋筆記，若同名則確認位置。讀 outline 找到住宿區塊，檢查內容及修訂，取得附件 ID，使用 insert_after。回報新區塊 ID 與復原群組。定位失效時重新讀取，不改成覆寫整篇。

資源 URI 如 ehome://notes/n1 只在當次讀取時驗權。工具描述要指出會否寫入、所需權限、分頁與二次確認。列出可用工具不代表已授權存取特定筆記。
