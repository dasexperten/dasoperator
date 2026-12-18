// Manual change of an operation's source warehouse (Owner 18.12.2026).
//
// An operation (sale, transfer, purchase) can be created with the wrong source
// warehouse (e.g. LBR instead of Saransk). Before any stock movements exist,
// only operations.warehouse_from_id changes. After reserves (in_production) or
// outbound shipments (on_hand) have been posted, a dated correction pair moves
// the net effect from the old source warehouse to the new one. History is never
// rewritten; for on_hand shipments, refusing is better than driving the new
// warehouse negative.

export interface SourceMovementRow {
  product_id: string;
  movement_type: string;
  stock_state: 'on_hand' | 'in_production';
  quantity: number;
  performed_at: number;
}

export interface SourceCorrectionSpec {
  warehouseId: string;
  productId: string;
  movementType: string;
  stockState: 'on_hand' | 'in_production';
  qty: number;
  reason:
    | 'source_corrected_in'
    | 'source_corrected_out'
    | 'source_corrected_release'
    | 'source_corrected_reserve';
  performedAt: number;
}

export interface SourceShortage {
  product_id: string;
  on_hand: number;
  needed: number;
}

export const SOURCE_ON_HAND_TYPES = new Set(['shipment_out', 'shipment', 'transfer_out']);
export const SOURCE_RESERVE_TYPES = new Set([
  'order_fulfilment_reserve',
  'order_fulfilment_release',
  'production_reserve',
  'production_release',
]);

export function planSourceChange(input: {
  fromWarehouseId: string;
  toWarehouseId: string;
  movements: SourceMovementRow[];
  newOnHand: Record<string, number>;
}): { specs: SourceCorrectionSpec[]; shortages: SourceShortage[] } {
  // Net per (product_id, stock_state) so prior releases or corrections are not moved twice.
  const buckets = new Map<
    string,
    { productId: string; stockState: 'on_hand' | 'in_production'; qty: number; movementType: string; at: number }
  >();

  for (const m of input.movements) {
    if (m.stock_state === 'on_hand' && !SOURCE_ON_HAND_TYPES.has(m.movement_type)) continue;
    if (m.stock_state === 'in_production' && !SOURCE_RESERVE_TYPES.has(m.movement_type)) continue;

    const key = `${m.product_id}::${m.stock_state}`;
    const cur = buckets.get(key) ?? {
      productId: m.product_id,
      stockState: m.stock_state,
      qty: 0,
      movementType: m.movement_type,
      at: m.performed_at,
    };
    cur.qty += m.quantity;
    if (m.quantity < 0) {
      cur.movementType = m.movement_type;
      cur.at = m.performed_at;
    }
    buckets.set(key, cur);
  }

  const specs: SourceCorrectionSpec[] = [];
  const shortages: SourceShortage[] = [];

  for (const { productId, stockState, qty, movementType, at } of buckets.values()) {
    if (qty === 0) continue;

    if (stockState === 'on_hand') {
      // Outbound shipments have negative net qty on old warehouse.
      if (qty < 0) {
        const needed = Math.abs(qty);
        const avail = input.newOnHand[productId] ?? 0;
        if (avail < needed) {
          shortages.push({ product_id: productId, on_hand: avail, needed });
          continue;
        }
      }
      specs.push({
        warehouseId: input.fromWarehouseId,
        productId,
        movementType,
        stockState: 'on_hand',
        qty: -qty,
        reason: 'source_corrected_in',
        performedAt: at,
      });
      specs.push({
        warehouseId: input.toWarehouseId,
        productId,
        movementType,
        stockState: 'on_hand',
        qty,
        reason: 'source_corrected_out',
        performedAt: at,
      });
    } else {
      // in_production reserves move cleanly without touching on_hand.
      specs.push({
        warehouseId: input.fromWarehouseId,
        productId,
        movementType,
        stockState: 'in_production',
        qty: -qty,
        reason: 'source_corrected_release',
        performedAt: at,
      });
      specs.push({
        warehouseId: input.toWarehouseId,
        productId,
        movementType,
        stockState: 'in_production',
        qty,
        reason: 'source_corrected_reserve',
        performedAt: at,
      });
    }
  }

  // If any on_hand shortage occurred, refuse the whole change atomically.
  if (shortages.length > 0) {
    return { specs: [], shortages };
  }
  return { specs, shortages };
}
