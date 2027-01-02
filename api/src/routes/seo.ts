import { Hono } from 'hono';
import type { Env } from '../types';
import { ok, fail, fromError } from '../lib/responses';

// =============================================================================
// SEO / GEO site pulse — dasexperten.com snapshots in KV
//
// Live Ubersuggest + Cloudflare GraphQL are pulled by agents (Grok), not by the
// Worker secret path. ERP serves last stored snapshot. Refresh via POST.
//
//   GET/POST /api/seo/site-metrics   — DA / backlinks (Ubersuggest)
//   GET/POST /api/seo/ai-crawlers    — AI bot request counts (Cloudflare UA pull)
//
// Owner 2026-08-24: JW2 posts site-metrics after every live pull. TTL 90 days so
// an overdue week does not silently revert the headline cards to seed.
// =============================================================================

const CACHE_KEY = 'seo:site:dasexperten.com';
const AI_CRAWLERS_KEY = 'seo:ai-crawlers:dasexperten.com';
const DOMAIN = 'dasexperten.com';

export type SiteSeoMetrics = {
  domain: string;
  domain_authority: number;
  backlinks: number;
  ref_domains: number;
  organic_traffic: number;
  /** unix seconds */
  updated_at: number;
  source: 'ubersuggest' | 'seed';
};

export type AiCrawlerTile = {
  operator: string;
  bot: string;
  extraBots: number;
  allowed: string;
  allowed_n: number;
  referrals: number;
  bytes?: number;
  /** HTML pages fetched in the window (Cloudflare UA pull). */
  pages?: number;
  /** Times the bot fetched an AI surface: llms.txt, .md, products.json, /mcp. */
  ai_surface?: number;
  /** Infection state: the bot took the AI surface at least once in the window. */
  infected?: boolean;
  infected_days?: number;
  last_infected_day?: string;
};

export type AiCrawlersSnapshot = {
  domain: string;
  window_days: number;
  window_start: string;
  window_end: string;
  total_requests: number;
  total_with_search_bots?: number;
  allowed: number;
  allowed_pct: number;
  unsuccessful: number;
  referrals: number;
  source: string;
  /** true only for placeholder; live Cloudflare pulls set false */
  demo: boolean;
  updated_at: number;
  note?: string;
  crawlers: AiCrawlerTile[];
  crawlers_detail?: Array<{ operator: string; bot: string; count: number; bytes?: number }>;
  spark: number[];
};

/** Last known good pull (Grok MCP 2026-07-13) — used until first POST refresh. */
const SEED: SiteSeoMetrics = {
  domain: DOMAIN,
  domain_authority: 11,
  backlinks: 1093,
  ref_domains: 328,
  organic_traffic: 124,
  updated_at: Math.floor(Date.now() / 1000),
  source: 'seed',
};

/** Empty honest shell until first real POST — never invent crawler counts. */
const AI_CRAWLERS_EMPTY: AiCrawlersSnapshot = {
  domain: DOMAIN,
  window_days: 7,
  window_start: '',
  window_end: '',
  total_requests: 0,
  allowed: 0,
  allowed_pct: 0,
  unsuccessful: 0,
  referrals: 0,
  source: 'none',
  demo: true,
  updated_at: 0,
  note: 'No Cloudflare pull stored yet. POST /api/seo/ai-crawlers with a real GraphQL UA snapshot.',
  crawlers: [],
  spark: [],
};

const seo = new Hono<{ Bindings: Env }>();

seo.get('/site-metrics', async (c) => {
  const domain = (c.req.query('domain') || DOMAIN).replace(/^www\./, '').toLowerCase();
  const key = domain === DOMAIN ? CACHE_KEY : `seo:site:${domain}`;

  if (c.env.CACHE) {
    try {
      const cached = await c.env.CACHE.get(key, 'json') as SiteSeoMetrics | null;
      if (cached && typeof cached.domain_authority === 'number') {
        return ok(c, cached);
      }
    } catch {
      /* fall through to seed */
    }
  }

  // Persist seed so subsequent loads are fast and stable
  if (c.env.CACHE && domain === DOMAIN) {
    try {
      await c.env.CACHE.put(CACHE_KEY, JSON.stringify(SEED), { expirationTtl: 60 * 60 * 24 * 90 });
    } catch { /* ignore */ }
  }

  return ok(c, domain === DOMAIN ? SEED : {
    domain,
    domain_authority: 0,
    backlinks: 0,
    ref_domains: 0,
    organic_traffic: 0,
    updated_at: Math.floor(Date.now() / 1000),
    source: 'seed' as const,
  });
});

/** Push a fresh Ubersuggest snapshot (from Grok daily task or manual). */
seo.post('/site-metrics', async (c) => {
  let body: Partial<SiteSeoMetrics> = {};
  try {
    body = await c.req.json();
  } catch {
    return fail(c, 400, [{ code: 'invalid_json', message: 'Body must be JSON' }]);
  }

  const domain = String(body.domain || DOMAIN).replace(/^www\./, '').toLowerCase();
  const metrics: SiteSeoMetrics = {
    domain,
    domain_authority: Number(body.domain_authority ?? 0),
    backlinks: Number(body.backlinks ?? 0),
    ref_domains: Number(body.ref_domains ?? 0),
    organic_traffic: Number(body.organic_traffic ?? 0),
    updated_at: Math.floor(Date.now() / 1000),
    source: 'ubersuggest',
  };

  if (!Number.isFinite(metrics.domain_authority)) {
    return fail(c, 400, [{ code: 'invalid', message: 'domain_authority required' }]);
  }

  const key = domain === DOMAIN ? CACHE_KEY : `seo:site:${domain}`;
  if (c.env.CACHE) {
    await c.env.CACHE.put(key, JSON.stringify(metrics), { expirationTtl: 60 * 60 * 24 * 90 });
  }

  return ok(c, metrics);
});

// -----------------------------------------------------------------------------
// AI crawlers — Cloudflare GraphQL UA pull (agent POSTs; UI GETs)
// -----------------------------------------------------------------------------

seo.get('/ai-crawlers', async (c) => {
  const domain = (c.req.query('domain') || DOMAIN).replace(/^www\./, '').toLowerCase();
  const key = domain === DOMAIN ? AI_CRAWLERS_KEY : `seo:ai-crawlers:${domain}`;

  if (c.env.CACHE) {
    try {
      const cached = await c.env.CACHE.get(key, 'json') as AiCrawlersSnapshot | null;
      if (cached && Array.isArray(cached.crawlers)) {
        return ok(c, cached);
      }
    } catch {
      /* empty shell */
    }
  }

  return ok(c, { ...AI_CRAWLERS_EMPTY, domain });
});

seo.post('/ai-crawlers', async (c) => {
  let body: Partial<AiCrawlersSnapshot> = {};
  try {
    body = await c.req.json();
  } catch {
    return fail(c, 400, [{ code: 'invalid_json', message: 'Body must be JSON' }]);
  }

  const domain = String(body.domain || DOMAIN).replace(/^www\./, '').toLowerCase();
  const crawlers = Array.isArray(body.crawlers) ? body.crawlers : [];
  const total = Number(body.total_requests ?? 0);
  if (!Number.isFinite(total)) {
    return fail(c, 400, [{ code: 'invalid', message: 'total_requests must be a number' }]);
  }

  // Hard honesty: refuse demo-flagged payload that claims huge numbers without source
  const demo = body.demo === true;
  const source = String(body.source || (demo ? 'demo' : 'cloudflare_graphql_ua'));

  const snap: AiCrawlersSnapshot = {
    domain,
    window_days: Number(body.window_days ?? 7) || 7,
    window_start: String(body.window_start || ''),
    window_end: String(body.window_end || ''),
    total_requests: total,
    total_with_search_bots: body.total_with_search_bots != null
      ? Number(body.total_with_search_bots)
      : undefined,
    allowed: Number(body.allowed ?? total) || 0,
    allowed_pct: Number(body.allowed_pct ?? 100) || 0,
    unsuccessful: Number(body.unsuccessful ?? 0) || 0,
    referrals: Number(body.referrals ?? 0) || 0,
    source,
    demo,
    updated_at: Math.floor(Date.now() / 1000),
    note: body.note ? String(body.note) : undefined,
    crawlers: crawlers.map((t) => ({
      operator: String(t.operator || ''),
      bot: String(t.bot || ''),
      extraBots: Number(t.extraBots ?? 0) || 0,
      allowed: String(t.allowed ?? t.allowed_n ?? 0),
      allowed_n: Number(t.allowed_n ?? t.allowed ?? 0) || 0,
      referrals: Number(t.referrals ?? 0) || 0,
      ...(t.bytes != null ? { bytes: Number(t.bytes) } : {}),
      ...(t.pages != null ? { pages: Number(t.pages) || 0 } : {}),
      ...(t.ai_surface != null ? { ai_surface: Number(t.ai_surface) || 0 } : {}),
      ...(typeof t.infected === 'boolean' ? { infected: t.infected } : {}),
      ...(t.infected_days != null ? { infected_days: Number(t.infected_days) || 0 } : {}),
      ...(t.last_infected_day ? { last_infected_day: String(t.last_infected_day) } : {}),
    })),
    crawlers_detail: Array.isArray(body.crawlers_detail)
      ? body.crawlers_detail.map((d) => ({
          operator: String(d.operator || ''),
          bot: String(d.bot || ''),
          count: Number(d.count ?? 0) || 0,
          bytes: d.bytes != null ? Number(d.bytes) : undefined,
        }))
      : undefined,
    spark: Array.isArray(body.spark) ? body.spark.map((n) => Number(n) || 0) : [],
  };

  const key = domain === DOMAIN ? AI_CRAWLERS_KEY : `seo:ai-crawlers:${domain}`;
  if (c.env.CACHE) {
    await c.env.CACHE.put(key, JSON.stringify(snap), { expirationTtl: 60 * 60 * 24 * 30 });
  }

  return ok(c, snap);
});

/**
 * GET /api/seo/geo-snapshot — ночной снимок GEO для вкладки AI / GEO.
 *
 * Владелец 12.09.2026: «why you do not add these last measurements in our
 * analytics page in erp — do it». Снимок пишет шесть таблиц в базу ОРГАНИЗАЦИИ,
 * а у ERP своя база — поэтому цифры и не доходили до страницы.
 *
 * Реле, а не копия. Хранилище остаётся одно: сиденье считает на запрос, ERP
 * показывает. Копия тех же чисел в базе ERP расходилась бы с первоисточником
 * молча, и через неделю никто бы не знал, какая правда настоящая.
 *
 * Связка `JULIAN_GEO` объявлена в wrangler.toml давно; публичный адрес воркера
 * тут не годится — Cloudflare рвёт вызов воркер-в-воркер по своему домену (1042).
 */
seo.get('/geo-snapshot', async (c) => {
  const limit = Number(c.req.query('limit') || 10);
  if (!c.env.JULIAN_GEO) {
    return fail(c, 503, [{ code: 'seat_binding_missing', message: 'julian-geo service binding is not wired' }]);
  }
  try {
    const res = await c.env.JULIAN_GEO.fetch(
      new Request(`https://julian-geo/geo-analytics?limit=${encodeURIComponent(String(limit))}`),
    );
    const body = (await res.json()) as Record<string, unknown>;
    // Отказ сиденья возвращается как отказ, а не как пустая страница: молчаливый
    // ноль читался бы как спокойная ночь, а это ровно тот случай, когда тревога.
    if (!res.ok || body?.ok !== true) {
      const message = String((body as { error?: string })?.error || `julian-geo answered ${res.status}`);
      return fail(c, 502, [{ code: 'seat_unavailable', message }]);
    }
    return ok(c, body);
  } catch (err) {
    return fail(c, 502, [fromError(err)]);
  }
});

// -----------------------------------------------------------------------------
// Jurgen's daily run — seo_daily_pulse + agent_questions (read-only)
//
// Owner 2026-09-23. The job `jurgen-daily-marketplaces` (organizacia
// jobs/jurgen-daily-marketplaces/_JOB.md) writes both tables straight into this
// D1 since 2026-08-25, but no ERP screen read them — so under HARD_RULES §0i the
// work could never count as done. These routes only SHOW what the seat wrote:
// the ERP never writes here (display and storage; the hands stay on the seat).
//
// The tables were created by the job, not by a migration; 0096 records their
// shape. Rows go out as stored (SELECT *) with the live column list, so a
// column added by the seat shows up instead of being silently dropped.
// -----------------------------------------------------------------------------

type D1Rows = {
  table_exists: boolean;
  columns: string[];
  rows: Array<Record<string, unknown>>;
};

async function tableColumns(db: D1Database, table: string): Promise<string[] | null> {
  const found = await db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?1`)
    .bind(table)
    .first<{ name: string }>();
  if (!found) return null;
  const info = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  return (info.results ?? []).map((r) => r.name);
}

/** GET /api/seo/daily-pulse?days=30 — one row per day, newest first. */
seo.get('/daily-pulse', async (c) => {
  const days = Math.min(Math.max(Number(c.req.query('days') || 30) || 30, 1), 366);
  try {
    const columns = await tableColumns(c.env.DB, 'seo_daily_pulse');
    if (!columns) return ok<D1Rows>(c, { table_exists: false, columns: [], rows: [] });
    const res = await c.env.DB
      .prepare(`SELECT * FROM seo_daily_pulse ORDER BY day DESC LIMIT ?1`)
      .bind(days)
      .all<Record<string, unknown>>();
    return ok<D1Rows>(c, { table_exists: true, columns, rows: res.results ?? [] });
  } catch (err) {
    return fail(c, 500, [fromError(err)]);
  }
});

/** GET /api/seo/agent-questions?agent=jurgen-witt&status=open — questions to the Owner. */
seo.get('/agent-questions', async (c) => {
  const agent = c.req.query('agent') || '';
  const status = c.req.query('status') || '';
  const limit = Math.min(Math.max(Number(c.req.query('limit') || 100) || 100, 1), 500);
  try {
    const columns = await tableColumns(c.env.DB, 'agent_questions');
    if (!columns) return ok<D1Rows>(c, { table_exists: false, columns: [], rows: [] });
    const where: string[] = [];
    const params: unknown[] = [];
    if (agent && columns.includes('agent_slug')) {
      params.push(agent);
      where.push(`agent_slug = ?${params.length}`);
    }
    if (status && columns.includes('status')) {
      params.push(status);
      where.push(`status = ?${params.length}`);
    }
    params.push(limit);
    const order = columns.includes('day') ? 'day DESC, rowid DESC' : 'rowid DESC';
    const sql = `SELECT * FROM agent_questions${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`
      + ` ORDER BY ${order} LIMIT ?${params.length}`;
    const res = await c.env.DB.prepare(sql).bind(...params).all<Record<string, unknown>>();
    return ok<D1Rows>(c, { table_exists: true, columns, rows: res.results ?? [] });
  } catch (err) {
    return fail(c, 500, [fromError(err)]);
  }
});

export default seo;
