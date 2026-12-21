// =============================================================================
// WB FBS Supplies — auto-deduct scanned WB FBS shipments from LBR (Люберцы)
//
// Cutoff: 2026-12-18 (after LBR inventory INV-202612-LBR01).
// Only supplies with done=true and scanDt >= cutoff are deducted, idempotently
// keyed by (source_ref_type='wb_fbs_supply', source_ref_id=supply.id).
// =============================================================================

import { Hono } from 'hono';
import type { Env } from '../types';
import { ok, fail } from '../lib/responses';

const route = new Hono<{ Bindings: Env }>();

export const WB_AUTO_DEDUCT_CUTOFF = '2026-12-18';
const LBR_WB_WAREHOUSE_ID = 2140207;

async function wbGet(token: string, path: string): Promise<{ status: number; data: any }> {
  const resp = await fetch(`https://marketplace-api.wildberries.ru${path}`, {
    headers: { Authorization: token },
  });
  const text = await resp.text();
  try {
    return { status: resp.status, data: JSON.parse(text) };
  } catch {
    return { status: resp.status, data: { raw: text.slice(0, 300) } };
  }
}

export async function syncWbFbsShipments(env: Env): Promise<{
  supplies_checked: number;
  eligible_scanned: number;
  deducted_supplies: number;
  deducted_units: number;
  skipped_shortage: number;
}> {
  const token = env.WB_API_TOKEN;
  if (!token) throw new Error('WB_API_TOKEN not configured');

  // Paginate supplies to reach the latest ones
  const allSupplies: any[] = [];
  let next = 0;
  for (let page = 0; page < 10; page++) {
    const res = await wbGet(token, `/api/v3/supplies?limit=1000&next=${next}`);
    if (res.status !== 200) throw new Error(`WB /api/v3/supplies HTTP ${res.status}`);
    const batch = res.data?.supplies ?? [];
    if (batch.length === 0) break;
    allSupplies.push(...batch);
    next = Number(res.data?.next ?? 0);
    if (!next) break;
  }

  const eligible = allSupplies.filter(
    (s) => s.done === true && typeof s.scanDt === 'string' && s.scanDt.slice(0, 10) >= WB_AUTO_DEDUCT_CUTOFF
  );

  let deductedSupplies = 0;
  let deductedUnits = 0;
  let skippedShortage = 0;

  for (const sup of eligible) {
    const supId = String(sup.id || '');
    if (!supId) continue;

    // Idempotency guard: never deduct the same WB supply twice
    const existing = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM stock_movements WHERE source_ref_type = 'wb_fbs_supply' AND source_ref_id = ?"
    ).bind(supId).first<{ cnt: number }>();
    if ((existing?.cnt ?? 0) > 0) continue;

    const ordRes = await wbGet(token, `/api/v3/supplies/${encodeURIComponent(supId)}/orders`);
    if (ordRes.status !== 200) continue;
    const orders: any[] = ordRes.data?.orders ?? [];

    // Aggregate units by SKU (article) for LBR warehouse
    const qtyBySku = new Map<string, number>();
    for (const o of orders) {
      if (o.warehouseId && Number(o.warehouseId) !== LBR_WB_WAREHOUSE_ID) continue;
      const sku = String(o.article || '').trim().toLowerCase();
      if (!sku) continue;
      qtyBySku.set(sku, (qtyBySku.get(sku) ?? 0) + 1);
    }
    if (qtyBySku.size === 0) continue;

    // Verify stock availability on LBR (refuse rather than driving negative)
    const balances = new Map<string, number>();
    let shortage = false;
    for (const [pid, qty] of qtyBySku) {
      const s = await env.DB.prepare(
        "SELECT on_hand FROM stocks WHERE warehouse_id = 'lbr' AND product_id = ? AND stock_state = 'on_hand'"
      ).bind(pid).first<{ on_hand: number }>();
      const avail = s?.on_hand ?? 0;
      balances.set(pid, avail);
      if (avail < qty) shortage = true;
    }
    if (shortage) {
      skippedShortage++;
      continue;
    }

    const now = Math.floor(Date.now() / 1000);
    const performedAt = Math.floor(Date.parse(sup.scanDt) / 1000) || now;
    const note = `WB FBS ${supId} (${sup.name || 'supply'}), scanned ${sup.scanDt}`;
    const stmts: D1PreparedStatement[] = [];

    for (const [pid, qty] of qtyBySku) {
      const nextBal = (balances.get(pid) ?? 0) - qty;
      stmts.push(env.DB.prepare(`
        INSERT INTO stock_movements
          (id, warehouse_id, product_id, movement_type, quantity, source,
           source_ref_type, source_ref_id, reason, notes, performed_by,
           performed_at, balance_after, stock_state, created_at)
        VALUES (?, 'lbr', ?, 'transfer_out', ?, 'operation',
           'wb_fbs_supply', ?, 'wb_fbs_shipped', ?, 'wb-fbs-sync',
           ?, ?, 'on_hand', ?)
      `).bind(`mov_${crypto.randomUUID()}`, pid, -qty, supId, note, performedAt, nextBal, now));
      stmts.push(env.DB.prepare(
        "UPDATE stocks SET on_hand = ?, last_movement_at = ?, updated_at = ? WHERE warehouse_id = 'lbr' AND product_id = ? AND stock_state = 'on_hand'"
      ).bind(nextBal, now, now, pid));
      deductedUnits += qty;
    }

    await env.DB.batch(stmts);
    deductedSupplies++;
  }

  return {
    supplies_checked: allSupplies.length,
    eligible_scanned: eligible.length,
    deducted_supplies: deductedSupplies,
    deducted_units: deductedUnits,
    skipped_shortage: skippedShortage,
  };
}

// GET /api/wb-fbs-supplies — recent WB FBS deductions posted to LBR
route.get('/', async (c) => {
  const rows = await c.env.DB.prepare(`
    SELECT source_ref_id AS supply_id, product_id, quantity, balance_after, performed_at, notes
    FROM stock_movements
    WHERE source_ref_type = 'wb_fbs_supply'
    ORDER BY performed_at DESC
    LIMIT 100
  `).all();
  return ok(c, { cutoff_date: WB_AUTO_DEDUCT_CUTOFF, count: rows.results?.length ?? 0, movements: rows.results ?? [] });
});

// POST /api/wb-fbs-supplies/sync — manual trigger
route.post('/sync', async (c) => {
  try {
    const res = await syncWbFbsShipments(c.env);
    return ok(c, res);
  } catch (err) {
    return fail(c, 502, [{ code: 'wb_fbs_sync_failed', message: err instanceof Error ? err.message : String(err) }]);
  }
});

// POST /api/wb-fbs-supplies/sync-fbo-stocks — manual trigger for sellable WB FBO stocks
route.post('/sync-fbo-stocks', async (c) => {
  try {
    const { syncWbFboStocks } = await import('../lib/wb-fbo-stocks');
    const res = await syncWbFboStocks(c.env);
    return ok(c, res);
  } catch (err) {
    return fail(c, 502, [{ code: 'wb_fbo_sync_failed', message: err instanceof Error ? err.message : String(err) }]);
  }
});

export default route;
