import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const dir = mkdtempSync(join(tmpdir(), 'ozon-perf-guard-'));
require('esbuild').buildSync({
  entryPoints: [fileURLToPath(new URL('./ozon-perf-stock-guard.ts', import.meta.url))],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: join(dir, 'guard.mjs'),
});

const { runOzonPerfStockGuard, assertGuardCompleted } = await import(pathToFileURL(join(dir, 'guard.mjs')));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function makeEnv(stocks, initialGuardRows = []) {
  const guardMap = new Map();
  for (const r of initialGuardRows) {
    guardMap.set(`${r.campaign_id}:${r.sku}`, { ...r });
  }

  return {
    guardMap,
    env: {
      OZON_CLIENT_ID: '374116',
      OZON_API_KEY: 'seller-key',
      OZON_PERF_CLIENT_ID: 'perf-id',
      OZON_PERF_CLIENT_SECRET: 'perf-sec',
      DB: {
        prepare(sql) {
          let args = [];
          return {
            bind(...a) { args = a; return this; },
            async all() {
              if (sql.includes('FROM marketplace_stocks_ozon')) {
                return { results: stocks };
              }
              if (sql.includes('FROM ozon_perf_stock_guard')) {
                const rows = Array.from(guardMap.values()).filter((r) => r.restored_at === null);
                return { results: rows };
              }
              throw new Error('Unexpected SQL all: ' + sql);
            },
            async run() {
              if (sql.includes('CREATE TABLE IF NOT EXISTS ozon_perf_stock_guard')) return;
              if (sql.includes('INSERT OR IGNORE INTO ozon_perf_stock_guard')) {
                const key = `${args[0]}:${args[1]}`;
                if (!guardMap.has(key)) {
                  guardMap.set(key, {
                    campaign_id: args[0],
                    sku: args[1],
                    offer_id: args[2],
                    original_bid: args[3],
                    paused_at: args[4],
                    paused_stock: args[5],
                    restored_at: null,
                  });
                }
                return;
              }
              if (sql.includes('INSERT OR REPLACE INTO ozon_perf_stock_guard')) {
                const key = `${args[0]}:${args[1]}`;
                guardMap.set(key, {
                  campaign_id: args[0],
                  sku: args[1],
                  offer_id: args[2],
                  original_bid: args[3],
                  paused_at: args[4],
                  paused_stock: args[5],
                  restored_at: null,
                });
                return;
              }
              if (sql.includes('UPDATE ozon_perf_stock_guard SET restored_at = ?')) {
                const key = `${args[1]}:${args[2]}`;
                const cur = guardMap.get(key);
                if (cur) cur.restored_at = args[0];
              }
            },
          };
        },
        async batch(stmts) {
          for (const s of stmts) await s.run();
        },
      },
    },
  };
}

test('skips cleanly when ERP stocks are stale (> 12h) without calling Performance API', async () => {
  const nowSec = 1_700_000_000;
  const { env } = makeEnv([
    { offer_id: 'DE205AA', product_id: 101, free_stock: 0, synced_at: nowSec - 13 * 3600 },
  ]);
  let fetchCalled = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalled = true;
    throw new Error('should not fetch');
  };
  try {
    const res = await runOzonPerfStockGuard(env, { nowSec });
    assert.equal(res.skipped, 'stale_erp_stocks');
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('pauses SKUs with < 30 stock and restores previously paused SKUs with >= 30 stock', async () => {
  const nowSec = 1_700_000_000;
  const { env, guardMap } = makeEnv(
    [
      { offer_id: 'DE115', product_id: 101, free_stock: 19, synced_at: nowSec - 600 },
      { offer_id: 'DE205AA', product_id: 102, free_stock: 120, synced_at: nowSec - 600 },
      { offer_id: 'DE210', product_id: 103, free_stock: 500, synced_at: nowSec - 600 },
    ],
    [
      // Previously paused DE205AA in campaign 13957966, now recovered to 120
      {
        campaign_id: '13957966',
        sku: '1359459315',
        offer_id: 'DE205AA',
        original_bid: '10000000',
        paused_at: nowSec - 86400,
        paused_stock: 1,
        restored_at: null,
      },
    ]
  );

  const deleteCalls = [];
  const restoreCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/v3/product/info/list')) {
      return new Response(JSON.stringify({
        items: [
          { id: 101, sku: 1392424915, offer_id: 'DE115' },
          { id: 102, sku: 1359459315, offer_id: 'DE205AA' },
          { id: 103, sku: 1752907788, offer_id: 'DE210' },
        ],
      }), { status: 200 });
    }
    if (u.endsWith('/api/client/token')) {
      return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    }
    if (u.endsWith('/api/client/campaign')) {
      return new Response(JSON.stringify({
        list: [{ id: '13957966', state: 'CAMPAIGN_STATE_RUNNING', advObjectType: 'SKU' }],
      }), { status: 200 });
    }
    if (u.endsWith('/api/client/campaign/13957966/v2/products')) {
      return new Response(JSON.stringify({
        products: [
          { sku: '1392424915', bid: '4000000' }, // DE115 free=19 -> should pause
          { sku: '1752907788', bid: '10000000' }, // DE210 free=500 -> keep
        ],
      }), { status: 200 });
    }
    if (u.endsWith('/api/client/campaign/13957966/products/delete')) {
      deleteCalls.push(JSON.parse(init.body));
      return new Response('{}', { status: 200 });
    }
    if (u.endsWith('/api/client/campaign/13957966/products')) {
      restoreCalls.push(JSON.parse(init.body));
      return new Response('{}', { status: 200 });
    }
    throw new Error('Unexpected URL: ' + u);
  };

  try {
    const res = await runOzonPerfStockGuard(env, { nowSec });
    assert.equal(res.errors.length, 0);
    assert.deepEqual(deleteCalls, [{ sku: ['1392424915'] }]);
    assert.deepEqual(restoreCalls, [{ bids: [{ sku: '1359459315', bid: '10000000' }] }]);
    assert.equal(res.paused.length, 1);
    assert.equal(res.paused[0].offerId, 'DE115');
    assert.equal(res.restored.length, 1);
    assert.equal(res.restored[0].offerId, 'DE205AA');
    assert.equal(guardMap.get('13957966:1392424915')?.restored_at, null);
    assert.equal(guardMap.get('13957966:1359459315')?.restored_at, nowSec);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('stock query runs on the real schema with a normal 04:30 UTC snapshot age', async () => {
  const migration = readFileSync(new URL('../../../db/migrations/0014a_marketplace_stocks.sql', import.meta.url), 'utf8');
  const db = new DatabaseSync(':memory:');
  db.exec(migration.match(/CREATE TABLE IF NOT EXISTS marketplace_stocks_ozon \([\s\S]*?\n\);/)[0]);
  const nowSec = Math.floor(Date.UTC(2026, 11, 25, 4, 30, 30) / 1000);
  const syncedAt = Math.floor(Date.UTC(2026, 11, 24, 20, 30, 0) / 1000);
  const add = db.prepare(`INSERT INTO marketplace_stocks_ozon
    (offer_id, product_id, base_sku, pack_factor, fbo_available, fbo_reserved, fbs_available, synced_at)
    VALUES (?, ?, ?, 1, ?, ?, ?, ?)`);
  add.run('LOW', 101, 'LOW', 31, 2, 0, syncedAt);
  add.run('OK', 102, 'OK', 20, 0, 10, syncedAt);

  const env = {
    OZON_CLIENT_ID: 'c', OZON_API_KEY: 'k', OZON_PERF_CLIENT_ID: 'p', OZON_PERF_CLIENT_SECRET: 's',
    DB: {
      prepare(sql) {
        const st = db.prepare(sql);
        let args = [];
        return {
          bind(...a) { args = a; return this; },
          async all() { return { results: st.all(...args) }; },
          async run() { return st.run(...args); },
        };
      },
      async batch(stmts) { for (const x of stmts) await x.run(); },
    },
  };
  const deleted = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/v3/product/info/list')) return Response.json({ items: [
      { id: 101, sku: 1, offer_id: 'LOW' }, { id: 102, sku: 2, offer_id: 'OK' },
    ] });
    if (u.endsWith('/token')) return Response.json({ access_token: 'tok' });
    if (u.endsWith('/campaign')) return Response.json({ list: [{ id: '7', state: 'CAMPAIGN_STATE_RUNNING', advObjectType: 'SKU' }] });
    if (u.endsWith('/7/v2/products')) return Response.json({ products: [{ sku: '1', bid: '5' }, { sku: '2', bid: '5' }] });
    if (u.endsWith('/7/products/delete')) { deleted.push(...JSON.parse(init.body).sku); return Response.json({}); }
    throw new Error('Unexpected URL: ' + u);
  };
  try {
    const res = await runOzonPerfStockGuard(env, { nowSec });
    assert.equal(res.skipped, undefined);
    assert.deepEqual(deleted, ['1']); // 31 - 2 reserved = 29; 20 FBO + 10 FBS = 30 stays
    assertGuardCompleted(res);
  } finally {
    globalThis.fetch = origFetch;
    db.close();
  }
});

test('a skipped or partly failed run is never accepted as a recovery', () => {
  const base = { paused: [], restored: [], errors: [] };
  assert.throws(() => assertGuardCompleted({ ...base, skipped: 'stale_erp_stocks' }), /stale_erp_stocks/);
  assert.throws(() => assertGuardCompleted({ ...base, errors: ['RESTORE 7 HTTP 400'] }), /RESTORE 7 HTTP 400/);
  assert.doesNotThrow(() => assertGuardCompleted(base));
});
