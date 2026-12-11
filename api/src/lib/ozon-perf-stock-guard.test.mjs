import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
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

const { runOzonPerfStockGuard } = await import(pathToFileURL(join(dir, 'guard.mjs')));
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

test('skips cleanly when ERP stocks are stale (> 8h) without calling Performance API', async () => {
  const nowSec = 1_700_000_000;
  const { env } = makeEnv([
    { offer_id: 'DE205AA', product_id: 101, free_stock: 0, synced_at: nowSec - 9 * 3600 },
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
