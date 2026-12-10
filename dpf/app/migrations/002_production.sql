-- Phase 2：商品企劃、內容章節、AI 呼叫紀錄、背景任務、產出檔案

ALTER TABLE products
  ADD COLUMN audience          text NOT NULL DEFAULT '',
  ADD COLUMN product_type      text NOT NULL DEFAULT '',
  ADD COLUMN pain_points       text NOT NULL DEFAULT '',
  ADD COLUMN problem           text NOT NULL DEFAULT '',
  ADD COLUMN language          text NOT NULL DEFAULT 'zh-TW',
  ADD COLUMN target_price_twd  integer CHECK (target_price_twd IS NULL OR target_price_twd >= 0),
  ADD COLUMN reference_notes   text NOT NULL DEFAULT '',
  ADD COLUMN special_requests  text NOT NULL DEFAULT '';

-- 每一次 AI 呼叫（成功或失敗）都記錄模型、提示詞版本、用量與估算成本
CREATE TABLE ai_calls (
  id              bigserial PRIMARY KEY,
  product_id      uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  purpose         text NOT NULL,                -- plan / section
  model           text NOT NULL,
  prompt_version  text NOT NULL,
  mock            boolean NOT NULL DEFAULT false,
  input_tokens    integer NOT NULL DEFAULT 0,
  output_tokens   integer NOT NULL DEFAULT 0,
  cost_usd        numeric(12, 6),               -- NULL = 無法估算（未知模型）
  ok              boolean NOT NULL,
  error           text,
  duration_ms     integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_calls_product_idx ON ai_calls (product_id, created_at DESC);
CREATE INDEX ai_calls_created_idx ON ai_calls (created_at);

-- 企劃書版本：AI 產生或人工編輯都會新增一版；核准的那一版才能進入製作
CREATE TABLE plans (
  id           bigserial PRIMARY KEY,
  product_id   uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  version      integer NOT NULL,
  content      jsonb NOT NULL,
  source       text NOT NULL CHECK (source IN ('ai', 'edit')),
  ai_call_id   bigint REFERENCES ai_calls(id),
  approved_at  timestamptz,
  approved_by  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, version)
);

-- 商品內容章節：可個別重新生成或手動修改
CREATE TABLE sections (
  id           bigserial PRIMARY KEY,
  product_id   uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  position     integer NOT NULL,
  heading      text NOT NULL,
  brief        text NOT NULL DEFAULT '',
  body_md      text,                             -- NULL = 尚未生成
  revision     integer NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, position)
);

-- 章節的每一個版本（AI 生成或人工修改）都保留
CREATE TABLE section_revisions (
  id           bigserial PRIMARY KEY,
  section_id   bigint NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
  revision     integer NOT NULL,
  body_md      text NOT NULL,
  source       text NOT NULL CHECK (source IN ('ai', 'edit')),
  ai_call_id   bigint REFERENCES ai_calls(id),
  actor        text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (section_id, revision)
);

-- 背景任務佇列。dedupe_key 確保同一件事不會同時排兩次（例如重複點擊）
CREATE TABLE jobs (
  id            bigserial PRIMARY KEY,
  product_id    uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('plan', 'section', 'render')),
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key    text NOT NULL,
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  attempts      integer NOT NULL DEFAULT 0,
  max_attempts  integer NOT NULL DEFAULT 3,
  run_after     timestamptz NOT NULL DEFAULT now(),
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX jobs_active_dedupe_idx ON jobs (dedupe_key) WHERE status IN ('queued', 'running');
CREATE INDEX jobs_queue_idx ON jobs (run_after) WHERE status = 'queued';
CREATE INDEX jobs_product_idx ON jobs (product_id, created_at DESC);

-- 產出檔案（PDF 等），實體檔存放於整合服務的私有磁碟區，不對外公開
CREATE TABLE files (
  id           bigserial PRIMARY KEY,
  product_id   uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  kind         text NOT NULL,
  filename     text NOT NULL,
  storage_path text NOT NULL,
  bytes        integer NOT NULL,
  sha256       text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX files_product_idx ON files (product_id, created_at DESC);
