-- 0171 — T-Bank (T-Kassa) daily acquiring registers from oplata@tbank.ru.
--
-- Additive only. Stores daily summary registers and per-order fee breakdowns
-- without persisting PII (no customer phone/email from DATA, no card numbers).
-- Rollback:
--   DROP TABLE IF EXISTS tbank_acquiring_rows;
--   DROP TABLE IF EXISTS tbank_acquiring_registers;

CREATE TABLE IF NOT EXISTS tbank_acquiring_registers (
  id                 TEXT PRIMARY KEY,
  report_date        TEXT NOT NULL UNIQUE,
  transfer_date      TEXT,
  month_key          TEXT NOT NULL,
  filename           TEXT NOT NULL,
  gmail_thread_id    TEXT,
  invoice_inbox_id   TEXT,
  r2_key             TEXT,
  order_count        INTEGER NOT NULL DEFAULT 0,
  refund_count       INTEGER NOT NULL DEFAULT 0,
  gross_amount       REAL NOT NULL DEFAULT 0,
  bank_commission    REAL NOT NULL DEFAULT 0,
  fiscal_commission  REAL NOT NULL DEFAULT 0,
  total_commission   REAL NOT NULL DEFAULT 0,
  net_payout         REAL NOT NULL DEFAULT 0,
  currency           TEXT NOT NULL DEFAULT 'RUB',
  operation_id       TEXT,
  matched_bank_tx_id TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tbank_acquiring_rows (
  id                 TEXT PRIMARY KEY,
  register_id        TEXT NOT NULL REFERENCES tbank_acquiring_registers(id) ON DELETE CASCADE,
  report_date        TEXT NOT NULL,
  month_key          TEXT NOT NULL,
  order_number       TEXT NOT NULL,
  payment_id         TEXT,
  rrn                TEXT,
  payment_system     TEXT,
  op_type            TEXT NOT NULL,
  op_date            TEXT,
  transfer_date      TEXT,
  gross_amount       REAL NOT NULL,
  bank_commission    REAL NOT NULL,
  fiscal_commission  REAL NOT NULL,
  net_amount         REAL NOT NULL,
  created_at         INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tbank_reg_month ON tbank_acquiring_registers(month_key, report_date);
CREATE INDEX IF NOT EXISTS idx_tbank_rows_month_order ON tbank_acquiring_rows(month_key, order_number);
CREATE INDEX IF NOT EXISTS idx_tbank_rows_register ON tbank_acquiring_rows(register_id);
