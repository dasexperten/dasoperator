import { Hono } from 'hono';
import type { Env } from '../types';
import { ok, fail } from '../lib/responses';

// GET /api/marketplaces/shopee/datacenter?days=30
// Shopee Vietnam Data Center, Product Overview, per closed day. The table is
// written by Tet's seat (tet-asean /shopee/datacenter); the ERP only reads it.
const shopeeDatacenter = new Hono<{ Bindings: Env }>();

shopeeDatacenter.get('/shopee/datacenter', async (c) => {
  const days = Math.min(Math.max(parseInt(c.req.query('days') ?? '30', 10) || 30, 1), 366);
  try {
    const exists = await c.env.DB.prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'shopee_datacenter_daily'"
    ).first<{ ok: number }>();
    if (!exists) return ok(c, { table_exists: false, rows: [] });
    const { results } = await c.env.DB.prepare(
      'SELECT * FROM shopee_datacenter_daily ORDER BY day DESC LIMIT ?1'
    ).bind(days).all<Record<string, unknown>>();
    const rows = (results ?? []).map((r) => {
      let top: unknown = [];
      try { top = r.top_products_json ? JSON.parse(String(r.top_products_json)) : []; } catch { top = []; }
      const { top_products_json: _drop, ...rest } = r;
      return { ...rest, top_products: top };
    });
    return ok(c, { table_exists: true, rows });
  } catch (e) {
    return fail(c, 500, [{ code: 'shopee_datacenter_read_failed', message: e instanceof Error ? e.message : 'read failed' }]);
  }
});

export default shopeeDatacenter;
