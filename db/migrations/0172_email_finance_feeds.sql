-- 0172 — Unified Gmail finance/accounting feeds (Detmir, Wio VAT, Vietnam e-invoices/SPX).
--
-- Additive only. Rollback: DROP TABLE IF EXISTS email_finance_feeds;

CREATE TABLE IF NOT EXISTS email_finance_feeds (
  id                TEXT PRIMARY KEY,
  source_key        TEXT NOT NULL,
  entity_code       TEXT NOT NULL,
  sender            TEXT NOT NULL,
  gmail_thread_id   TEXT NOT NULL UNIQUE,
  gmail_message_id  TEXT,
  email_date        TEXT,
  period_key        TEXT,
  doc_number        TEXT,
  subject           TEXT NOT NULL,
  summary_text      TEXT,
  attachment_names  TEXT,
  attachment_r2_key TEXT,
  amount            REAL,
  vat_amount        REAL,
  currency          TEXT NOT NULL,
  invoice_inbox_id  TEXT,
  status            TEXT NOT NULL DEFAULT 'ingested',
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_eff_source_date ON email_finance_feeds(source_key, email_date DESC);
CREATE INDEX IF NOT EXISTS idx_eff_entity_period ON email_finance_feeds(entity_code, period_key DESC);
