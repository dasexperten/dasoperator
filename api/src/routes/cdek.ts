// =============================================================================
// /api/cdek/* — B2B CDEK API v2 routes (contract IM-CHEL70-595, OOO CDEK SALES, VAT 5%)
// Owner 2026-12-16: B2B deliveries from Saransk warehouse (SRN, city 417) only.
// Never connected to dasexperten.ru storefront or crm_orders_ru.
// =============================================================================

import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../types';
import { ok, fail } from '../lib/responses';
import { validateSession, hasModuleAccess, type AuthUser } from '../lib/auth';
import {
  CdekError,
  DEFAULT_CDEK_CONTRACT,
  DEFAULT_ORIGIN_CITY_CODE,
  DEFAULT_ORIGIN_WAREHOUSE,
  DEFAULT_VAT_RATE,
  hasCdekCredentials,
  getCdekToken,
  searchCdekCities,
  listCdekPoints,
  calculateCdekTariffs,
  createCdekOrder,
  getCdekOrder,
  cancelCdekOrder,
  createCdekIntake,
  downloadCdekPdf,
  extractLatestStatus,
  registerCdekWebhook,
} from '../lib/cdek';

type CdekVars = { user: AuthUser };
const route = new Hono<{ Bindings: Env; Variables: CdekVars }>();

route.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  const bearer = /^Bearer\s+(.+)$/i.exec(c.req.header('Authorization') || '')?.[1]?.trim();
  const user = bearer ? await validateSession(c.env.DB, bearer) : null;
  if (!user) return fail(c, 401, [{ code: 'unauthorized', message: 'Valid ERP session required' }]);
  if (!hasModuleAccess(user, '/cdek') && !hasModuleAccess(user, '/warehouses')) {
    return fail(c, 403, [{ code: 'forbidden', message: 'CDEK B2B access denied' }]);
  }
  c.set('user', user);
  return next();
});

route.onError((err, c) => {
  if (err instanceof CdekError) {
    const status = (err.status >= 400 && err.status < 600 ? err.status : 502) as 400 | 401 | 403 | 404 | 422 | 502 | 503 | 504;
    return fail(c, status, [{ code: 'cdek_error', message: err.message, details: err.details }]);
  }
  return fail(c, 500, [{ code: 'internal_error', message: err instanceof Error ? err.message : String(err) }]);
});

// GET /api/cdek/health — live OAuth check (never returns secret values)
route.get('/health', async (c) => {
  const configured = hasCdekCredentials(c.env);
  if (!configured) {
    return ok(c, {
      configured: false,
      oauth_ok: false,
      contract: DEFAULT_CDEK_CONTRACT,
      origin_warehouse: DEFAULT_ORIGIN_WAREHOUSE,
      origin_city_code: DEFAULT_ORIGIN_CITY_CODE,
      vat_rate: DEFAULT_VAT_RATE,
    });
  }
  try {
    await getCdekToken(c.env);
    return ok(c, {
      configured: true,
      oauth_ok: true,
      contract: DEFAULT_CDEK_CONTRACT,
      origin_warehouse: DEFAULT_ORIGIN_WAREHOUSE,
      origin_city_code: DEFAULT_ORIGIN_CITY_CODE,
      vat_rate: DEFAULT_VAT_RATE,
    });
  } catch (e) {
    return ok(c, {
      configured: true,
      oauth_ok: false,
      error: e instanceof Error ? e.message : String(e),
      contract: DEFAULT_CDEK_CONTRACT,
      origin_warehouse: DEFAULT_ORIGIN_WAREHOUSE,
      origin_city_code: DEFAULT_ORIGIN_CITY_CODE,
      vat_rate: DEFAULT_VAT_RATE,
    });
  }
});

// GET /api/cdek/cities?q=Москва
route.get('/cities', async (c) => {
  const q = (c.req.query('q') || '').trim();
  if (q.length < 2) return ok(c, { cities: [] });
  const cities = await searchCdekCities(c.env, q);
  return ok(c, { cities });
});

// GET /api/cdek/points?city_code=44&type=PVZ
route.get('/points', async (c) => {
  const cityCode = Number(c.req.query('city_code'));
  if (!Number.isSafeInteger(cityCode) || cityCode <= 0) {
    return fail(c, 400, [{ code: 'invalid_city', message: 'Valid city_code required' }]);
  }
  const typeRaw = (c.req.query('type') || 'ALL').toUpperCase();
  const type = typeRaw === 'PVZ' || typeRaw === 'POSTAMAT' ? typeRaw : 'ALL';
  const points = await listCdekPoints(c.env, cityCode, type);
  return ok(c, { points: points.slice(0, 200), total: points.length });
});

const pkgSchema = z.object({
  weight: z.number().int().min(100).max(500_000),
  length: z.number().int().min(1).max(300).optional(),
  width: z.number().int().min(1).max(300).optional(),
  height: z.number().int().min(1).max(300).optional(),
});

const tariffSchema = z.object({
  type: z.number().int().min(1).max(2).default(2),
  from_city_code: z.number().int().positive().default(DEFAULT_ORIGIN_CITY_CODE),
  to_city_code: z.number().int().positive(),
  packages: z.array(pkgSchema).min(1).max(100),
});

// POST /api/cdek/tariffs — live B2B tariff calculator
route.post('/tariffs', async (c) => {
  const parsed = tariffSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return fail(c, 400, [{ code: 'invalid_input', message: parsed.error.issues[0]?.message || 'Invalid tariff request' }]);
  }
  const tariffs = await calculateCdekTariffs(c.env, parsed.data);
  return ok(c, {
    contract: DEFAULT_CDEK_CONTRACT,
    vat_rate: DEFAULT_VAT_RATE,
    from_city_code: parsed.data.from_city_code,
    to_city_code: parsed.data.to_city_code,
    packages_count: parsed.data.packages.length,
    total_weight_g: parsed.data.packages.reduce((s, p) => s + p.weight, 0),
    tariffs,
  });
});

// GET /api/cdek/shipments — list B2B shipments from D1 (optional ?operation_id= filter)
route.get('/shipments', async (c) => {
  const limit = Math.min(Math.max(Number(c.req.query('limit') || 50), 1), 200);
  const opId = (c.req.query('operation_id') || '').trim();
  const res = opId
    ? await c.env.DB.prepare(
        `SELECT s.*, p.trade_name AS partner_name
         FROM cdek_shipments s
         LEFT JOIN partners p ON p.id = s.partner_id
         WHERE s.operation_id = ?1
         ORDER BY s.created_at DESC
         LIMIT ?2`
      ).bind(opId, limit).all()
    : await c.env.DB.prepare(
        `SELECT s.*, p.trade_name AS partner_name
         FROM cdek_shipments s
         LEFT JOIN partners p ON p.id = s.partner_id
         ORDER BY s.created_at DESC
         LIMIT ?1`
      ).bind(limit).all();
  return ok(c, { shipments: res.results ?? [] });
});

const createShipmentSchema = z.object({
  order_type: z.number().int().min(1).max(2).default(2),
  tariff_code: z.number().int().positive(),
  tariff_name: z.string().max(200).optional(),
  partner_id: z.string().max(120).optional().nullable(),
  operation_id: z.string().max(120).optional().nullable(),
  from_warehouse_id: z.string().max(40).default(DEFAULT_ORIGIN_WAREHOUSE),
  from_city_code: z.number().int().positive().default(DEFAULT_ORIGIN_CITY_CODE),
  from_address: z.string().max(300).optional(),
  sender_name: z.string().min(2).max(160).default('ООО «Дас Экспертен Евразия»'),
  sender_phone: z.string().min(6).max(40).default('+79309554025'),
  shipment_point: z.string().max(40).optional(),
  to_city_code: z.number().int().positive().optional(),
  to_city_name: z.string().max(160).optional(),
  to_address: z.string().max(300).optional(),
  delivery_point: z.string().max(40).optional(),
  recipient_name: z.string().min(2).max(160),
  recipient_phone: z.string().min(6).max(40),
  recipient_company: z.string().max(200).optional(),
  packages: z.array(pkgSchema).min(1).max(100),
  comment: z.string().max(500).optional(),
});

// POST /api/cdek/shipments — create real B2B CDEK order + save in D1
route.post('/shipments', async (c) => {
  const parsed = createShipmentSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return fail(c, 400, [{ code: 'invalid_input', message: parsed.error.issues[0]?.message || 'Invalid shipment payload' }]);
  }
  const d = parsed.data;
  if (!d.delivery_point && (!d.to_city_code || !d.to_address)) {
    return fail(c, 400, [{ code: 'invalid_destination', message: 'Provide either delivery_point (PVZ) or to_city_code + to_address' }]);
  }

  const localId = `cdek_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const cdekPayload: Record<string, unknown> = {
    type: d.order_type,
    number: localId,
    tariff_code: d.tariff_code,
    comment: d.comment || `B2B DEE ${d.recipient_company || d.recipient_name}`,
    sender: {
      company: 'ООО «Дас Экспертен Евразия»',
      name: d.sender_name,
      phones: [{ number: d.sender_phone }],
    },
    recipient: {
      ...(d.recipient_company ? { company: d.recipient_company } : {}),
      name: d.recipient_name,
      phones: [{ number: d.recipient_phone }],
    },
    ...(d.shipment_point
      ? { shipment_point: d.shipment_point }
      : { from_location: { code: d.from_city_code, address: d.from_address || 'ул. Промышленная 1-я, 23' } }),
    ...(d.delivery_point
      ? { delivery_point: d.delivery_point }
      : { to_location: { code: d.to_city_code, address: d.to_address } }),
    packages: d.packages.map((p, idx) => ({
      number: `${localId}-${idx + 1}`,
      weight: p.weight,
      ...(p.length ? { length: p.length } : {}),
      ...(p.width ? { width: p.width } : {}),
      ...(p.height ? { height: p.height } : {}),
      comment: d.comment || 'Средства гигиены полости рта Das Experten',
    })),
  };

  const cdekRes = await createCdekOrder(c.env, cdekPayload);
  const cdekUuid = cdekRes.entity?.uuid || null;
  const cdekNumber = cdekRes.entity?.cdek_number || null;
  const st = extractLatestStatus(cdekRes);
  const deliverySum = cdekRes.entity?.delivery_detail?.delivery_sum ?? null;
  const totalWeight = d.packages.reduce((s, p) => s + p.weight, 0);
  const now = Math.floor(Date.now() / 1000);
  const user = c.get('user');

  await c.env.DB.prepare(
    `INSERT INTO cdek_shipments (
       id, contract_number, cdek_uuid, cdek_number, order_type, tariff_code, tariff_name,
       partner_id, operation_id, from_warehouse_id, from_city_code, from_address,
       to_city_code, to_city_name, to_address, delivery_point,
       recipient_name, recipient_phone, recipient_company,
       packages_count, total_weight_g, delivery_sum_rub, vat_rate,
       status_code, status_name, status_updated_at, comment, raw_json, created_by, created_at, updated_at
     ) VALUES (
       ?1, ?2, ?3, ?4, ?5, ?6, ?7,
       ?8, ?9, ?10, ?11, ?12,
       ?13, ?14, ?15, ?16,
       ?17, ?18, ?19,
       ?20, ?21, ?22, ?23,
       ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31
     )`
  ).bind(
    localId, DEFAULT_CDEK_CONTRACT, cdekUuid, cdekNumber, d.order_type, d.tariff_code, d.tariff_name || null,
    d.partner_id || null, d.operation_id || null, d.from_warehouse_id, d.from_city_code, d.from_address || null,
    d.to_city_code || null, d.to_city_name || null, d.to_address || null, d.delivery_point || null,
    d.recipient_name, d.recipient_phone, d.recipient_company || null,
    d.packages.length, totalWeight, deliverySum, DEFAULT_VAT_RATE,
    st.code, st.name, st.date_time, d.comment || null, JSON.stringify(cdekRes), user.name, now, now
  ).run();

  const row = await c.env.DB.prepare('SELECT * FROM cdek_shipments WHERE id = ?1').bind(localId).first();
  return ok(c, { shipment: row, cdek: cdekRes });
});

// POST /api/cdek/shipments/:id/refresh — pull live status & tracking number from CDEK
route.post('/shipments/:id/refresh', async (c) => {
  const id = c.req.param('id');
  const row = await c.env.DB.prepare('SELECT * FROM cdek_shipments WHERE id = ?1').bind(id).first<{ cdek_uuid?: string }>();
  if (!row?.cdek_uuid) return fail(c, 404, [{ code: 'not_found', message: 'Shipment not found' }]);

  const cdekRes = await getCdekOrder(c.env, row.cdek_uuid);
  const st = extractLatestStatus(cdekRes);
  const now = Math.floor(Date.now() / 1000);
  await c.env.DB.prepare(
    `UPDATE cdek_shipments
     SET cdek_number = COALESCE(?1, cdek_number),
         delivery_sum_rub = COALESCE(?2, delivery_sum_rub),
         status_code = ?3, status_name = ?4, status_updated_at = ?5,
         raw_json = ?6, updated_at = ?7
     WHERE id = ?8`
  ).bind(
    cdekRes.entity?.cdek_number || null,
    cdekRes.entity?.delivery_detail?.delivery_sum ?? null,
    st.code, st.name, st.date_time,
    JSON.stringify(cdekRes), now, id
  ).run();

  const updated = await c.env.DB.prepare('SELECT * FROM cdek_shipments WHERE id = ?1').bind(id).first();
  return ok(c, { shipment: updated });
});

// POST /api/cdek/shipments/:id/intake — call courier pickup from Saransk warehouse
const intakeSchema = z.object({
  intake_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  intake_time_from: z.string().regex(/^\d{2}:\d{2}$/).default('10:00'),
  intake_time_to: z.string().regex(/^\d{2}:\d{2}$/).default('18:00'),
  comment: z.string().max(300).optional(),
});

route.post('/shipments/:id/intake', async (c) => {
  const id = c.req.param('id');
  const parsed = intakeSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return fail(c, 400, [{ code: 'invalid_input', message: 'Provide intake_date (YYYY-MM-DD)' }]);
  }
  const row = await c.env.DB.prepare('SELECT * FROM cdek_shipments WHERE id = ?1').bind(id).first<{ cdek_uuid?: string }>();
  if (!row?.cdek_uuid) return fail(c, 404, [{ code: 'not_found', message: 'Shipment not found' }]);

  const res = await createCdekIntake(c.env, {
    order_uuid: row.cdek_uuid,
    intake_date: parsed.data.intake_date,
    intake_time_from: parsed.data.intake_time_from,
    intake_time_to: parsed.data.intake_time_to,
    ...(parsed.data.comment ? { comment: parsed.data.comment } : {}),
  });
  const intakeUuid = res.entity?.uuid || null;
  if (intakeUuid) {
    await c.env.DB.prepare('UPDATE cdek_shipments SET intake_uuid = ?1, updated_at = ?2 WHERE id = ?3')
      .bind(intakeUuid, Math.floor(Date.now() / 1000), id)
      .run();
  }
  return ok(c, { intake_uuid: intakeUuid, cdek: res });
});

// GET /api/cdek/shipments/:id/pdf?kind=waybill|barcode
route.get('/shipments/:id/pdf', async (c) => {
  const id = c.req.param('id');
  const kind = c.req.query('kind') === 'barcode' ? 'barcode' : 'waybill';
  const row = await c.env.DB.prepare('SELECT cdek_uuid, cdek_number FROM cdek_shipments WHERE id = ?1')
    .bind(id)
    .first<{ cdek_uuid?: string; cdek_number?: string }>();
  if (!row?.cdek_uuid) return fail(c, 404, [{ code: 'not_found', message: 'Shipment not found' }]);

  const bytes = await downloadCdekPdf(c.env, kind, row.cdek_uuid);
  const fname = `cdek-${kind}-${row.cdek_number || id}.pdf`;
  return new Response(bytes, {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${fname}"`,
      'Cache-Control': 'private, no-store',
    },
  });
});

// DELETE /api/cdek/shipments/:id — cancel CDEK order
route.delete('/shipments/:id', async (c) => {
  const id = c.req.param('id');
  const row = await c.env.DB.prepare('SELECT cdek_uuid FROM cdek_shipments WHERE id = ?1').bind(id).first<{ cdek_uuid?: string }>();
  if (!row?.cdek_uuid) return fail(c, 404, [{ code: 'not_found', message: 'Shipment not found' }]);

  const cdekRes = await cancelCdekOrder(c.env, row.cdek_uuid);
  await c.env.DB.prepare(
    `UPDATE cdek_shipments SET status_code = 'CANCELLED', status_name = 'Отменён', updated_at = ?1 WHERE id = ?2`
  ).bind(Math.floor(Date.now() / 1000), id).run();
  return ok(c, { cancelled: true, cdek: cdekRes });
});

// POST /api/cdek/webhook/register — register ORDER_STATUS webhook on CDEK
route.post('/webhook/register', async (c) => {
  const user = c.get('user');
  if (user.role !== 'admin') return fail(c, 403, [{ code: 'forbidden', message: 'Admin required' }]);
  const url = 'https://dasoperator-api.dasexperten.workers.dev/webhooks/cdek';
  const res = await registerCdekWebhook(c.env, url);
  return ok(c, { url, cdek: res });
});

// Public webhook handler — verifies every callback by re-reading the order from CDEK API.
export async function handleCdekWebhook(env: Env, body: unknown): Promise<{ updated: boolean; uuid?: string }> {
  const payload = body as { type?: string; uuid?: string; attributes?: { cdek_number?: string } } | null;
  const uuid = typeof payload?.uuid === 'string' ? payload.uuid.trim() : '';
  if (!uuid || uuid.length > 80) return { updated: false };

  const existing = await env.DB.prepare('SELECT id FROM cdek_shipments WHERE cdek_uuid = ?1').bind(uuid).first<{ id: string }>();
  if (!existing) return { updated: false, uuid };

  const live = await getCdekOrder(env, uuid);
  const st = extractLatestStatus(live);
  await env.DB.prepare(
    `UPDATE cdek_shipments
     SET cdek_number = COALESCE(?1, cdek_number),
         delivery_sum_rub = COALESCE(?2, delivery_sum_rub),
         status_code = ?3, status_name = ?4, status_updated_at = ?5,
         raw_json = ?6, updated_at = ?7
     WHERE id = ?8`
  ).bind(
    live.entity?.cdek_number || null,
    live.entity?.delivery_detail?.delivery_sum ?? null,
    st.code, st.name, st.date_time,
    JSON.stringify(live), Math.floor(Date.now() / 1000), existing.id
  ).run();
  return { updated: true, uuid };
}

export default route;
