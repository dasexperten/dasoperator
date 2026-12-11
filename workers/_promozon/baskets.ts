// Owner 2026-11-09: basket additions must be visible. Ozon Seller Analytics
// supplies Moscow calendar days. Owner follow-up: compare two completed days,
// yesterday against the day before, independently of same-hour order windows.
type RequestOzon = (path: string, body?: unknown) => Promise<any>;
export const BASKETS_KEY = 'ozon:promotion-monitor:baskets:completed-days:v1';
const LEASE_KEY = 'ozon:promotion-monitor:baskets:attempt';
// Seller API FAQ: /v1/analytics/data is limited to one request per minute.
const MIN_INTERVAL_MS = 60000;

export class BasketRateLimitError extends Error {
  constructor(readonly retryAfterMs: number | null) {
    super('Ozon read /v1/analytics/data: HTTP 429');
  }
}
export function basketDays(at: number) {
  const day = 86400000;
  const yesterday = new Date(at + 3 * 3600000 - day).toISOString().slice(0, 10);
  const day_before_yesterday = new Date(at + 3 * 3600000 - 2 * day).toISOString().slice(0, 10);
  return { yesterday, day_before_yesterday, timezone: 'Europe/Moscow', yesterday_complete: true, day_before_yesterday_complete: true };
}
export type BasketSnapshot = {
  period: ReturnType<typeof basketDays>; as_of: string;
  by_product: Record<string, { yesterday: number | null; day_before_yesterday: number | null }>;
  coverage: { metric: string; analytics_rows: number; mapped_products: number; unmapped_products: number[]; days_observed: string[]; source_timestamp: unknown;
    resolved_source_skus: string[]; ignored_zero_unmapped_skus: string[] };
};
export async function readDailyBaskets(request: RequestOzon, sourceMap: Map<string, number>, productIds: number[], at: number, expectedOffers?: Map<number, string>): Promise<BasketSnapshot> {
  if (!sourceMap.size) throw Error('Ozon basket product mapping unavailable');
  const period = basketDays(at), limit = 1000;
  const response = await request('/v1/analytics/data', {
    date_from: period.day_before_yesterday, date_to: period.yesterday,
    metrics: ['hits_tocart'], dimension: ['sku', 'day'], filters: [],
    sort: [{ key: 'hits_tocart', order: 'DESC' }], limit, offset: 0,
  });
  const data = response?.result?.data;
  if (!Array.isArray(data)) throw Error('Ozon basket analytics response unavailable');
  if (!data.length) throw Error('Ozon daily basket data has not been returned');
  // 48 products × 2 days fit in one page. A full page is not proof of complete
  // coverage; do not save partial counts or hammer the one-request/minute API.
  if (data.length >= limit) throw Error('Ozon basket analytics incomplete: another page is required');
  // Analytics can include historical listing SKUs missing from current sources.
  // Resolve nonzero historical aliases through Ozon's exact SKU lookup, never
  // through a product-name guess or a root-SKU/pack merge.
  const unresolved = [...new Set<string>(data.filter((r: any) => typeof r?.metrics?.[0] === 'number' && r.metrics[0] > 0)
    .map((r: any) => String(r?.dimensions?.[0]?.id ?? '')).filter((sku: string) => !sourceMap.has(sku)))];
  const resolved: string[] = [];
  for (const sku of unresolved) {
    if (!/^\d+$/.test(sku)) throw Error('Ozon basket source SKU invalid');
    const info = await request('/v3/product/info/list', { sku: [sku] });
    const items = info?.items;
    const id = Number(items?.[0]?.id);
    if (!Array.isArray(items) || items.length !== 1 || !productIds.includes(id)
      || (expectedOffers && items[0].offer_id !== expectedOffers.get(id))) {
      throw Error(`Ozon basket SKU mapping unavailable: ${sku}`);
    }
    sourceMap.set(sku, Number(items[0].id));
    resolved.push(sku);
  }
  const days = new Set<string>(data.map((r: any) => r?.dimensions?.[1]?.id));
  const mapped = new Set(sourceMap.values()), by_product: BasketSnapshot['by_product'] = {};
  // If Ozon did not return an entire day, freshness/zero activity is ambiguous.
  // Keep that day unknown instead of manufacturing zeros for the whole shop.
  for (const id of productIds) if (mapped.has(id)) by_product[String(id)] = {
    yesterday: days.has(period.yesterday) ? 0 : null, day_before_yesterday: days.has(period.day_before_yesterday) ? 0 : null };
  const seen = new Set<string>(), ignoredZero = new Set<string>();
  for (const row of data) {
    const sku = String(row?.dimensions?.[0]?.id ?? ''), date = row?.dimensions?.[1]?.id;
    if (!sku || (date !== period.yesterday && date !== period.day_before_yesterday)) throw Error('Ozon basket SKU/day is invalid');
    const key = sku + ':' + date;
    if (seen.has(key)) throw Error('Ozon basket analytics duplicated a SKU/day');
    seen.add(key);
    const count = row?.metrics?.[0];
    if (typeof count !== 'number' || !Number.isFinite(count) || count < 0 || !Number.isInteger(count)) throw Error('Ozon basket count unavailable');
    const id = sourceMap.get(sku);
    // Zero-valued historical rows add no baskets to any product. Record their
    // missing identity explicitly; do not let them blank valid current data.
    if (id == null && count === 0) { ignoredZero.add(sku); continue; }
    if (id == null || !by_product[String(id)]) throw Error(`Ozon basket SKU mapping unavailable: ${sku}`);
    const day = date === period.yesterday ? 'yesterday' : 'day_before_yesterday';
    by_product[String(id)]![day] = (by_product[String(id)]![day] ?? 0) + count;
  }
  return { period, as_of: new Date(at).toISOString(), by_product,
    coverage: { metric: 'hits_tocart', analytics_rows: data.length, mapped_products: Object.keys(by_product).length,
      unmapped_products: productIds.filter(id => !mapped.has(id)), days_observed: [...days].sort(),
      source_timestamp: response.timestamp ?? response.result?.timestamp ?? null,
      resolved_source_skus: resolved, ignored_zero_unmapped_skus: [...ignoredZero] } };
}

export async function loadDailyBaskets(db: D1Database, request: RequestOzon, sourceMap: Map<string, number>, productIds: number[], at: number, expectedOffers?: Map<number, string>, retry?: { now: () => number; sleep: (ms: number) => Promise<void> }) {
  const saved = await db.prepare('SELECT value FROM crm_sync_state WHERE key=?').bind(BASKETS_KEY).first<{ value: string }>();
  let cached: BasketSnapshot | null = null;
  if (saved) { try { cached = JSON.parse(saved.value); } catch { /* invalid cache cannot become zero */ } }
  if (cached?.period.yesterday !== basketDays(at).yesterday || cached?.period.day_before_yesterday !== basketDays(at).day_before_yesterday) cached = null;
  if (cached && at - Date.parse(cached.as_of) < MIN_INTERVAL_MS) return { snapshot: cached, stale: false, error: undefined };
  // The worker and interactive refreshes share an atomic one-minute claim.
  // Every scheduled retry has to acquire the same claim again.
  const claimAttempt = (stamp: number) => db.prepare(`INSERT INTO crm_sync_state(key,value,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
    WHERE crm_sync_state.updated_at <= ? RETURNING key`).bind(LEASE_KEY, String(stamp), stamp, stamp - MIN_INTERVAL_MS).first();
  let stamp = at;
  let claim = await claimAttempt(stamp);
  if (!claim) return { snapshot: cached, stale: Boolean(cached), error: cached ? 'Показан последний успешный срез корзин' : 'Корзины обновляются; запрос ограничен Ozon' };
  for (let attempt = 1; ; attempt++) {
    try {
      const snapshot = await readDailyBaskets(request, sourceMap, productIds, at, expectedOffers);
      snapshot.as_of = new Date(stamp).toISOString();
      await db.prepare('INSERT INTO crm_sync_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE excluded.updated_at >= crm_sync_state.updated_at')
        .bind(BASKETS_KEY, JSON.stringify(snapshot), stamp).run();
      return { snapshot, stale: false, error: undefined };
    } catch (e) {
      const error = e instanceof Error ? e.message : 'Ozon baskets unavailable';
      if (!retry || !(e instanceof BasketRateLimitError) || attempt >= 3) return { snapshot: cached, stale: Boolean(cached), error };
      await retry.sleep(Math.max(MIN_INTERVAL_MS, e.retryAfterMs ?? 0));
      stamp = retry.now();
      // Do not request the old day pair after midnight or compete with a live
      // attempt that acquired the next minute while this worker was waiting.
      if (basketDays(stamp).yesterday !== basketDays(at).yesterday) return { snapshot: cached, stale: Boolean(cached), error };
      claim = await claimAttempt(stamp);
      if (!claim) return { snapshot: cached, stale: Boolean(cached), error };
    }
  }
}
