-- Ozon FBO supply orders synced from Ozon Seller API (/v3/supply-order/list + /v1/supply-order/bundle).
-- Supplies created before 2026-12-18 are recorded as visible history (is_historical = 1, never auto-deducted).
-- Supplies created on/after 2026-12-18 auto-deduct from source_warehouse_id (default 'srn') once accepted/in-transit/completed.

CREATE TABLE IF NOT EXISTS ozon_fbo_supplies (
  bundle_id TEXT PRIMARY KEY,
  order_id INTEGER NOT NULL,
  order_number TEXT NOT NULL,
  created_date TEXT NOT NULL,
  state TEXT NOT NULL,
  state_updated_date TEXT,
  drop_off_warehouse TEXT,
  storage_warehouse TEXT,
  items_json TEXT NOT NULL DEFAULT '[]',
  total_units INTEGER NOT NULL DEFAULT 0,
  source_warehouse_id TEXT NOT NULL DEFAULT 'srn',
  is_historical INTEGER NOT NULL DEFAULT 0,
  deducted_at INTEGER,
  deduction_status TEXT NOT NULL DEFAULT 'pending',
  deduction_note TEXT,
  synced_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ozon_fbo_supplies_created ON ozon_fbo_supplies(created_date DESC);
CREATE INDEX IF NOT EXISTS idx_ozon_fbo_supplies_state ON ozon_fbo_supplies(state);
