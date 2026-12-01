CREATE TABLE IF NOT EXISTS tiktok_shop_connection (
  shop_code TEXT PRIMARY KEY CHECK(shop_code = 'VNVNLC7GLHU6'),
  sealed_grant TEXT,
  state_hash TEXT,
  state_expiry INTEGER,
  lease TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  -- A completed window is the last fully imported upper bound, in Unix seconds.
  completed_until INTEGER,
  window_start INTEGER,
  window_end INTEGER,
  page_token TEXT,
  last_success INTEGER,
  last_error TEXT
);
INSERT OR IGNORE INTO tiktok_shop_connection(shop_code) VALUES ('VNVNLC7GLHU6');

CREATE TABLE IF NOT EXISTS tiktok_shop_orders (
  shop_code TEXT NOT NULL REFERENCES tiktok_shop_connection(shop_code),
  order_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  currency TEXT,
  total_amount TEXT,
  line_items TEXT NOT NULL CHECK(json_valid(line_items)),
  PRIMARY KEY(shop_code, order_id)
);
CREATE INDEX IF NOT EXISTS idx_tiktok_shop_orders_created ON tiktok_shop_orders(shop_code, created_at);
