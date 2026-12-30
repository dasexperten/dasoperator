import assert from 'node:assert/strict';
import test from 'node:test';

import { runGscSnapshot } from './gsc.mjs';

// A day with more pages than the old budget of 500 must be stored whole, the last
// languages of the alphabet included.
test('every page of a day is stored, not the first 500', async () => {
  const keep = globalThis.fetch;
  const pages = Array.from({ length: 1300 }, (_, i) => `https://www.dasexperten.com/${['de', 'tl', 'zh'][i % 3]}/p${i}`).sort();
  globalThis.fetch = async (url, init = {}) => {
    const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
    if (String(url).includes('oauth2')) return json({ access_token: 'test' });
    const q = JSON.parse(init.body);
    const keys = q.dimensions[0] === 'date' ? ['2026-12-24', '2026-12-25'] : q.dimensions[0] === 'page' ? pages : ['x'];
    return json({ rows: keys.slice(0, q.rowLimit).map((k) => ({ keys: [k], impressions: 1, clicks: 0 })) });
  };
  const stored = [];
  const batches = [];
  const DB = {
    prepare: () => ({ bind: (...v) => v }),
    batch: async (list) => { batches.push(list.length); stored.push(...list); },
  };
  try {
    const out = await runGscSnapshot({ DB }, { window: { startDate: '2026-12-24', endDate: '2026-12-25' } }).catch((e) => e);
    assert.match(String(out), /missing secret/);
    const g = await runGscSnapshot(
      { DB, GSC_REFRESH_TOKEN: 'r', GSC_CLIENT_ID: 'c', GSC_CLIENT_SECRET: 's' },
      { window: { startDate: '2026-12-24', endDate: '2026-12-25' } },
    );
    assert.equal(stored.filter((v) => v[1] === 'page' && v[0] === '2026-12-25').length, 1300);
    assert.equal(stored.filter((v) => v[1] === 'page' && v[2].includes('/zh/')).length, 2 * 433);
    assert.equal(stored.filter((v) => v[1] === 'ai_total').length, 2);
    assert.equal(stored.filter((v) => v[1] === 'ai_country').length, 2);
    assert.equal(stored.filter((v) => v[1] === 'ai_page' && v[0] === '2026-12-25').length, 1300);
    assert.equal(g.aiDays, 2);
    assert.equal(g.written, stored.length);
    assert.deepEqual(g.full, []);
    assert.ok(Math.max(...batches) <= 100);
  } finally {
    globalThis.fetch = keep;
  }
});
