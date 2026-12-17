-- =============================================================================
-- Migration 0174: B2B CDEK shipments table (IM-CHEL70-595, OOO CDEK SALES, VAT 5%)
-- Owner 2026-12-16: B2B deliveries only from Saransk warehouse (SRN, city 417).
-- Storefront dasexperten.ru and crm_orders_ru are completely untouched.
-- =============================================================================

CREATE TABLE IF NOT EXISTS cdek_shipments (
  id                TEXT PRIMARY KEY,
  contract_number   TEXT NOT NULL DEFAULT 'IM-CHEL70-595',
  cdek_uuid         TEXT UNIQUE,
  cdek_number       TEXT,
  order_type        INTEGER NOT NULL DEFAULT 2,
  tariff_code       INTEGER NOT NULL,
  tariff_name       TEXT,
  partner_id        TEXT,
  operation_id      TEXT,
  from_warehouse_id TEXT NOT NULL DEFAULT 'srn',
  from_city_code    INTEGER NOT NULL DEFAULT 417,
  from_address      TEXT,
  to_city_code      INTEGER,
  to_city_name      TEXT,
  to_address        TEXT,
  delivery_point    TEXT,
  recipient_name    TEXT NOT NULL,
  recipient_phone   TEXT NOT NULL,
  recipient_company TEXT,
  packages_count    INTEGER NOT NULL DEFAULT 1,
  total_weight_g    INTEGER NOT NULL DEFAULT 0,
  delivery_sum_rub  REAL,
  vat_rate          REAL NOT NULL DEFAULT 5,
  status_code       TEXT NOT NULL DEFAULT 'CREATED',
  status_name       TEXT,
  status_updated_at TEXT,
  intake_uuid       TEXT,
  comment           TEXT,
  raw_json          TEXT,
  created_by        TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cdek_shipments_uuid       ON cdek_shipments(cdek_uuid);
CREATE INDEX IF NOT EXISTS idx_cdek_shipments_number     ON cdek_shipments(cdek_number);
CREATE INDEX IF NOT EXISTS idx_cdek_shipments_partner    ON cdek_shipments(partner_id);
CREATE INDEX IF NOT EXISTS idx_cdek_shipments_operation  ON cdek_shipments(operation_id);
CREATE INDEX IF NOT EXISTS idx_cdek_shipments_created_at ON cdek_shipments(created_at DESC);
