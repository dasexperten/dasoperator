import type { Env } from '../types';

export const LOW_STOCK_THRESHOLD = 30;
// Ozon stocks are written once a day at 20:30 UTC and the guard runs at 04:30 UTC,
// so a healthy snapshot is just over 8 hours old. 12 hours leaves room for a late
// start and still rejects the previous day's snapshot (32 hours old).
export const MAX_STOCK_AGE_SEC = 12 * 3600;

const OZON_SELLER_BASE = 'https://api-seller.ozon.ru';
const OZON_PERF_BASE = 'https://api-performance.ozon.ru';

interface SeedRow {
  campaign_id: string;
  sku: string;
  offer_id: string;
  original_bid: string;
  paused_stock: number;
}

// 21 SKU-campaign links removed on 2026-12-10 so they auto-restore once free stock >= 30.
const INITIAL_PAUSED_SEEDS: SeedRow[] = [
  { campaign_id: '10342501', sku: '1623664565', offer_id: 'DE208AA', original_bid: '8000000', paused_stock: 0 },
  { campaign_id: '10342501', sku: '1359459315', offer_id: 'DE205AA', original_bid: '8000000', paused_stock: 1 },
  { campaign_id: '10662914', sku: '1392424915', offer_id: 'DE115', original_bid: '4000000', paused_stock: 19 },
  { campaign_id: '10701734', sku: '4140125156', offer_id: 'DE117AA', original_bid: '5000000', paused_stock: 0 },
  { campaign_id: '10701734', sku: '2153805459', offer_id: 'DE119AA', original_bid: '5000000', paused_stock: 0 },
  { campaign_id: '10701734', sku: '1277181098', offer_id: 'DE105AAAA', original_bid: '5000000', paused_stock: 1 },
  { campaign_id: '10701734', sku: '1277335147', offer_id: 'DE116AAAA', original_bid: '5000000', paused_stock: 0 },
  { campaign_id: '10701734', sku: '1278197656', offer_id: 'DE120AAAA', original_bid: '5000000', paused_stock: 0 },
  { campaign_id: '13880562', sku: '1392424915', offer_id: 'DE115', original_bid: '2000000', paused_stock: 19 },
  { campaign_id: '13880562', sku: '1359459315', offer_id: 'DE205AA', original_bid: '3000000', paused_stock: 1 },
  { campaign_id: '13880562', sku: '1401540760', offer_id: 'DE207AA', original_bid: '3000000', paused_stock: 0 },
  { campaign_id: '13880562', sku: '1623664565', offer_id: 'DE208AA', original_bid: '3000000', paused_stock: 0 },
  { campaign_id: '13957966', sku: '1359459315', offer_id: 'DE205AA', original_bid: '10000000', paused_stock: 1 },
  { campaign_id: '13965971', sku: '4140125156', offer_id: 'DE117AA', original_bid: '3000000', paused_stock: 0 },
  { campaign_id: '13965971', sku: '580791072', offer_id: 'DE125', original_bid: '3000000', paused_stock: 0 },
  { campaign_id: '13965971', sku: '580796770', offer_id: 'DE126', original_bid: '3000000', paused_stock: 0 },
  { campaign_id: '13965971', sku: '971262591', offer_id: 'DE114', original_bid: '3000000', paused_stock: 0 },
  { campaign_id: '13965971', sku: '2153805459', offer_id: 'DE119AA', original_bid: '3000000', paused_stock: 0 },
  { campaign_id: '13965971', sku: '1277181098', offer_id: 'DE105AAAA', original_bid: '3000000', paused_stock: 1 },
  { campaign_id: '13965971', sku: '1277335147', offer_id: 'DE116AAAA', original_bid: '3000000', paused_stock: 0 },
  { campaign_id: '13965971', sku: '1278197656', offer_id: 'DE120AAAA', original_bid: '3000000', paused_stock: 0 },
];

export interface StockGuardReport {
  skipped?: string;
  paused: Array<{ campaignId: string; sku: string; offerId: string; freeStock: number }>;
  restored: Array<{ campaignId: string; sku: string; offerId: string; freeStock: number }>;
  errors: string[];
}

/** A skipped or partly failed run is a failure, never a recovery. */
export function assertGuardCompleted(report: StockGuardReport): void {
  if (report.skipped) throw new Error(`Stock guard skipped: ${report.skipped}`);
  if (report.errors.length > 0) throw new Error(`Stock guard incomplete: ${report.errors.join('; ')}`);
}

async function ensureGuardTable(db: D1Database, nowSec: number): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ozon_perf_stock_guard (
        campaign_id TEXT NOT NULL,
        sku TEXT NOT NULL,
        offer_id TEXT NOT NULL,
        original_bid TEXT NOT NULL,
        paused_at INTEGER NOT NULL,
        paused_stock INTEGER NOT NULL,
        restored_at INTEGER,
        PRIMARY KEY (campaign_id, sku)
      )`
    )
    .run();

  const stmts = INITIAL_PAUSED_SEEDS.map((s) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO ozon_perf_stock_guard
         (campaign_id, sku, offer_id, original_bid, paused_at, paused_stock, restored_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`
      )
      .bind(s.campaign_id, s.sku, s.offer_id, s.original_bid, nowSec, s.paused_stock)
  );
  if (stmts.length > 0) {
    await db.batch(stmts);
  }
}

async function fetchProductSkus(
  clientId: string,
  apiKey: string,
  productIds: number[],
): Promise<Map<number, { sku: string; offerId: string }>> {
  const map = new Map<number, { sku: string; offerId: string }>();
  for (let i = 0; i < productIds.length; i += 1000) {
    const chunk = productIds.slice(i, i + 1000);
    const resp = await fetch(`${OZON_SELLER_BASE}/v3/product/info/list`, {
      method: 'POST',
      headers: {
        'Client-Id': clientId,
        'Api-Key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ product_id: chunk }),
    });
    if (!resp.ok) {
      throw new Error(`Seller /v3/product/info/list HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as {
      items?: Array<{ id?: number; sku?: number; offer_id?: string; sources?: Array<{ source?: string; sku?: number }> }>;
    };
    for (const item of data.items ?? []) {
      const pid = Number(item.id ?? 0);
      const fboSource = (item.sources ?? []).find((s) => s.source === 'sds' || s.source === 'fbo') ?? (item.sources ?? [])[0];
      const skuNum = Number(item.sku ?? fboSource?.sku ?? 0);
      if (pid > 0 && skuNum > 0) {
        map.set(pid, { sku: String(skuNum), offerId: String(item.offer_id ?? '') });
      }
    }
  }
  return map;
}

async function mintPerfToken(clientId: string, clientSecret: string): Promise<string> {
  const resp = await fetch(`${OZON_PERF_BASE}/api/client/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'client_credentials',
    }),
  });
  if (!resp.ok) {
    throw new Error(`Perf /api/client/token HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error('Perf token missing access_token');
  }
  return data.access_token;
}

export async function runOzonPerfStockGuard(
  env: Env,
  opts?: { nowSec?: number },
): Promise<StockGuardReport> {
  const nowSec = opts?.nowSec ?? Math.floor(Date.now() / 1000);
  const report: StockGuardReport = { paused: [], restored: [], errors: [] };

  if (!env.OZON_CLIENT_ID || !env.OZON_API_KEY || !env.OZON_PERF_CLIENT_ID || !env.OZON_PERF_CLIENT_SECRET) {
    return { ...report, skipped: 'missing_credentials' };
  }

  await ensureGuardTable(env.DB, nowSec);

  const stockRows = await env.DB.prepare(
    `SELECT offer_id, product_id,
            MAX(0, COALESCE(fbo_available, 0) - COALESCE(fbo_reserved, 0))
            + MAX(0, COALESCE(fbs_available, 0)) AS free_stock,
            synced_at
     FROM marketplace_stocks_ozon`
  ).all<{ offer_id: string; product_id: number; free_stock: number; synced_at: number }>();

  const rows = stockRows.results ?? [];
  if (rows.length === 0) {
    return { ...report, skipped: 'stale_erp_stocks' };
  }
  let maxSyncedAt = 0;
  for (const r of rows) {
    const ts = Number(r.synced_at ?? 0);
    if (ts > maxSyncedAt) maxSyncedAt = ts;
  }
  if (maxSyncedAt === 0 || nowSec - maxSyncedAt > MAX_STOCK_AGE_SEC) {
    return { ...report, skipped: 'stale_erp_stocks' };
  }

  const productIds = rows.map((r) => Number(r.product_id ?? 0)).filter((id) => id > 0);
  const pidToSku = await fetchProductSkus(env.OZON_CLIENT_ID, env.OZON_API_KEY, productIds);

  const stockBySku = new Map<string, { offerId: string; freeStock: number }>();
  const stockByOffer = new Map<string, number>();
  for (const r of rows) {
    const offerId = String(r.offer_id ?? '');
    const free = Number(r.free_stock ?? 0);
    if (offerId) stockByOffer.set(offerId, free);
    const mapped = pidToSku.get(Number(r.product_id ?? 0));
    if (mapped?.sku) {
      stockBySku.set(mapped.sku, { offerId: mapped.offerId || offerId, freeStock: free });
    }
  }

  const perfToken = await mintPerfToken(env.OZON_PERF_CLIENT_ID, env.OZON_PERF_CLIENT_SECRET);
  const perfHeaders = {
    Authorization: `Bearer ${perfToken}`,
    'Content-Type': 'application/json',
  };

  const campResp = await fetch(`${OZON_PERF_BASE}/api/client/campaign`, {
    method: 'GET',
    headers: perfHeaders,
  });
  if (!campResp.ok) {
    throw new Error(`Perf /api/client/campaign HTTP ${campResp.status}`);
  }
  const campData = (await campResp.json()) as {
    list?: Array<{ id?: string | number; state?: string; advObjectType?: string; title?: string }>;
  };
  const runningSkuCampaigns = (campData.list ?? []).filter(
    (c) => c.state === 'CAMPAIGN_STATE_RUNNING' && c.advObjectType === 'SKU' && c.id != null
  );

  const activeProductsByCampaign = new Map<string, Set<string>>();

  // 1. Pause pass: remove any SKU with free_stock < LOW_STOCK_THRESHOLD
  for (const camp of runningSkuCampaigns) {
    const campaignId = String(camp.id);
    const prodResp = await fetch(`${OZON_PERF_BASE}/api/client/campaign/${campaignId}/v2/products`, {
      method: 'GET',
      headers: perfHeaders,
    });
    if (!prodResp.ok) {
      report.errors.push(`GET ${campaignId}/v2/products HTTP ${prodResp.status}`);
      continue;
    }
    const prodData = (await prodResp.json()) as {
      products?: Array<{ sku?: string | number; id?: string | number; bid?: string | number }>;
      list?: Array<{ sku?: string | number; id?: string | number; bid?: string | number }>;
    };
    const prods = prodData.products ?? prodData.list ?? [];
    const presentSet = new Set<string>();
    const toPause: Array<{ sku: string; offerId: string; originalBid: string; freeStock: number }> = [];

    for (const p of prods) {
      const sku = String(p.sku ?? p.id ?? '');
      if (!sku) continue;
      presentSet.add(sku);
      const st = stockBySku.get(sku);
      if (st && st.freeStock < LOW_STOCK_THRESHOLD) {
        toPause.push({
          sku,
          offerId: st.offerId,
          originalBid: String(p.bid ?? '0'),
          freeStock: st.freeStock,
        });
      }
    }
    activeProductsByCampaign.set(campaignId, presentSet);

    if (toPause.length > 0) {
      const delResp = await fetch(`${OZON_PERF_BASE}/api/client/campaign/${campaignId}/products/delete`, {
        method: 'POST',
        headers: perfHeaders,
        body: JSON.stringify({ sku: toPause.map((x) => x.sku) }),
      });
      if (!delResp.ok) {
        report.errors.push(`DELETE ${campaignId} HTTP ${delResp.status}`);
        continue;
      }
      const stmts = toPause.map((x) =>
        env.DB.prepare(
          `INSERT OR REPLACE INTO ozon_perf_stock_guard
           (campaign_id, sku, offer_id, original_bid, paused_at, paused_stock, restored_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL)`
        ).bind(campaignId, x.sku, x.offerId, x.originalBid, nowSec, x.freeStock)
      );
      await env.DB.batch(stmts);
      for (const x of toPause) {
        presentSet.delete(x.sku);
        report.paused.push({ campaignId, sku: x.sku, offerId: x.offerId, freeStock: x.freeStock });
      }
    }
  }

  // 2. Restore pass: re-enable previously paused SKUs whose free_stock >= LOW_STOCK_THRESHOLD
  const pausedRows = await env.DB.prepare(
    `SELECT campaign_id, sku, offer_id, original_bid
     FROM ozon_perf_stock_guard
     WHERE restored_at IS NULL`
  ).all<{ campaign_id: string; sku: string; offer_id: string; original_bid: string }>();

  const toRestoreByCampaign = new Map<
    string,
    Array<{ sku: string; offerId: string; originalBid: string; freeStock: number }>
  >();

  for (const row of pausedRows.results ?? []) {
    const presentSet = activeProductsByCampaign.get(row.campaign_id);
    if (!presentSet) continue; // campaign not running or failed to read
    if (presentSet.has(row.sku)) {
      // Already present in campaign — mark restored
      await env.DB.prepare(
        `UPDATE ozon_perf_stock_guard SET restored_at = ? WHERE campaign_id = ? AND sku = ?`
      ).bind(nowSec, row.campaign_id, row.sku).run();
      continue;
    }

    const freeFromSku = stockBySku.get(row.sku)?.freeStock;
    const freeFromOffer = stockByOffer.get(row.offer_id);
    const freeStock = freeFromSku ?? freeFromOffer;
    if (freeStock === undefined || freeStock < LOW_STOCK_THRESHOLD) continue;

    const list = toRestoreByCampaign.get(row.campaign_id) ?? [];
    list.push({ sku: row.sku, offerId: row.offer_id, originalBid: row.original_bid, freeStock });
    toRestoreByCampaign.set(row.campaign_id, list);
  }

  for (const [campaignId, items] of toRestoreByCampaign.entries()) {
    const addResp = await fetch(`${OZON_PERF_BASE}/api/client/campaign/${campaignId}/products`, {
      method: 'POST',
      headers: perfHeaders,
      body: JSON.stringify({
        bids: items.map((x) => ({ sku: x.sku, bid: x.originalBid })),
      }),
    });
    if (!addResp.ok) {
      report.errors.push(`RESTORE ${campaignId} HTTP ${addResp.status}`);
      continue;
    }
    const stmts = items.map((x) =>
      env.DB.prepare(
        `UPDATE ozon_perf_stock_guard SET restored_at = ? WHERE campaign_id = ? AND sku = ?`
      ).bind(nowSec, campaignId, x.sku)
    );
    await env.DB.batch(stmts);
    for (const x of items) {
      report.restored.push({ campaignId, sku: x.sku, offerId: x.offerId, freeStock: x.freeStock });
    }
  }

  return report;
}
