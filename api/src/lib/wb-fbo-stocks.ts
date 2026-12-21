// =============================================================================
// WB FBO Sellable Stock Sync — daily autopilot for marketplace_stocks_wb + stocks(wb)
//
// Uses WB Seller Analytics API (/api/v1/warehouse_remains) and filters strictly
// to active sellable WB FBO pools per WB's Dec 1, 2026 warehouse rule
// (news-details?id=15538):
//   - RU FBW Federal District pools: warehouseName starting with "Склад WB РФ"
//   - Foreign WB warehouses: KZ, BY, AM, UZ, KG
// Individual RU warehouse rows (Краснодар, Тула, Коледино, СПБ Шушары, etc.)
// represent burned/damaged/non-sellable stock and are intentionally excluded.
// =============================================================================

import type { Env } from '../types';

const WB_ANALYTICS_BASE = 'https://seller-analytics-api.wildberries.ru/api/v1/warehouse_remains';

const FOREIGN_WB_WAREHOUSES = new Set([
  'Актобе',
  'Атакент',
  'Алматы',
  'Астана',
  'СК Великий Камень',
  'Минск',
  'СК Ереван',
  'Ташкент',
  'Бишкек',
]);

export function isSellableWbWarehouse(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('Склад WB РФ')) return true;
  if (FOREIGN_WB_WAREHOUSES.has(trimmed)) return true;
  return false;
}

interface WbWarehouseEntry {
  warehouseName?: string;
  quantity?: number;
}

interface WbRemainsRow {
  vendorCode?: string;
  nmId?: number;
  warehouses?: WbWarehouseEntry[];
}

export interface WbFboSyncResult {
  task_id: string;
  rows_downloaded: number;
  skus_with_stock: number;
  total_sellable_units: number;
  synced_at: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function syncWbFboStocks(env: Env): Promise<WbFboSyncResult> {
  const token = env.WB_ANALYTICS_TOKEN || env.WB_API_TOKEN;
  if (!token) throw new Error('WB_ANALYTICS_TOKEN / WB_API_TOKEN not configured');

  const headers = { Authorization: token };

  // 1. Create warehouse_remains report task
  const createResp = await fetch(`${WB_ANALYTICS_BASE}?groupByNm=true&groupBySa=true`, { headers });
  if (!createResp.ok) {
    throw new Error(`WB warehouse_remains create HTTP ${createResp.status}: ${(await createResp.text()).slice(0, 300)}`);
  }
  const createJson = (await createResp.json()) as { data?: { taskId?: string } };
  const taskId = createJson?.data?.taskId;
  if (!taskId) throw new Error('WB warehouse_remains did not return taskId');

  // 2. Poll until task is done (typically 3–6 seconds; max ~24s within Worker limit)
  let done = false;
  for (let attempt = 0; attempt < 8; attempt++) {
    await sleep(3000);
    const statusResp = await fetch(`${WB_ANALYTICS_BASE}/tasks/${encodeURIComponent(taskId)}/status`, { headers });
    if (!statusResp.ok) {
      throw new Error(`WB warehouse_remains status HTTP ${statusResp.status}`);
    }
    const statusJson = (await statusResp.json()) as { data?: { status?: string } };
    const st = statusJson?.data?.status;
    if (st === 'done') {
      done = true;
      break;
    }
    if (st === 'purged' || st === 'canceled') {
      throw new Error(`WB warehouse_remains task ${taskId} ended with status=${st}`);
    }
  }
  if (!done) {
    throw new Error(`WB warehouse_remains task ${taskId} timed out waiting for done`);
  }

  // 3. Download report rows
  const dlResp = await fetch(`${WB_ANALYTICS_BASE}/tasks/${encodeURIComponent(taskId)}/download`, { headers });
  if (!dlResp.ok) {
    throw new Error(`WB warehouse_remains download HTTP ${dlResp.status}`);
  }
  const rows = (await dlResp.json()) as WbRemainsRow[];
  if (!Array.isArray(rows)) {
    throw new Error('WB warehouse_remains download returned non-array payload');
  }

  // 4. Aggregate sellable stock per canonical supplier_article (trimmed uppercase)
  //    Also map to canonical products.id (lowercase) for stocks(warehouse_id='wb').
  const productRows = await env.DB.prepare(
    'SELECT id FROM products WHERE deleted_at IS NULL'
  ).all<{ id: string }>();
  const validProducts = new Set((productRows.results ?? []).map((r) => r.id.toLowerCase()));

  const byArticle = new Map<
    string,
    {
      supplier_article: string;
      nm_id: number;
      base_sku: string;
      quantity: number;
      in_way_to_client: number;
      in_way_from_client: number;
    }
  >();

  for (const row of rows) {
    const rawArticle = String(row.vendorCode || '').trim();
    if (!rawArticle) continue;
    const key = rawArticle.toUpperCase();
    const baseSku = rawArticle.toLowerCase();
    const nmId = Number(row.nmId || 0);

    let sellable = 0;
    let toClient = 0;
    let fromClient = 0;
    for (const wh of row.warehouses ?? []) {
      const name = String(wh.warehouseName || '').trim();
      const qty = Math.max(0, Math.round(Number(wh.quantity || 0)));
      if (isSellableWbWarehouse(name)) {
        sellable += qty;
      } else if (name === 'В пути до получателей') {
        toClient += qty;
      } else if (name === 'В пути возвраты на склад WB') {
        fromClient += qty;
      }
    }

    const prev = byArticle.get(key);
    if (prev) {
      prev.quantity += sellable;
      prev.in_way_to_client += toClient;
      prev.in_way_from_client += fromClient;
      if (!prev.nm_id && nmId) prev.nm_id = nmId;
    } else {
      byArticle.set(key, {
        supplier_article: key,
        nm_id: nmId,
        base_sku: baseSku,
        quantity: sellable,
        in_way_to_client: toClient,
        in_way_from_client: fromClient,
      });
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const stmts: D1PreparedStatement[] = [];

  // Reset all existing marketplace_stocks_wb quantities to 0 first so delisted/sold-out SKUs don't linger
  stmts.push(
    env.DB.prepare(
      'UPDATE marketplace_stocks_wb SET quantity = 0, in_way_to_client = 0, in_way_from_client = 0, quantity_full = 0, synced_at = ?'
    ).bind(now)
  );

  let totalSellable = 0;
  let skusWithStock = 0;
  const stockByProduct = new Map<string, number>();

  for (const entry of byArticle.values()) {
    const qtyFull = entry.quantity + entry.in_way_to_client + entry.in_way_from_client;
    totalSellable += entry.quantity;
    if (entry.quantity > 0) skusWithStock++;

    stmts.push(
      env.DB.prepare(`
        INSERT INTO marketplace_stocks_wb
          (supplier_article, nm_id, base_sku, pack_factor, quantity, in_way_to_client, in_way_from_client, quantity_full, synced_at)
        VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
        ON CONFLICT (supplier_article) DO UPDATE SET
          nm_id = CASE WHEN excluded.nm_id > 0 THEN excluded.nm_id ELSE marketplace_stocks_wb.nm_id END,
          base_sku = excluded.base_sku,
          quantity = excluded.quantity,
          in_way_to_client = excluded.in_way_to_client,
          in_way_from_client = excluded.in_way_from_client,
          quantity_full = excluded.quantity_full,
          synced_at = excluded.synced_at
      `).bind(
        entry.supplier_article,
        entry.nm_id,
        entry.base_sku,
        entry.quantity,
        entry.in_way_to_client,
        entry.in_way_from_client,
        qtyFull,
        now
      )
    );

    if (validProducts.has(entry.base_sku)) {
      stockByProduct.set(entry.base_sku, (stockByProduct.get(entry.base_sku) ?? 0) + entry.quantity);
    }
  }

  // Keep internal stocks(warehouse_id='wb', stock_state='on_hand') in sync with sellable WB FBO stock
  stmts.push(
    env.DB.prepare(
      "UPDATE stocks SET on_hand = 0, updated_at = ? WHERE warehouse_id = 'wb' AND stock_state = 'on_hand'"
    ).bind(now)
  );

  for (const [productId, qty] of stockByProduct.entries()) {
    stmts.push(
      env.DB.prepare(`
        INSERT INTO stocks (id, warehouse_id, product_id, stock_state, on_hand, last_movement_at, last_counted_at, last_counted_by, updated_at)
        VALUES (?, 'wb', ?, 'on_hand', ?, ?, ?, 'wb-fbo-cron', ?)
        ON CONFLICT (warehouse_id, product_id, stock_state) DO UPDATE SET
          on_hand = excluded.on_hand,
          last_counted_at = excluded.last_counted_at,
          last_counted_by = excluded.last_counted_by,
          updated_at = excluded.updated_at
      `).bind(`stk_wb_${productId}`, productId, qty, now, now, now)
    );
  }

  // Execute in chunks of 40 statements to stay well within D1 batch limits
  for (let i = 0; i < stmts.length; i += 40) {
    await env.DB.batch(stmts.slice(i, i + 40));
  }

  return {
    task_id: taskId,
    rows_downloaded: rows.length,
    skus_with_stock: skusWithStock,
    total_sellable_units: totalSellable,
    synced_at: now,
  };
}
