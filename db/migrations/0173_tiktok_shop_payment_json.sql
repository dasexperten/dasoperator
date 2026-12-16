-- Persist whitelisted TikTok Shop payment breakdown (original_total_product_price,
-- seller_discount, platform_discount, shipping_fee, sub_total, total_amount) for
-- Vietnam e-invoice issuance (Justina 2026-12-16). No buyer personal data stored.
ALTER TABLE tiktok_shop_orders ADD COLUMN payment_json TEXT CHECK (payment_json IS NULL OR json_valid(payment_json));
