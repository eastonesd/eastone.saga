# 東石數位 DPF：工作交接（2026-11-12）

> 給新的 Claude 工作階段。請先完整讀完本文件，再開始任何修改。
> 專案企劃書：AI Digital Product Factory（AIDPF）MVP 1.0。Phase 0 技術評估報告：https://claude.ai/artifact/U2oZgbZQZsREJP7aeARMgq

---

## 0. 開場指令（直接貼給新工作階段）

```
請讀取 GitHub repo eastonesd/eastone.dpf 的 docs/HANDOFF.md，依照裡面的「使用者偏好」與「工作規則」，
從「下一步：Phase 4」開始。每完成一個階段，依企劃書第十章的 8 項格式回報。
```

---

## 1. 使用者偏好（必須遵守）

| 項目 | 規則 |
| --- | --- |
| 語言 | **只用繁體中文回覆**，不要用英文（使用者看不懂英文，英文也浪費 token） |
| 稱呼與語氣 | 稱呼「葉里克先生」；精準、簡潔，直接給解法 |
| 操作方式 | 使用者**不打終端機指令**。所有例行操作都要能用「雙擊 bat」或 GitHub Desktop 完成 |
| 程式碼同步 | 直接推送到 `main`，不要開 PR 讓使用者手動合併；使用者用 GitHub Desktop 按「Pull origin」 |
| 本機位置 | `C:\Users\krfin\Documents\GitHub\eastone.dpf`（Windows 11，ASUS 筆電：i7-12700H、16GB RAM） |
| 啟動與停止 | 雙擊 `START.bat`／`STOP.bat`（也可用「建立桌面捷徑.bat」建立的桌面捷徑） |
| 錯誤回報 | 使用者會拍螢幕截圖；錯誤訊息常被截斷，請依行號與上下文推斷，必要時請他往上捲 |

---

## 2. 工作規則（踩過的坑）

1. **開工前先同步**：其他工作階段也會改這個 repo（例如 A.R.T.H.U.R. 收件匣、PWA、介面）。動手前一律 `git fetch` 並以 `origin/main` 為準。
2. **雲端工作環境的限制**：無法下載 Docker Hub 映像、WordPress、WooCommerce（wordpress.org 與 GitHub 封存檔被擋）。
   - 測試方式：本機 PostgreSQL 16（`/usr/lib/postgresql/16/bin`）＋模擬服務＋Playwright 內建的 Chromium（`/opt/pw-browsers/chromium-*/chrome-linux64/chrome`）。
   - 有 PHP 可用，可用來驗證 WooCommerce 相關的 PHP 邏輯（見 `app/test/wc_oauth_verify.php`）。
   - 真實的 WordPress／WooCommerce／Docker 驗證，只能請使用者在本機跑。
3. **`.env` 不進 Git**。資料庫密碼一旦建立就不能改（Docker 資料區只認第一次的密碼）。
   - Docker Compose 專案名固定為 `aidpf`（資料區：`aidpf_postgres-data`、`aidpf_mariadb-data`、`aidpf_wordpress-data`、`aidpf_app-files`），與資料夾名稱無關。
   - `START.bat` 已有防呆：資料夾沒有 `.env` 但 Docker 已有資料庫時會停止並提示，不會產生對不上的新密碼。
4. **`.env.example` 的兩組管理員密碼是使用者刻意填入的真實值**，不要改回佔位文字。
5. **Claude API**：`claude-sonnet-5-5` **不支援** `tool_choice` 強制指定工具。結構化輸出一律用 `output_config.format`（`json_schema`），schema 需經 `strictSchema()`（加 `additionalProperties:false`、移除 minItems 等）。
6. **中文 Markdown**：必須使用 `markdown-it-cjk-friendly`（否則「**粗體。**」會印出星號），並開 `breaks: true`。轉檔服務與後台預覽都要一致。
7. **PDF**：Chromium 命令列 `--print-to-pdf` 在受限網路會卡住，已改用 `puppeteer-core`（停用 JS、阻擋所有外部請求）。
8. **WooCommerce**：
   - 內部以 HTTP 呼叫，必須用 **OAuth 1.0a（HMAC-SHA256）**，簽章基底用 WordPress 的 `home_url`（`http://localhost:8080`），不是容器內部網址。
   - API 金鑰由 `wordpress/aidpf-setup.php` 自動建立，存在 `wp-content/aidpf-private/wc-api.php`（第一行 `<?php exit; ?>`，第二行 JSON）。
   - **不要呼叫 `WC_Install::create_files()`**（在 wp-cli 下會拋例外）。
   - 數位檔案放在 `uploads/woocommerce_uploads/aidpf/`（已登記為核准下載目錄，`deny from all`）。
9. **Windows 換行**：`.bat`、`.ps1` 必須 CRLF；`.ps1` 必須 UTF-8 **含 BOM**（PowerShell 5.1 才能正確讀中文）；寫回 `.env` 用 LF。
10. **使用者電腦的資料夾授權**：以「單獨資料夾」連線授權的資料夾，根目錄無法被改名或刪除；需要時請授權其上層資料夾。

---

## 3. 目前狀態

| 階段 | 狀態 | 說明 |
| --- | --- | --- |
| Phase 0 技術評估 | ✅ 完成 | 決策：自建整合服務；Activepieces 延到 Phase 4（選用）；金流用綠界官方外掛 |
| Phase 1 開發環境 | ✅ 完成 | Docker Compose 5 服務、登入、健康檢查 |
| Phase 2 AI 商品生產 | ✅ 完成 | 企劃→逐章生成→審核→PDF；第一件商品成本約 US$0.45 |
| Phase 3 商店上架與交付 | ✅ 完成 | 建立草稿→人工確認→上架；銀行轉帳測試購買：完成訂單後才可下載（使用者已驗證） |
| Phase 4 行銷與營運 | ⏭ 下一步 | 見第 5 節 |
| Phase 5 正式上線 | ⏳ 未開始 | 見第 6 節 |

### 架構

```
管理者 → 管理後台（app，Node 22＋TypeScript＋Fastify，:3000）
            ├─ PostgreSQL 16：商品狀態、企劃版本、章節版本、AI 呼叫紀錄、任務佇列、檔案、稽核紀錄
            ├─ converter（Chromium＋Noto CJK＋puppeteer-core）：Markdown → PDF
            ├─ Claude API（output_config 結構化輸出）
            └─ WooCommerce REST API（OAuth 1.0a）
顧客 → WordPress＋WooCommerce＋綠界外掛（:8080）← MariaDB 11.4
LINE → A.R.T.H.U.R.（arthur-hub）→ app/src/arthurInbox.ts（每分鐘領取需求、建立商品並產生企劃）
```

### 主要檔案

| 檔案 | 內容 |
| --- | --- |
| `docker-compose.yml` | 服務定義；`wp-setup` 為一次性設定（profile: setup） |
| `scripts/start.ps1` | START.bat 主體：檢查 Docker、產生／合併 .env、啟動、wp-setup、開啟後台 |
| `wordpress/setup.sh`、`wordpress/aidpf-setup.php` | WordPress／WooCommerce／綠界外掛安裝與商店連線設定（可重複執行） |
| `app/src/studio.ts` | 商品生產流程與狀態轉換、背景任務處理 |
| `app/src/jobs.ts` | PostgreSQL 任務佇列（dedupe、退避重試、可重試判斷） |
| `app/src/ai.ts`、`app/src/prompts.ts` | Claude 呼叫、模擬模式、成本估算、提示詞（含版本號） |
| `app/src/store.ts`、`app/src/woocommerce.ts` | 商店草稿、上架／下架、OAuth 簽章 |
| `app/src/studioViews.ts`、`app/src/studioRoutes.ts` | 商品工作室頁面與路由 |
| `app/src/arthurInbox.ts` | LINE 收件匣整合（其他工作階段建立） |
| `app/migrations/*.sql` | 001 初始、002 生產、003 商店 |

### 商品狀態

`idea → planning → draft → review → approved → ready → published`（`archived` 尚未使用）
- 未核准的企劃不能進入製作；送審後內容鎖定；上架必須勾選確認；下架後已購買顧客仍可下載。

### 測試

```bash
# 雲端環境：先啟動本機 PostgreSQL（埠 55432），再跑：
cd app && CHROMIUM_PATH=/opt/pw-browsers/chromium-*/chrome-linux64/chrome \
  TEST_DATABASE_URL=postgres://aidpf@127.0.0.1:55432/aidpf_test npm test   # 目前 45 項全過
cd converter && CHROMIUM_PATH=... npm test                                  # 6 項全過
```

### 設定（`.env`）

`ANTHROPIC_API_KEY`（已填）、`AI_MODEL=claude-sonnet-5-5`、`AI_MOCK=false`、`ARTHUR_INBOX_URL/TOKEN`（`.env.arthur` 合併）。商店金鑰不在 `.env`。

---

## 4. 待處理的內容與技術債

| 項目 | 說明 | 時機 |
| --- | --- | --- |
| 第一件商品第 10 章「個資法」 | 只有【待查證】提示，沒有內容；屬使用者專業，需他撰寫或確認 | Phase 5 前 |
| 試算表範本 | 書中多次引用「範本連結」「本週跟進分頁」但不存在；使用者決定暫不做 | Phase 5 前要決定 |
| 第一件商品範例年份 | 寫成 2025（已核准鎖定）；新商品已修正 | 視需要重做 |
| 已上架商品無法更新 PDF | 需先下架、重新產生、再上架 | 可在 Phase 4 改善 |
| 空資料夾 | `Documents\GitHub\aidpf`、`Desktop\aidpf` 是空的，可直接刪除 | 隨時 |
| 銀行轉帳付款 | 目前為測試用而啟用，正式上線前決定是否保留 | Phase 5 |

---

## 5. 下一步：Phase 4 行銷與營運功能

### 5.1 AI 行銷文案（企劃書模組 F）

- 對**已上架**商品產生：商品介紹文案、IG Reels 腳本、Facebook 貼文、商品宣傳短文、免費資源下載頁文案、電子郵件行銷草稿。
- 每種文案獨立生成、可單獨重新生成、手動修改、保留版本（比照章節）。
- **只生成與人工審核**，不串接社群 API、不自動發布；提供「複製」按鈕即可。
- 沿用：任務佇列、`ai_calls` 成本紀錄、提示詞版本號、`output_config` 結構化輸出、今天日期注入。
- 內容只能根據已核准的企劃與商品內容；不得捏造使用者見證、銷售數字、媒體報導。

### 5.2 營運儀表板（企劃書模組 G）

- 從 WooCommerce 讀取訂單（REST `GET /orders`，OAuth 簽章同上）：已完成訂單數、營業額、退款金額、商品銷售排行。
- AI 成本：AI 呼叫次數、總成本、每件商品平均製作成本（已有 `ai_calls`）。
- **真實交易與估算數據必須分開標示**；營業額不可當淨利。估算毛利 = 營業額 − 金流手續費（估算，費率可設定）− AI 成本。
- 數字以真實資料為準，不得用假資料填畫面；沒有資料就顯示空狀態。

### 5.3 Phase 4 驗收

- 管理者能對一件已上架商品產生、修改並複製至少 3 種行銷文案。
- 儀表板能顯示 Phase 3 測試訂單的真實金額與 AI 成本，並清楚區分「真實」與「估算」。
- 測試：文案未審核不能標為可用；訂單讀取失敗時顯示錯誤而非 0。

### 5.4 選用：Activepieces

Phase 0 決定延後。只有在需要串接 Email／Google Sheets／社群排程時，才以 webhook 從整合服務觸發，負責「對外通知」，不管商品狀態。

---

## 6. Phase 5 正式上線

### 需要使用者先決定

1. 主機：雲端 VPS（建議 2 vCPU／4GB，約每月新台幣 400–800 元）或其他方案
2. 網域名稱
3. 綠界特店：以個人或公司申請；電子發票開立方式
4. 數位商品退款政策；正式售價幣別（新台幣或美元）

### 工作項目

- 正式環境部署（同一份 Compose）、HTTPS、`COOKIE_SECURE=true`、`WP_PUBLIC_URL` 改為正式網址（OAuth 簽章與下載網址會跟著變）
- **綠界測試環境完整驗證**：付款通知（ReturnURL）需要公開網址，本機無法測；正式機上先用綠界測試特店驗證，再切正式
- 金流重複通知不會重複處理訂單；未付款訂單拿不到下載連結
- 資料庫與檔案備份，並**實際還原一次**驗證
- 安全檢查：速率限制、稽核紀錄、密鑰只在環境變數
- 第一款商品上架，完成第一筆**真實、非測試**訂單，並確認顧客收到正確商品

### 企劃書「最低驗收測試」對照

| 測試 | 狀態 |
| --- | --- |
| AI API 失敗時可正確提示與重試 | ✅ |
| 文件轉換後可以正常開啟 | ✅ |
| 審核前商品不能正式發布 | ✅ |
| 重複執行任務不會產生重複商品 | ✅ |
| 未付款訂單不能取得下載權限 | ✅（WooCommerce 原生，使用者已驗證） |
| 付款成功後能正確交付商品 | ✅（銀行轉帳＋手動完成） |
| 金流重複通知不會重複處理訂單 | ⏳ Phase 5（綠界） |
| 商品檔案無法透過未授權公開網址取得 | ✅（deny from all＋WooCommerce 下載） |
| 備份資料可成功還原 | ⏳ Phase 5 |

---

## 7. 每階段完成時的回報格式（企劃書第十章）

1. 已完成的功能　2. 實際修改的檔案　3. 主要技術與套件版本　4. 可重現的啟動方式
5. 測試方法與結果　6. 尚未完成的功能　7. 已知問題與風險　8. 下一階段建議

用繁體中文、精簡；使用者需要操作的部分寫成「按哪裡、雙擊什麼」，不要叫他打指令。
