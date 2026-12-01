CREATE TABLE IF NOT EXISTS vn_marketplace_shops (
  marketplace TEXT PRIMARY KEY NOT NULL CHECK (marketplace IN ('shopee','lazada')),
  shop_id TEXT NOT NULL CHECK (length(trim(shop_id)) > 0),
  shop_name TEXT NOT NULL CHECK (length(trim(shop_name)) > 0),
  source_ref TEXT NOT NULL CHECK (length(trim(source_ref)) > 0),
  UNIQUE (marketplace, shop_id)
);

CREATE TABLE IF NOT EXISTS vn_marketplace_orders (
  marketplace TEXT NOT NULL,
  shop_id TEXT NOT NULL,
  order_id TEXT NOT NULL CHECK (length(trim(order_id)) > 0),
  created_at INTEGER CHECK (created_at IS NULL OR (typeof(created_at) = 'integer' AND created_at > 0)),
  updated_at INTEGER CHECK (updated_at IS NULL OR (typeof(updated_at) = 'integer' AND updated_at > 0)),
  status TEXT,
  total_amount INTEGER CHECK (total_amount IS NULL OR (typeof(total_amount) = 'integer' AND total_amount >= 0)),
  currency TEXT NOT NULL DEFAULT 'VND' CHECK (currency = 'VND'),
  items_json TEXT CHECK (items_json IS NULL OR (json_valid(items_json) AND json_type(items_json) = 'array')),
  source_ref TEXT NOT NULL CHECK (length(trim(source_ref)) > 0),
  imported_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (marketplace, shop_id, order_id),
  FOREIGN KEY (marketplace, shop_id) REFERENCES vn_marketplace_shops(marketplace, shop_id)
);
CREATE INDEX IF NOT EXISTS idx_vn_marketplace_orders_date ON vn_marketplace_orders(marketplace, shop_id, created_at, order_id);
