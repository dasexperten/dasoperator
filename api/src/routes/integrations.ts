// =============================================================================
// /api/integrations
//   GET  /health        — live watchdog snapshot (read-only)
//   POST /watchdog/run  — run the watchdog now (detect + safe-fix + escalate)
// =============================================================================

import { Hono } from 'hono';
import vnEinvoiceOrders from './vn-einvoice';
import vnMarketplaceRun from './vn-marketplace-run';
import type { Env } from '../types';
import { hasModuleAccess, validateSession } from '../lib/auth';
import { computeIntegrationHealth } from '../lib/integration-health';
import { runWatchdog } from '../lib/watchdog';

const route = new Hono<{ Bindings: Env }>();
route.route('/vn-einvoice/orders', vnEinvoiceOrders);
route.route('/vn-einvoice/marketplace-run', vnMarketplaceRun);

for (const path of ['/tiktok-shop/orders', '/vn-marketplaces/:marketplace/orders']) {
  route.use(path, async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    const token = c.req.header('Authorization')?.match(/^Bearer (.+)$/i)?.[1] ?? '';
    const user = await validateSession(c.env.DB, token);
    if (!user) return c.json({ success: false, result: null }, 401);
    if (!hasModuleAccess(user, '/marketplaces')) return c.json({ success: false, result: null }, 403);
    return next();
  });
}

route.get('/vn-marketplaces/:marketplace/orders', async (c) => {
  const marketplace = c.req.param('marketplace');
  if (marketplace !== 'shopee' && marketplace !== 'lazada') return c.json({ success: false }, 404);
  const page = Number(c.req.query('page') ?? 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) return c.json({ success: false }, 400);
  const db = c.env.DB;
  const limit = 50;
  const [shops, totals, orders] = await db.batch<Record<string, unknown>>([
    db.prepare('SELECT shop_id, shop_name FROM vn_marketplace_shops WHERE marketplace = ?').bind(marketplace),
    db.prepare(`SELECT COUNT(*) AS count, MAX(imported_at) AS last_imported
                  FROM vn_marketplace_orders WHERE marketplace = ?`).bind(marketplace),
    db.prepare(`SELECT order_id, created_at, status, total_amount, currency
                  FROM vn_marketplace_orders WHERE marketplace = ?
                  ORDER BY created_at DESC, order_id DESC LIMIT ? OFFSET ?`).bind(marketplace, limit, (page - 1) * limit),
  ]);
  const total = totals?.results[0];
  if (!total || typeof total.count !== 'number' || !orders || !shops) return c.json({ success: false }, 503);
  return c.json({ success: true, result: {
    shop: shops.results[0] ?? null, count: total.count, last_imported: total.last_imported,
    orders: orders.results, page, pages: Math.ceil(total.count / limit),
  } });
});

route.get('/tiktok-shop/orders', async (c) => {
  const shop = 'VNVNLC7GLHU6';
  const since = Math.floor(Date.now() / 1000) - 365 * 86400;
  const [connection, count, orders] = await c.env.DB.batch<Record<string, unknown>>([
    c.env.DB.prepare(`SELECT sealed_grant IS NOT NULL AS authorized, completed_until, last_success, last_error
                        FROM tiktok_shop_connection WHERE shop_code = ?`).bind(shop),
    c.env.DB.prepare(`SELECT COUNT(*) AS count FROM tiktok_shop_orders
                       WHERE shop_code = ? AND created_at >= ?`).bind(shop, since),
    c.env.DB.prepare(`SELECT order_id, status, created_at, currency, total_amount FROM tiktok_shop_orders
                       WHERE shop_code = ? AND created_at >= ? ORDER BY created_at DESC, order_id DESC LIMIT 50`).bind(shop, since),
  ]);
  const state = connection?.results[0];
  const total = count?.results[0]?.count;
  if (!state || typeof total !== 'number' || !orders) return c.json({ success: false, result: null }, 503);
  return c.json({ success: true, result: {
    shop, authorized: Boolean(state.authorized), completed_until: state.completed_until,
    last_success: state.last_success, last_error: state.last_error,
    count: total, orders: orders.results,
  } });
});

route.get('/health', async (c) => {
  const report = await computeIntegrationHealth(c.env);
  return c.json({ success: true, result: report });
});

route.post('/watchdog/run', async (c) => {
  const r = await runWatchdog(c.env);
  return c.json({ success: true, result: r });
});

// GET /api/integrations/vn-einvoice — ERP-visible state of the dedicated
// SwiftHub -> EasyInvoice Worker. The Worker and this screen share D1; no
// provider credential is copied into the main ERP Worker.
route.get('/vn-einvoice', async (c) => {
  try {
    const [lastRun, states, lastDocument] = await Promise.all([
      c.env.DB.prepare(
        `SELECT started_at, finished_at, ok, rows, note, error
           FROM erp_cron_runs
          WHERE worker = 'erp-vn-einvoice'
          ORDER BY id DESC LIMIT 1`,
      ).first<{
        started_at: string | null;
        finished_at: string | null;
        ok: number | null;
        rows: number | null;
        note: string | null;
        error: string | null;
      }>(),
      c.env.DB.prepare(
        `SELECT state, COUNT(*) AS count
           FROM vn_einvoice_documents
          GROUP BY state ORDER BY state`,
      ).all<{ state: string; count: number }>(),
      c.env.DB.prepare(
        `SELECT source_order_id, action, state, invoice_no, provider_error_code,
                provider_message, updated_at
           FROM vn_einvoice_documents
          ORDER BY updated_at DESC LIMIT 1`,
      ).first(),
    ]);

    const counts = Object.fromEntries((states.results ?? []).map((row) => [row.state, row.count]));
    const blocked = (counts.blocked_config ?? 0) + (counts.manual_review ?? 0) + (counts.failed_terminal ?? 0);
    const runBlocked = /\bblocked\b/i.test(lastRun?.note ?? '');
    const status = !lastRun
      ? 'yellow'
      : lastRun.ok === 0 || runBlocked || blocked > 0
        ? 'red'
        : 'green';
    const message = !lastRun
      ? 'Waiting for first worker run'
      : lastRun.ok === 0
        ? 'Worker run failed'
        : runBlocked
          ? 'Provider setup incomplete'
          : blocked > 0
            ? `${blocked} invoice(s) need attention`
            : `${counts.issued ?? 0} archived · ${counts.received ?? 0} queued`;

    return c.json({
      success: true,
      result: {
        status,
        message,
        detail: lastRun?.note ?? null,
        last_run: lastRun,
        states: counts,
        last_document: lastDocument,
      },
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const migrationMissing = /no such table/i.test(detail);
    return c.json({
      success: true,
      result: {
        status: migrationMissing ? 'yellow' : 'red',
        message: migrationMissing ? 'Schema not applied yet' : 'Health probe failed',
        detail: detail.slice(0, 300),
        states: {},
        last_run: null,
        last_document: null,
      },
    });
  }
});

export default route;
