-- Phase 3：WooCommerce 商品對應
ALTER TABLE products
  ADD COLUMN wc_product_id integer UNIQUE,
  ADD COLUMN wc_status     text,
  ADD COLUMN wc_permalink  text,
  ADD COLUMN price_twd     integer CHECK (price_twd IS NULL OR price_twd > 0),
  ADD COLUMN store_blurb   text,
  ADD COLUMN wc_synced_at  timestamptz;
