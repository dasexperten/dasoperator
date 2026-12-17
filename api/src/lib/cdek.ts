// =============================================================================
// CDEK API v2 client — B2B deliveries from Saransk warehouse (SRN, city 417).
// Contract IM-CHEL70-595 (OOO CDEK SALES, VAT 5%).
// Credentials live in Worker secrets CDEK_CLIENT_ID / CDEK_CLIENT_SECRET
// (mirror: SECRETS/cdek.md in both organizacia/secrets and das-architektura/main).
// =============================================================================

import type { Env } from '../types';

export const CDEK_API_BASE = 'https://api.cdek.ru/v2';
export const DEFAULT_CDEK_CONTRACT = 'IM-CHEL70-595';
export const DEFAULT_ORIGIN_WAREHOUSE = 'srn';
export const DEFAULT_ORIGIN_CITY_CODE = 417; // Saransk
export const DEFAULT_VAT_RATE = 5;

const TOKEN_CACHE_KEY = 'cdek:oauth:token:im-chel70-595';
const TOKEN_TTL_SEC = 3300; // CDEK tokens last 3600s; refresh with 5m margin
const PVZ_CACHE_TTL_SEC = 6 * 3600;

export class CdekError extends Error {
  status: number;
  details: unknown;
  constructor(message: string, status = 502, details?: unknown) {
    super(message);
    this.name = 'CdekError';
    this.status = status;
    this.details = details;
  }
}

export function hasCdekCredentials(env: Env): boolean {
  return Boolean(env.CDEK_CLIENT_ID?.trim() && env.CDEK_CLIENT_SECRET?.trim());
}

export async function getCdekToken(env: Env, forceRefresh = false): Promise<string> {
  if (!hasCdekCredentials(env)) {
    throw new CdekError('CDEK_CLIENT_ID / CDEK_CLIENT_SECRET not configured on dasoperator-api', 503);
  }
  if (!forceRefresh && env.CACHE) {
    const cached = await env.CACHE.get(TOKEN_CACHE_KEY);
    if (cached) return cached;
  }
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: env.CDEK_CLIENT_ID!.trim(),
    client_secret: env.CDEK_CLIENT_SECRET!.trim(),
  });
  const resp = await fetch(`${CDEK_API_BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const json = await resp.json().catch(() => null) as { access_token?: string; expires_in?: number; error_description?: string } | null;
  if (!resp.ok || !json?.access_token) {
    throw new CdekError(json?.error_description || `CDEK OAuth failed (${resp.status})`, resp.status >= 400 ? resp.status : 502, json);
  }
  if (env.CACHE) {
    const ttl = Math.max(60, Math.min(TOKEN_TTL_SEC, Number(json.expires_in || 3600) - 300));
    await env.CACHE.put(TOKEN_CACHE_KEY, json.access_token, { expirationTtl: ttl });
  }
  return json.access_token;
}

export async function cdekJson<T = unknown>(
  env: Env,
  path: string,
  init: { method?: string; body?: unknown } = {}
): Promise<T> {
  const attempt = async (forceRefresh: boolean): Promise<Response> => {
    const token = await getCdekToken(env, forceRefresh);
    return fetch(`${CDEK_API_BASE}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(25_000),
    });
  };

  let resp = await attempt(false);
  if (resp.status === 401) {
    resp = await attempt(true);
  }
  const text = await resp.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 500) }; }
  if (!resp.ok) {
    const errObj = data as { requests?: Array<{ errors?: Array<{ message?: string; code?: string }> }>; errors?: Array<{ message?: string; code?: string }>; message?: string } | null;
    const msg =
      errObj?.errors?.[0]?.message ||
      errObj?.requests?.[0]?.errors?.[0]?.message ||
      errObj?.message ||
      `CDEK HTTP ${resp.status}`;
    throw new CdekError(msg, resp.status, data);
  }
  return data as T;
}

export interface CdekCity {
  code: number;
  city: string;
  region?: string;
  country_code?: string;
  postal_codes?: string[];
}

export async function searchCdekCities(env: Env, query: string, size = 15): Promise<CdekCity[]> {
  const qs = new URLSearchParams({
    country_codes: 'RU',
    city: query.trim(),
    size: String(Math.min(Math.max(size, 1), 30)),
  });
  const rows = await cdekJson<CdekCity[]>(env, `/location/cities?${qs.toString()}`);
  return Array.isArray(rows) ? rows : [];
}

export interface CdekDeliveryPoint {
  code: string;
  name: string;
  type: string;
  work_time?: string;
  location?: {
    city_code?: number;
    city?: string;
    address?: string;
    address_full?: string;
    latitude?: number;
    longitude?: number;
  };
  weight_max?: number;
  is_reception?: boolean;
  is_handout?: boolean;
}

export async function listCdekPoints(env: Env, cityCode: number, type?: 'PVZ' | 'POSTAMAT' | 'ALL'): Promise<CdekDeliveryPoint[]> {
  const key = `cdek:pvz:${cityCode}:${type || 'ALL'}`;
  if (env.CACHE) {
    const cached = await env.CACHE.get(key, 'json') as CdekDeliveryPoint[] | null;
    if (Array.isArray(cached)) return cached;
  }
  const qs = new URLSearchParams({ city_code: String(cityCode), country_code: 'RU' });
  if (type && type !== 'ALL') qs.set('type', type);
  const rows = await cdekJson<CdekDeliveryPoint[]>(env, `/deliverypoints?${qs.toString()}`);
  const list = Array.isArray(rows) ? rows : [];
  if (env.CACHE && list.length) {
    await env.CACHE.put(key, JSON.stringify(list), { expirationTtl: PVZ_CACHE_TTL_SEC });
  }
  return list;
}

export interface CdekPackageInput {
  weight: number; // grams
  length?: number; // cm
  width?: number;
  height?: number;
}

export interface CdekTariffItem {
  tariff_code: number;
  tariff_name: string;
  tariff_description?: string;
  delivery_mode: number;
  delivery_sum: number;
  period_min: number;
  period_max: number;
  delivery_sum_with_vat5: number;
  per_package_rub: number;
}

export async function calculateCdekTariffs(
  env: Env,
  input: {
    type?: number;
    from_city_code?: number;
    to_city_code: number;
    packages: CdekPackageInput[];
  }
): Promise<CdekTariffItem[]> {
  const payload = {
    type: input.type ?? 2,
    from_location: { code: input.from_city_code ?? DEFAULT_ORIGIN_CITY_CODE },
    to_location: { code: input.to_city_code },
    packages: input.packages.map((p) => ({
      weight: Math.round(p.weight),
      ...(p.length ? { length: Math.round(p.length) } : {}),
      ...(p.width ? { width: Math.round(p.width) } : {}),
      ...(p.height ? { height: Math.round(p.height) } : {}),
    })),
  };
  const res = await cdekJson<{ tariff_codes?: Array<Omit<CdekTariffItem, 'delivery_sum_with_vat5' | 'per_package_rub'>> }>(
    env,
    '/calculator/tarifflist',
    { method: 'POST', body: payload }
  );
  const list = Array.isArray(res?.tariff_codes) ? res.tariff_codes : [];
  const count = Math.max(1, input.packages.length);
  return list
    .map((t) => ({
      ...t,
      delivery_sum_with_vat5: Math.round(t.delivery_sum * 1.05 * 100) / 100,
      per_package_rub: Math.round((t.delivery_sum / count) * 100) / 100,
    }))
    .sort((a, b) => a.delivery_sum - b.delivery_sum);
}

export interface CdekOrderResponse {
  entity?: {
    uuid?: string;
    cdek_number?: string;
    number?: string;
    tariff_code?: number;
    statuses?: Array<{ code: string; name: string; date_time: string; city?: string }>;
    delivery_detail?: { delivery_sum?: number; total_sum?: number };
  };
  requests?: Array<{
    request_uuid?: string;
    type?: string;
    state?: string;
    errors?: Array<{ code?: string; message?: string }>;
  }>;
}

export function extractLatestStatus(order: CdekOrderResponse): { code: string; name: string | null; date_time: string | null } {
  const s = order.entity?.statuses?.[0];
  if (s) {
    return { code: s.code || 'CREATED', name: s.name || null, date_time: s.date_time || null };
  }
  const reqState = order.requests?.[0]?.state;
  return { code: reqState || 'ACCEPTED', name: null, date_time: null };
}

export async function getCdekOrder(env: Env, uuid: string): Promise<CdekOrderResponse> {
  return cdekJson<CdekOrderResponse>(env, `/orders/${encodeURIComponent(uuid)}`);
}

export async function createCdekOrder(env: Env, payload: Record<string, unknown>): Promise<CdekOrderResponse> {
  const created = await cdekJson<CdekOrderResponse>(env, '/orders', { method: 'POST', body: payload });
  const uuid = created.entity?.uuid;
  if (!uuid) {
    const err = created.requests?.[0]?.errors?.[0]?.message || 'CDEK did not return order UUID';
    throw new CdekError(err, 422, created);
  }
  // Brief poll (1s) so CDEK finishes async validation and assigns cdek_number if ready
  await new Promise((r) => setTimeout(r, 1000));
  try {
    return await getCdekOrder(env, uuid);
  } catch {
    return created;
  }
}

export async function cancelCdekOrder(env: Env, uuid: string): Promise<CdekOrderResponse> {
  return cdekJson<CdekOrderResponse>(env, `/orders/${encodeURIComponent(uuid)}`, { method: 'DELETE' });
}

export async function createCdekIntake(env: Env, payload: Record<string, unknown>): Promise<{ entity?: { uuid?: string }; requests?: unknown[] }> {
  return cdekJson(env, '/intakes', { method: 'POST', body: payload });
}

export async function downloadCdekPdf(env: Env, kind: 'waybill' | 'barcode', orderUuid: string): Promise<ArrayBuffer> {
  const endpoint = kind === 'barcode' ? '/print/barcodes' : '/print/orders';
  const body = kind === 'barcode'
    ? { orders: [{ order_uuid: orderUuid }], copy_count: 1, format: 'A6' }
    : { orders: [{ order_uuid: orderUuid }], copy_count: 2 };
  const created = await cdekJson<{ entity?: { uuid?: string } }>(env, endpoint, { method: 'POST', body });
  const printUuid = created.entity?.uuid;
  if (!printUuid) throw new CdekError('CDEK print form UUID not returned', 502, created);

  let pdfUrl: string | null = null;
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const status = await cdekJson<{ entity?: { url?: string; statuses?: Array<{ code?: string }> } }>(
      env,
      `${endpoint}/${encodeURIComponent(printUuid)}`
    );
    if (status.entity?.url) {
      pdfUrl = status.entity.url;
      break;
    }
    const code = status.entity?.statuses?.[0]?.code;
    if (code === 'INVALID' || code === 'REMOVED') {
      throw new CdekError(`CDEK print form failed with state ${code}`, 422, status);
    }
  }
  if (!pdfUrl) throw new CdekError('CDEK print form not ready yet — retry in a few seconds', 504);

  const token = await getCdekToken(env);
  const resp = await fetch(pdfUrl, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(25_000),
  });
  if (!resp.ok) throw new CdekError(`CDEK PDF download failed (${resp.status})`, resp.status);
  return resp.arrayBuffer();
}

export async function registerCdekWebhook(env: Env, url: string): Promise<unknown> {
  return cdekJson(env, '/webhooks', {
    method: 'POST',
    body: { type: 'ORDER_STATUS', url },
  });
}
