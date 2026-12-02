-- Per-order money breakdown for Vietnam marketplace orders (2026-12-02).
-- vn_marketplace_orders holds only the buyer-paid total; the e-invoice amount is
-- merchandise price minus SHOP-funded discounts (Justina, binding). The daily
-- erp-order-vn pass reads Shopee Order Details / My Income and Lazada order
-- detail / Finance lines and writes one row here through
-- POST /bridge/marketplace/finance (erp-vn-einvoice). Money is integer VND.
CREATE TABLE IF NOT EXISTS vn_marketplace_order_finance (
  marketplace TEXT NOT NULL CHECK (marketplace IN ('shopee','lazada')),
  order_id TEXT NOT NULL CHECK (length(trim(order_id)) > 0),
  merchandise_gross INTEGER NOT NULL CHECK (typeof(merchandise_gross) = 'integer' AND merchandise_gross >= 0),
  seller_discount INTEGER NOT NULL CHECK (typeof(seller_discount) = 'integer' AND seller_discount >= 0 AND seller_discount <= merchandise_gross),
  platform_discount INTEGER NOT NULL CHECK (typeof(platform_discount) = 'integer' AND platform_discount >= 0),
  buyer_shipping INTEGER NOT NULL CHECK (typeof(buyer_shipping) = 'integer' AND buyer_shipping >= 0),
  shipping_rebate INTEGER NOT NULL CHECK (typeof(shipping_rebate) = 'integer' AND shipping_rebate >= 0),
  fees INTEGER NOT NULL CHECK (typeof(fees) = 'integer' AND fees >= 0),
  payout INTEGER CHECK (payout IS NULL OR (typeof(payout) = 'integer' AND payout >= 0)),
  -- [{sku,name,quantity,unit_price_original}]
  items_json TEXT NOT NULL CHECK (json_valid(items_json) AND json_type(items_json) = 'array'),
  seller_funded_evidence TEXT,
  source_ref TEXT NOT NULL CHECK (length(trim(source_ref)) > 0),
  read_by TEXT,
  read_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (marketplace, order_id)
);
