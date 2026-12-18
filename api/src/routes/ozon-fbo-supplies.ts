// =============================================================================
// Ozon FBO Supplies — live sync from Ozon Seller API + warehouse stock deduction
//
// Endpoints:
//   GET   /api/ozon-fbo-supplies                       — list synced Ozon FBO supplies
//   POST  /api/ozon-fbo-supplies/sync                  — pull from Ozon Seller API & auto-deduct new (>= 2026-12-18)
//   PATCH /api/ozon-fbo-supplies/:bundleId/warehouse   — change source warehouse (srn/lbr) before deduction
//   POST  /api/ozon-fbo-supplies/:bundleId/deduct      — manually deduct an undeducted supply from source warehouse
// =============================================================================

import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../types';
import { ok, fail } from '../lib/responses';

const route = new Hono<{ Bindings: Env }>();

export const AUTO_DEDUCT_CUTOFF = '2026-12-18';

// Auto-route source warehouse by Ozon drop-off point (Owner 18.12.2026):
// - Drop-off near Lyubertsy (ЛЮБЕРЦЫ_515, ЛЮБЕРЦЫ_314, ЛЮБЕРЦЫ_АППЗ_5, etc.) → 'lbr'
// - Drop-off in Saransk (САРАНСК_АППЗ_2, САРАНСК_221, etc.) or default → 'srn'
export function inferSourceWarehouseFromDropOff(dropOff: string | null | undefined): 'srn' | 'lbr' {
  const s = (dropOff || '').toLowerCase();
  if (/люберц|котельник|дзержинск|лыткарин|томилин|малаховк|жуковск/.test(s)) return 'lbr';
  if (/саранск|мордов/.test(s)) return 'srn';
  return 'srn';
}

const ACTIVE_STATES = [
  'READY_TO_SUPPLY',
  'ACCEPTED_AT_SUPPLY_WAREHOUSE',
  'IN_TRANSIT',
  'ACCEPTANCE_AT_STORAGE_WAREHOUSE',
  'REPORTS_CONFIRMATION_AWAITING',
  'REPORT_REJECTED',
  'COMPLETED',
];

const DEDUCTIBLE_STATES = new Set([
  'ACCEPTED_AT_SUPPLY_WAREHOUSE',
  'IN_TRANSIT',
  'ACCEPTANCE_AT_STORAGE_WAREHOUSE',
  'REPORTS_CONFIRMATION_AWAITING',
  'COMPLETED',
]);

interface SupplyItem {
  sku: string;
  product_id: string;
  quantity: number;
  name?: string;
}

interface SupplyRow {
  bundle_id: string;
  order_id: number;
  order_number: string;
  created_date: string;
  state: string;
  state_updated_date: string | null;
  drop_off_warehouse: string | null;
  storage_warehouse: string | null;
  items_json: string;
  total_units: number;
  source_warehouse_id: string;
  is_historical: number;
  deducted_at: number | null;
  deduction_status: string;
  deduction_note: string | null;
  synced_at: number;
}

async function ozonPost(env: Env, path: string, body: unknown): Promise<{ status: number; data: any }> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const resp = await fetch(`https://api-seller.ozon.ru${path}`, {
      method: 'POST',
      headers: {
        'Client-Id': env.OZON_CLIENT_ID,
        'Api-Key': env.OZON_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (resp.status === 429 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
      continue;
    }
    const text = await resp.text();
    try {
      return { status: resp.status, data: JSON.parse(text) };
    } catch {
      return { status: resp.status, data: { raw: text.slice(0, 300) } };
    }
  }
  return { status: 429, data: { error: 'rate_limited' } };
}

async function deductSupply(
  db: D1Database,
  row: SupplyRow,
  performedBy: string
): Promise<{ ok: boolean; status: string; note: string; movements: number }> {
  if (row.deducted_at) {
    return { ok: true, status: 'deducted', note: 'Already deducted', movements: 0 };
  }
  // Idempotency guard: never deduct the same bundle twice even if called concurrently.
  const existingMv = await db.prepare(
    "SELECT COUNT(*) AS cnt FROM stock_movements WHERE source_ref_type = 'ozon_fbo_supply' AND source_ref_id = ?"
  ).bind(row.bundle_id).first<{ cnt: number }>();
  if ((existingMv?.cnt ?? 0) > 0) {
    const now = Math.floor(Date.now() / 1000);
    await db.prepare(
      "UPDATE ozon_fbo_supplies SET deducted_at = COALESCE(deducted_at, ?), deduction_status = 'deducted', deduction_note = 'Already posted in stock_movements' WHERE bundle_id = ?"
    ).bind(now, row.bundle_id).run();
    return { ok: true, status: 'deducted', note: 'Already posted', movements: 0 };
  }

  let items: SupplyItem[] = [];
  try {
    items = JSON.parse(row.items_json || '[]');
  } catch {
    items = [];
  }
  if (items.length === 0) {
    return { ok: false, status: 'empty', note: 'No items in supply bundle', movements: 0 };
  }

  const wh = row.source_warehouse_id || 'srn';
  const now = Math.floor(Date.now() / 1000);
  const shortages: string[] = [];
  const balances = new Map<string, number>();

  for (const it of items) {
    const pid = it.product_id.toLowerCase();
    const s = await db.prepare(
      "SELECT on_hand FROM stocks WHERE warehouse_id = ? AND product_id = ? AND stock_state = 'on_hand'"
    ).bind(wh, pid).first<{ on_hand: number }>();
    const avail = s?.on_hand ?? 0;
    balances.set(pid, avail);
    if (avail < it.quantity) {
      shortages.push(`${it.sku}: need ${it.quantity}, on hand ${avail}`);
    }
  }

  if (shortages.length > 0) {
    const note = `Insufficient stock at ${wh.toUpperCase()}: ${shortages.join('; ')}`;
    await db.prepare(
      "UPDATE ozon_fbo_supplies SET deduction_status = 'shortage', deduction_note = ? WHERE bundle_id = ?"
    ).bind(note, row.bundle_id).run();
    return { ok: false, status: 'shortage', note, movements: 0 };
  }

  const stmts: D1PreparedStatement[] = [];
  const performedAt = Math.floor(Date.parse(row.created_date) / 1000) || now;
  const mvNote = `Ozon FBO supply #${row.order_number} (${row.storage_warehouse || 'Ozon'})`;

  for (const it of items) {
    const pid = it.product_id.toLowerCase();
    const prev = balances.get(pid) ?? 0;
    const next = prev - it.quantity;
    balances.set(pid, next);
    stmts.push(db.prepare(`
      INSERT INTO stock_movements
        (id, warehouse_id, product_id, movement_type, quantity, source,
         source_ref_type, source_ref_id, reason, notes, performed_by,
         performed_at, balance_after, stock_state, created_at)
      VALUES (?, ?, ?, 'transfer_out', ?, 'operation',
         'ozon_fbo_supply', ?, 'ozon_fbo_supply_shipped', ?, ?,
         ?, ?, 'on_hand', ?)
    `).bind(
      `mov_${crypto.randomUUID()}`,
      wh,
      pid,
      -it.quantity,
      row.bundle_id,
      mvNote,
      performedBy,
      performedAt,
      next,
      now
    ));
    stmts.push(db.prepare(
      "UPDATE stocks SET on_hand = ?, last_movement_at = ?, updated_at = ? WHERE warehouse_id = ? AND product_id = ? AND stock_state = 'on_hand'"
    ).bind(next, now, now, wh, pid));
  }

  const note = `Deducted ${row.total_units} pcs from ${wh.toUpperCase()}`;
  stmts.push(db.prepare(
    "UPDATE ozon_fbo_supplies SET deducted_at = ?, deduction_status = 'deducted', deduction_note = ? WHERE bundle_id = ?"
  ).bind(now, note, row.bundle_id));

  await db.batch(stmts);
  return { ok: true, status: 'deducted', note, movements: items.length };
}

export async function syncOzonFboSupplies(env: Env, maxBundlesToFetch = 25): Promise<{
  orders_seen: number;
  bundles_upserted: number;
  bundles_fetched_items: number;
  auto_deducted: number;
  shortages: number;
}> {
  if (!env.OZON_CLIENT_ID || !env.OZON_API_KEY) {
    throw new Error('OZON_CLIENT_ID / OZON_API_KEY not configured');
  }

  const listRes = await ozonPost(env, '/v3/supply-order/list', {
    filter: { states: ACTIVE_STATES },
    limit: 100,
    sort_by: 'ORDER_CREATION',
    sort_dir: 'DESC',
  });
  if (listRes.status !== 200) {
    throw new Error(`Ozon /v3/supply-order/list failed: HTTP ${listRes.status}`);
  }
  const orderIds: number[] = listRes.data?.order_ids ?? [];
  const orders: any[] = [];
  for (let i = 0; i < orderIds.length; i += 50) {
    const getRes = await ozonPost(env, '/v3/supply-order/get', { order_ids: orderIds.slice(i, i + 50) });
    if (getRes.status === 200 && Array.isArray(getRes.data?.orders)) {
      orders.push(...getRes.data.orders);
    }
  }

  const existingRows = await env.DB.prepare(
    'SELECT bundle_id, items_json, total_units, source_warehouse_id, deducted_at, deduction_status, deduction_note FROM ozon_fbo_supplies'
  ).all<Partial<SupplyRow>>();
  const existingMap = new Map<string, Partial<SupplyRow>>();
  for (const r of existingRows.results ?? []) {
    if (r.bundle_id) existingMap.set(r.bundle_id, r);
  }

  const now = Math.floor(Date.now() / 1000);
  let bundlesUpserted = 0;
  let bundlesFetchedItems = 0;
  let autoDeducted = 0;
  let shortages = 0;

  for (const o of orders) {
    const createdDate = String(o.created_date || '');
    if (createdDate < '2026-05-13') continue;
    const isHistorical = createdDate.slice(0, 10) < AUTO_DEDUCT_CUTOFF ? 1 : 0;
    const dropOff = o.drop_off_warehouse?.name ?? null;

    for (const s of o.supplies ?? []) {
      const bid = String(s.bundle_id || '');
      if (!bid) continue;
      const storage = s.storage_warehouse?.name ?? null;
      const prev = existingMap.get(bid);

      let itemsJson = prev?.items_json ?? '[]';
      let totalUnits = prev?.total_units ?? 0;

      // Fetch bundle items if not cached yet (bounded per sync call to respect rate limits)
      if ((!prev || totalUnits === 0) && bundlesFetchedItems < maxBundlesToFetch) {
        const bRes = await ozonPost(env, '/v1/supply-order/bundle', { bundle_ids: [bid], limit: 100 });
        if (bRes.status === 200 && Array.isArray(bRes.data?.items)) {
          const parsedItems: SupplyItem[] = bRes.data.items.map((it: any) => {
            const sku = String(it.offer_id || '').trim().toUpperCase();
            return {
              sku,
              product_id: sku.toLowerCase(),
              quantity: Number(it.quantity || 0),
              name: it.name ? String(it.name) : undefined,
            };
          });
          itemsJson = JSON.stringify(parsedItems);
          totalUnits = parsedItems.reduce((sum, x) => sum + x.quantity, 0);
          bundlesFetchedItems++;
          await new Promise((r) => setTimeout(r, 350));
        }
      }

      const defaultStatus = prev?.deducted_at
        ? 'deducted'
        : isHistorical
          ? 'historical'
          : (prev?.deduction_status ?? 'pending');
      const inferredWh = inferSourceWarehouseFromDropOff(dropOff);

      await env.DB.prepare(`
        INSERT INTO ozon_fbo_supplies
          (bundle_id, order_id, order_number, created_date, state, state_updated_date,
           drop_off_warehouse, storage_warehouse, items_json, total_units,
           source_warehouse_id, is_historical, deducted_at, deduction_status, deduction_note, synced_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)
        ON CONFLICT(bundle_id) DO UPDATE SET
          state = excluded.state,
          state_updated_date = excluded.state_updated_date,
          drop_off_warehouse = excluded.drop_off_warehouse,
          storage_warehouse = excluded.storage_warehouse,
          items_json = CASE WHEN excluded.total_units > 0 THEN excluded.items_json ELSE ozon_fbo_supplies.items_json END,
          total_units = CASE WHEN excluded.total_units > 0 THEN excluded.total_units ELSE ozon_fbo_supplies.total_units END,
          synced_at = excluded.synced_at
      `).bind(
        bid,
        Number(o.order_id || 0),
        String(o.order_number || o.order_id || ''),
        createdDate,
        String(o.state || ''),
        o.state_updated_date ? String(o.state_updated_date) : null,
        dropOff,
        storage,
        itemsJson,
        totalUnits,
        inferredWh,
        isHistorical,
        defaultStatus,
        now
      ).run();
      bundlesUpserted++;

      // Auto-deduct eligible NEW supplies (>= 2026-12-18) once shipped/accepted
      if (!isHistorical && !prev?.deducted_at && totalUnits > 0 && DEDUCTIBLE_STATES.has(String(o.state || ''))) {
        const fresh = await env.DB.prepare('SELECT * FROM ozon_fbo_supplies WHERE bundle_id = ?').bind(bid).first<SupplyRow>();
        if (fresh && !fresh.deducted_at) {
          const dRes = await deductSupply(env.DB, fresh, 'ozon-fbo-sync');
          if (dRes.ok && dRes.movements > 0) autoDeducted++;
          else if (dRes.status === 'shortage') shortages++;
        }
      }
    }
  }

  return {
    orders_seen: orders.length,
    bundles_upserted: bundlesUpserted,
    bundles_fetched_items: bundlesFetchedItems,
    auto_deducted: autoDeducted,
    shortages,
  };
}

// GET /api/ozon-fbo-supplies
route.get('/', async (c) => {
  const rows = await c.env.DB.prepare(
    'SELECT * FROM ozon_fbo_supplies ORDER BY created_date DESC LIMIT 200'
  ).all<SupplyRow>();
  const list = (rows.results ?? []).map((r) => {
    let items: SupplyItem[] = [];
    try { items = JSON.parse(r.items_json || '[]'); } catch { items = []; }
    return { ...r, items };
  });
  const totalUnits = list.reduce((s, x) => s + (x.total_units || 0), 0);
  const deductedCount = list.filter((x) => x.deduction_status === 'deducted').length;
  const shortageCount = list.filter((x) => x.deduction_status === 'shortage').length;
  return ok(c, {
    cutoff_date: AUTO_DEDUCT_CUTOFF,
    count: list.length,
    total_units: totalUnits,
    deducted_count: deductedCount,
    shortage_count: shortageCount,
    supplies: list,
  });
});

// POST /api/ozon-fbo-supplies/sync
route.post('/sync', async (c) => {
  const maxFetch = Math.min(Number(c.req.query('max_bundles') || 25), 50);
  try {
    const result = await syncOzonFboSupplies(c.env, maxFetch);
    return ok(c, result);
  } catch (err) {
    return fail(c, 502, [{
      code: 'ozon_sync_failed',
      message: err instanceof Error ? err.message : String(err),
    }]);
  }
});

// PATCH /api/ozon-fbo-supplies/:bundleId/warehouse
route.patch('/:bundleId/warehouse', async (c) => {
  const bundleId = c.req.param('bundleId');
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ source_warehouse_id: z.string().min(1) }).safeParse(body);
  if (!parsed.success) {
    return fail(c, 400, [{ code: 'validation', message: 'source_warehouse_id is required' }]);
  }
  const row = await c.env.DB.prepare('SELECT * FROM ozon_fbo_supplies WHERE bundle_id = ?').bind(bundleId).first<SupplyRow>();
  if (!row) return fail(c, 404, [{ code: 'not_found', message: 'Supply not found' }]);
  if (row.deducted_at) {
    return fail(c, 422, [{ code: 'already_deducted', message: 'Supply is already deducted from stock' }]);
  }
  await c.env.DB.prepare('UPDATE ozon_fbo_supplies SET source_warehouse_id = ? WHERE bundle_id = ?')
    .bind(parsed.data.source_warehouse_id, bundleId).run();
  return ok(c, { bundle_id: bundleId, source_warehouse_id: parsed.data.source_warehouse_id });
});

// POST /api/ozon-fbo-supplies/:bundleId/deduct
route.post('/:bundleId/deduct', async (c) => {
  const bundleId = c.req.param('bundleId');
  const row = await c.env.DB.prepare('SELECT * FROM ozon_fbo_supplies WHERE bundle_id = ?').bind(bundleId).first<SupplyRow>();
  if (!row) return fail(c, 404, [{ code: 'not_found', message: 'Supply not found' }]);
  const res = await deductSupply(c.env.DB, row, 'manual');
  if (!res.ok) {
    return fail(c, 422, [{ code: res.status, message: res.note }]);
  }
  return ok(c, { bundle_id: bundleId, ...res });
});

export default route;
