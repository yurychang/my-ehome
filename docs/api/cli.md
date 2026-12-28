# 命令列

命令名稱採 ehome。每個子命令提供 --help 及 --json。預設連接本機核心，未執行時可按需啟動。使用本機已設定的 Agent 身分，不在參數或輸出攜帶明文憑證。

```powershell
ehome capabilities --json
ehome search "東北角" --limit 5 --json
ehome note read n1 --format outline
ehome block read n1 b1 --json
ehome block replace-text n1 b1 --match "中午" --with "下午三點" --revision r6 --json
ehome batch apply changes.json --mode dry_run --json
ehome batch apply changes.json --mode atomic --json
ehome batch undo group17 --json
ehome file add 機票.pdf --folder f1 --description "去程" --tags "旅行" --json
ehome file replace n9 新版機票.pdf --revision r3 --json
ehome export zip --out notes.zip --json
```

以上為預定契約。另提供 folder、tag、asset、file、note、revision 及 P3 import、export 命令群組。上傳、下載、匯出至檔案與匯入均以串流處理，不受 JSON 25 MB 上限限制。匯出結果的 missingCount 為原檔不在本機而未放入 ZIP 的數量。支援從標準輸入讀取含私密文字的內容，避免寫入命令歷史。

成功結束碼 0，參數或資料錯誤 2，授權失敗 3，衝突 4，待本人確認 5，核心不可用 6。部分成功須回報失敗項目並以非零值結束。JSON 結果只送標準輸出，診斷送標準錯誤，二者均套用隱私規則。
