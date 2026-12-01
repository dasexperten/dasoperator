-- Bind in order: marketplace, verified shop ID, order ID, created/updated Unix
-- seconds, source status, order total in VND, item array JSON, source reference.
-- Accept only the approved shop and never overwrite a newer source revision.
INSERT INTO vn_marketplace_orders
  (marketplace, shop_id, order_id, created_at, updated_at, status, total_amount, items_json, source_ref)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (marketplace, shop_id, order_id) DO UPDATE SET
  created_at = COALESCE(excluded.created_at, vn_marketplace_orders.created_at),
  updated_at = COALESCE(excluded.updated_at, vn_marketplace_orders.updated_at),
  status = COALESCE(excluded.status, vn_marketplace_orders.status),
  total_amount = COALESCE(excluded.total_amount, vn_marketplace_orders.total_amount),
  items_json = COALESCE(excluded.items_json, vn_marketplace_orders.items_json),
  source_ref = excluded.source_ref,
  imported_at = unixepoch()
WHERE (vn_marketplace_orders.updated_at IS NULL OR excluded.updated_at >= vn_marketplace_orders.updated_at)
  AND (vn_marketplace_orders.source_ref IS NOT excluded.source_ref
    OR (excluded.created_at IS NOT NULL AND vn_marketplace_orders.created_at IS NOT excluded.created_at)
    OR (excluded.updated_at IS NOT NULL AND vn_marketplace_orders.updated_at IS NOT excluded.updated_at)
    OR (excluded.status IS NOT NULL AND vn_marketplace_orders.status IS NOT excluded.status)
    OR (excluded.total_amount IS NOT NULL AND vn_marketplace_orders.total_amount IS NOT excluded.total_amount)
    OR (excluded.items_json IS NOT NULL AND vn_marketplace_orders.items_json IS NOT excluded.items_json));
