Status: ready-for-agent

# My EHome 產品規格

本規格整理 Q1 至 Q118 的決議。適用 Windows 個人桌面版，產品決策已確認，實作與驗收另行追蹤。以後輪明確修訂為準。原型驗證互動，不能作為後端功能通過驗收的證據。

## 先看使用情境

使用者離線打開「旅行」資料夾，在「東北角散步」貼入照片與訂房訊息。選取訂房代碼後設為私密。使用者以代碼搜尋能跳回原段，普通 Agent 僅能看到佔位符。Agent 在圖片下插入行車說明，保留私密文字。連線後，另一台電腦取得完整原文。若兩邊都改過同一段，保留兩版供選擇。

## 閱讀路徑

| 工作 | 依據 |
| --- | --- |
| 界定產品 | [定位](../../docs/product/vision.md) · [詞彙表](../../GLOSSARY.md) · [決策追溯](../../docs/product/decisions.md) |
| 規劃交付 | [需求](../../docs/product/requirements.md) · [路線圖](../../docs/product/roadmap.md) |
| 設計操作 | [介面流程](../../docs/design/ui-ux.md) · [視覺規則](../../docs/design/design-system.md) |
| 實作核心 | [架構](../../docs/architecture/overview.md) · [資料模型](../../docs/architecture/data-model.md) · [權限](../../docs/architecture/privacy.md) · [同步](../../docs/architecture/sync.md) |
| 串接 Agent | [REST](../../docs/api/overview.md) · [MCP](../../docs/api/mcp.md) · [CLI](../../docs/api/cli.md) |
| 驗證產品 | [里程碑](../../docs/development/milestones.md) · [驗收案例](../../docs/development/acceptance-criteria.md) |

## 交付界線

MVP 涵蓋 P1 至 P3。P4、P5 為後續交付，提前在原型展示的操作仍以路線圖為準。首版不用登入 My EHome，亦不要求註冊同步服務。直接讀取原始檔案可見私密原文，請使用虛構資料驗證。

## Comments

- 已確認先完成規格，再以可互動原型驗證布局、編輯與隱私流程。
