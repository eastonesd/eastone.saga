-- Phase 4：AI 行銷文案（每種文案獨立、保留版本、人工審核後才可用）與營運設定

-- 每件商品每種文案一筆；body 為 NULL 代表尚未生成
CREATE TABLE marketing_copies (
  id           bigserial PRIMARY KEY,
  product_id   uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('intro', 'reels', 'facebook', 'short', 'freebie', 'email')),
  body         text,
  notes        jsonb NOT NULL DEFAULT '[]'::jsonb,   -- AI 標出需要人工確認的地方
  revision     integer NOT NULL DEFAULT 0,
  -- draft = 待審核；approved = 管理者確認可用。內容一變動（AI 重新生成或手動修改）就回到 draft
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved')),
  approved_at  timestamptz,
  approved_by  text,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, kind),
  CHECK (status = 'draft' OR body IS NOT NULL)
);

-- 文案的每一個版本都保留
CREATE TABLE marketing_revisions (
  id           bigserial PRIMARY KEY,
  copy_id      bigint NOT NULL REFERENCES marketing_copies(id) ON DELETE CASCADE,
  revision     integer NOT NULL,
  body         text NOT NULL,
  notes        jsonb NOT NULL DEFAULT '[]'::jsonb,
  source       text NOT NULL CHECK (source IN ('ai', 'edit')),
  ai_call_id   bigint REFERENCES ai_calls(id),
  actor        text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (copy_id, revision)
);

ALTER TABLE jobs DROP CONSTRAINT jobs_kind_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_kind_check CHECK (kind IN ('plan', 'section', 'render', 'marketing'));

-- 管理者可調整的設定（例如金流手續費率），值一律為 JSON
CREATE TABLE app_settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
