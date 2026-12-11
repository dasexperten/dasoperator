import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const dir = mkdtempSync(join(tmpdir(), 'ozon-repnum-'));
require('esbuild').buildSync({
  entryPoints: [fileURLToPath(new URL('./marketplace-pull.ts', import.meta.url))],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: join(dir, 'pull.mjs'),
});
require('esbuild').buildSync({
  entryPoints: [fileURLToPath(new URL('./ozon-realization-csv.ts', import.meta.url))],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: join(dir, 'csv.mjs'),
});

const { tickMarketplacePull } = await import(pathToFileURL(join(dir, 'pull.mjs')));
const { parseOzonRealizationCsv } = await import(pathToFileURL(join(dir, 'csv.mjs')));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const SAMPLE_CSV =
  '\uFEFFrow_number,commission_ratio,seller_price_per_instance,item_sku,item_barcode,item_name,item_offer_id,item_article,' +
  'delivery_commission_amount,delivery_commission_bank_coinvestment,delivery_commission_bonus,delivery_commission_commission,' +
  'delivery_commission_compensation,delivery_commission_pick_up_point_coinvestment,delivery_commission_price_per_instance,' +
  'delivery_commission_quantity,delivery_commission_standard_fee,delivery_commission_stars,delivery_commission_total,' +
  'return_commission_amount,return_commission_bank_coinvestment,return_commission_bonus,return_commission_commission,' +
  'return_commission_compensation,return_commission_pick_up_point_coinvestment,return_commission_price_per_instance,' +
  'return_commission_quantity,return_commission_standard_fee,return_commission_stars,return_commission_total\r\n' +
  '1,0.520000,541.000000,503658766,4270001210654,"Пробиотическая паста, ""SYMBIOS"", 70 мл",DE206,DE206,' +
  '244.040000,0.000000,296.960000,0.000000,0.000000,0.000000,244.040000,1,281.320000,0.000000,259.680000,' +
  '0,0,0,0,0,0,0,0,0,0,0\r\n' +
  '2,0.520000,487.000000,503658766,4270001210654,"Паста DE206",DE206,DE206,' +
  '153.050000,1.530000,332.420000,0.000000,0.000000,0.000000,153.050000,2,253.240000,0.000000,233.760000,' +
  '0,0,0,0,0,0,0,0,0,0,0\r\n';

test('parseOzonRealizationCsv parses BOM, quoted commas/quotes, and numeric columns', () => {
  const rows = parseOzonRealizationCsv(SAMPLE_CSV);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].rowNumber, 1);
  assert.equal(rows[0].item.offer_id, 'DE206');
  assert.equal(rows[0].item.name, 'Пробиотическая паста, "SYMBIOS", 70 мл');
  assert.equal(rows[0].delivery_commission.total, 259.68);
  assert.equal(rows[1].delivery_commission.quantity, 2);
  assert.equal(rows[1].delivery_commission.bank_coinvestment, 1.53);
});

test('tickMarketplacePull falls back from empty v2 realization to report-number CSV and builds operation', async () => {
  const task = {
    id: 'pull_ozn_20261130_test',
    marketplace: 'ozon',
    task_type: 'realization',
    period_from: '2026-11-01',
    period_to: '2026-11-30',
    status: 'pending',
    pagination_token: null,
    retry_count: 0,
    next_attempt_at: 0,
  };
  const staging = [];
  const writes = [];

  const env = {
    OZON_CLIENT_ID: '374116',
    OZON_API_KEY: 'test-key',
    DB: {
      prepare(sql) {
        let args = [];
        return {
          bind(...a) { args = a; return this; },
          async first() {
            if (sql.includes('SELECT * FROM marketplace_pull_tasks')) return { ...task };
            if (sql.includes('SELECT id FROM operations')) return null;
            return null;
          },
          async all() {
            if (sql.includes('FROM ozon_realization_staging')) return { results: staging };
            if (sql.includes('SELECT id FROM products')) return { results: [{ id: 'de206' }] };
            throw new Error('Unexpected SQL all: ' + sql);
          },
          async run() {
            writes.push({ sql, args });
            if (sql.includes('INSERT OR REPLACE INTO ozon_realization_staging')) {
              staging.push({
                offer_id: args[2],
                qty: args[4],
                seller_price_per_instance: args[5],
                dc_amount: args[6],
                dc_total: args[11],
              });
            } else if (sql.includes("SET status='fetching', pagination_token=?")) {
              task.status = 'fetching';
              task.pagination_token = args[0];
            } else if (sql.includes("SET status=?, next_attempt_at=?, retry_count=?")) {
              task.status = args[0];
              task.retry_count = args[2];
            } else if (sql.includes("SET status='fetched'")) {
              task.status = 'fetched';
              task.pagination_token = null;
              task.rows_collected = args[0];
            } else if (sql.includes("SET status='building'")) {
              task.status = 'building';
            } else if (sql.includes("SET status='done'")) {
              task.status = 'done';
            }
          },
        };
      },
      async batch(stmts) {
        for (const s of stmts) await s.run();
      },
    },
  };

  let infoCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/v2/finance/realization')) {
      return new Response(JSON.stringify({ result: { header: {}, rows: [] } }), { status: 200 });
    }
    if (u.endsWith('/v1/report/finance/realization/list')) {
      return new Response(JSON.stringify({ reports: [{ number: '21372371', from: '2026-11-1', to: '2026-11-30' }] }), { status: 200 });
    }
    if (u.endsWith('/v1/report/finance/realization/number/create')) {
      return new Response(JSON.stringify({ code: 'REPORT_CODE_1' }), { status: 200 });
    }
    if (u.endsWith('/v1/report/info')) {
      infoCalls++;
      if (infoCalls === 1) {
        return new Response(JSON.stringify({ result: { status: 'processing', file: '' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ result: { status: 'success', file: 'https://cdn.ozon.test/nov.csv' } }), { status: 200 });
    }
    if (u === 'https://cdn.ozon.test/nov.csv') {
      return new Response(SAMPLE_CSV, { status: 200 });
    }
    throw new Error('Unexpected fetch: ' + u);
  };

  try {
    // Tick 1: v2 empty -> list -> create -> report_requested
    const t1 = await tickMarketplacePull(env);
    assert.equal(t1.action, 'report_requested');
    assert.equal(task.pagination_token, 'REPORT_CODE_1');

    // Tick 2: /v1/report/info -> processing
    const t2 = await tickMarketplacePull(env);
    assert.equal(t2.action, 'report_processing');

    // Tick 3: /v1/report/info -> success -> download CSV -> stage 2 rows
    const t3 = await tickMarketplacePull(env);
    assert.equal(t3.action, 'fetch_complete');
    assert.equal(t3.rows, 2);
    assert.equal(task.status, 'fetched');
    assert.equal(staging.length, 2);

    // Tick 4: build operation
    const t4 = await tickMarketplacePull(env);
    assert.equal(t4.action, 'built');
    assert.equal(task.status, 'done');

    const opInsert = writes.find((w) => w.sql.includes('INSERT INTO operations'));
    assert.ok(opInsert);
    assert.equal(opInsert.args[2], 493.44); // 259.68 + 233.76
  } finally {
    globalThis.fetch = origFetch;
  }
});
