# AIDPF — AI 數位商品工廠

> 115/12/10 起併入東石影音（eastone.saga）的 `dpf/` 資料夾；原 eastone.dpf 專案不再更新。

繁體中文優先的 AI 數位商品生產與銷售系統。AI 負責加速內容生產，商品品質、定價與上架決定都由管理者人工審核。

目前進度：**Phase 4 行銷與營運**（待驗收）。技術選型與架構見 [Phase 0 技術可行性評估報告](https://claude.ai/artifact/U2oZgbZQZsREJP7aeARMgq)。

## 架構

| 服務 | 內容 | 本機網址 |
| --- | --- | --- |
| `app` | 整合服務：管理後台、商品狀態、AI 任務、WooCommerce 串接（Node.js 22 + TypeScript） | http://localhost:3000 |
| `postgres` | 整合服務資料庫（商品狀態、版本、AI 用量、稽核紀錄） | 僅內部 |
| `converter` | 轉檔服務：Chromium + 繁體中文字型，負責產出 PDF | 僅內部 |
| `wordpress` | WordPress + WooCommerce + 綠界官方外掛（PHP 8.3） | http://localhost:8080 |
| `mariadb` | WordPress 資料庫 | 僅內部 |

所有連接埠只綁定 `127.0.0.1`，區網其他電腦無法連入。

## Windows 一鍵啟動（建議）

1. 開啟 Docker Desktop，等左下角顯示 **Engine running**。
2. 雙擊專案資料夾裡的 **`START.bat`**。

第一次執行會在本機隨機產生所有密碼（存在 `.env`），接著建置並啟動服務、安裝 WordPress 與外掛，最後自動開啟管理後台並顯示登入帳密。之後再雙擊只會沿用既有設定重新啟動。要停止服務就雙擊 **`STOP.bat`**（資料會保留）。

## 手動啟動（macOS／Linux 或進階使用）

需要：[Docker Desktop](https://www.docker.com/products/docker-desktop/)（含 Docker Compose）。

```bash
# 1. 取得程式碼
git clone https://github.com/eastonesd/eastone.saga.git
cd eastone.saga/dpf

# 2. 建立設定檔，把每個「請改成…」換成真實值
cp .env.example .env
#    產生隨機密碼：openssl rand -base64 24
#    產生 SESSION_SECRET：openssl rand -hex 32

# 3. 啟動所有服務（第一次需下載映像檔，約 5–10 分鐘）
docker compose up -d --build

# 4. 安裝 WordPress、WooCommerce 與綠界外掛（只需執行一次，重複執行也安全）
docker compose run --rm wp-setup
```

完成後：

- 管理後台：http://localhost:3000 ，用 `.env` 的 `ADMIN_USERNAME`／`ADMIN_PASSWORD` 登入。
- WordPress 後台：http://localhost:8080/wp-admin ，用 `WP_ADMIN_USER`／`WP_ADMIN_PASSWORD` 登入。

`wp-setup` 最後會印出 WooCommerce 與綠界外掛的版本號。請填回 `.env` 的 `WOOCOMMERCE_VERSION`、`ECPAY_PLUGIN_VERSION`，之後重建時就會鎖定同一版本。

## Phase 1 驗收：健康檢查

登入管理後台，「總覽」頁的三張狀態卡都應顯示「正常」：

| 檢查項目 | 正常時顯示 |
| --- | --- |
| PostgreSQL | 版本號與已套用的資料庫遷移數 |
| WordPress + WooCommerce | WooCommerce REST API（wc/v3）已啟用 |
| 轉檔服務 | Chromium 版本，繁體中文字型已就緒 |

也可以用指令檢查：

```bash
docker compose ps          # 每個服務都應是 running / healthy
curl http://localhost:3000/healthz
```

若 WordPress 顯示「需要處理」，通常是還沒執行 `docker compose run --rm wp-setup`。

## 製作商品（Phase 2）

1. 到 [Claude Console](https://platform.claude.com) 建立 API 金鑰並儲值（按用量計費，與 Claude 訂閱方案分開）。
2. 用記事本打開 `.env`，填入 `ANTHROPIC_API_KEY=sk-ant-…`，存檔後雙擊 `START.bat`。
   - 想先免費試流程：改填 `AI_MOCK=true`，產出內容會標註「模擬內容」。
3. 後台「商品」→「新增商品企劃」，依畫面完成四個步驟：

| 步驟 | 您要做的事 | 系統做的事 |
| --- | --- | --- |
| 1. 企劃 | 填寫商品構想 → 產生 AI 企劃 → 修改或重新生成 → 核准 | 1 次 AI 呼叫產生企劃；每次修改另存新版本 |
| 2. 內容 | 逐章檢查，不滿意的章節單獨重新生成或手動修改 → 送出審核 | 每章 1 次 AI 呼叫；每個版本都保留 |
| 3. 審核 | 閱讀全文，確認【待查證】標記 → 核准或退回 | 核准後內容鎖定 |
| 4. 檔案 | 下載 PDF | 產生 A4 繁體中文 PDF，只能登入後下載 |

每次 AI 呼叫都記錄模型、提示詞版本、token 用量與估算成本（商品頁「AI 生成紀錄」與總覽「本月 AI 使用」）。估算依官方牌價計算，實際金額以 Console 帳單為準。

## 上架到商店（Phase 3）

START.bat 會自動完成商店連線：建立整合服務專用的 API 金鑰、受保護的下載資料夾，並啟用測試用的「銀行轉帳」付款。

1. 商品頁「第 5 步：上架到商店」→ 填售價與簡介 →「建立商店草稿」（顧客看不到）。
2. 按「預覽商品頁」或「在 WordPress 編輯」檢查。
3. 勾選確認 →「正式上架」。要停售就按「下架」，已購買的顧客仍可下載。

**測試購買**：用無痕視窗開商品頁下單、選「銀行轉帳」→ 到 WordPress「WooCommerce → 訂單」把訂單改成「完成」→ 顧客的「我的帳號 → 下載」才會出現檔案。未完成付款的訂單拿不到下載連結。

## 行銷文案與營運（Phase 4）

**行銷文案**：已上架商品的頁面最下方「第 6 步：行銷文案」→「產生全部尚未產生的文案」。共 6 種：商品介紹、IG Reels 腳本、Facebook 貼文、宣傳短文、免費資源下載頁、電子郵件草稿。
每種可單獨「重新生成」或「手動修改」（舊版保留）；檢查後按「審核通過，標為可用」才會出現「複製文案」按鈕。內容一修改就要重新審核。文案只產生、不自動發布。

**營運儀表板**：上方選單「營運」。銷售數字直接讀取 WooCommerce 訂單（標「真實數據」）；AI 成本、金流手續費與毛利為推算（標「估算」）。手續費率與匯率在頁面最下方「估算參數」調整。讀不到訂單時會顯示錯誤，不會顯示 0。

## 常用指令

```bash
docker compose logs -f app       # 查看整合服務記錄
docker compose down              # 停止（資料保留）
docker compose down -v           # 停止並刪除所有資料（無法復原）
```

## 開發

```bash
cd app
npm install
npm run typecheck
npm test                                  # 單元測試
TEST_DATABASE_URL=postgres://... npm test # 加上整合測試（會清空該資料庫，勿指向正式環境）
```

## 安全原則

- 密鑰只放在 `.env`（已列入 `.gitignore`），不提交到 Git，不貼進聊天室。
- 管理後台必須登入；登入 cookie 為 HttpOnly、SameSite=Strict，連續失敗 5 次鎖定 15 分鐘。
- 登入、登出與失敗嘗試都寫入稽核紀錄（`audit_log` 資料表）。
- 正式環境（Phase 5）須啟用 HTTPS，並設定 `COOKIE_SECURE=true`。

## 開發階段

| 階段 | 內容 | 狀態 |
| --- | --- | --- |
| Phase 0 | 技術可行性評估 | 完成 |
| Phase 1 | 開發環境、管理後台骨架、健康檢查 | 完成 |
| Phase 2 | AI 商品企劃與內容生成、PDF 輸出、人工審核 | 完成 |
| Phase 3 | WooCommerce 上架、測試付款、數位交付 | 完成（綠界正式回呼需公開網址，於 Phase 5 驗證） |
| Phase 4 | 行銷內容生成、營運儀表板 | 完成（待使用者本機驗收） |
| Phase 5 | 正式部署與第一筆真實交易 | 尚未開始 |
