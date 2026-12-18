-- Per-buyer order quant step mode: 'carton' (default, master carton ctn_qty)
-- or 'inner_box' (1 step = 1 inner box = products.pieces_per_case, Owner 2026-12-18).
ALTER TABLE partners ADD COLUMN order_quant_mode TEXT NOT NULL DEFAULT 'carton' CHECK (order_quant_mode IN ('carton', 'inner_box'));

-- Direct RU B2B retail chains ordered by inner box (12 pcs/packs per inner box)
UPDATE partners SET order_quant_mode = 'inner_box' WHERE id IN ('tander', 'letoile', 'apteka_plus');

-- Fix inner-box quant (pieces_per_case = 12) on brush bundle SKUs (was incorrectly 1)
UPDATE products SET pieces_per_case = 12
WHERE id IN (
  'de101aa', 'de105aaaa', 'de106aaaa', 'de107aa', 'de107aaaa', 'de110aaaa',
  'de116aa', 'de116aaaa', 'de117aa', 'de118aaaa', 'de119aa', 'de120aa',
  'de120aaaa', 'de122aaaa', 'de123aa', 'de123aaaa'
);
