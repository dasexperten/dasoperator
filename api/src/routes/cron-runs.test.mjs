import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const dir = mkdtempSync(join(tmpdir(), 'erp-guard-route-'));
await build({ entryPoints: [fileURLToPath(new URL('./cron-runs.ts', import.meta.url))], bundle: true,
  platform: 'node', format: 'esm', outfile: join(dir, 'route.mjs') });
const { default: route } = await import(pathToFileURL(join(dir, 'route.mjs')));
test.after(() => rmSync(dir, { recursive: true, force: true }));
async function guard(t, at, rows = [], directFailures = 0, directReady = true) {
  t.mock.method(Date, 'now', () => Date.parse(at));
  const DB = { prepare() { return {
    bind() { return this; },
    async all() { return { results: rows }; },
    async first() { if (directFailures === null) throw Error('Unavailable'); return { failed: directFailures }; },
  }; } };
  const direct = directReady ? { DIANA_CLAUDE_ACTIVE: 'enabled', DIANA_CLAUDE: {fetch() { assert.fail('guard called Codex'); }} } : {};
  const r = await route.request('/guard?hours=24', {}, { DB, ...direct });
  assert.equal(r.status, 200);
  return (await r.json()).result.workers;
}
const find = (rows, name = 'erp-site-sales-rebuild') => rows.find(r => r.worker === name);
test('retired jobs stay out of active timer lists without erasing their stored history', async () => {
  const rows = [{ worker: 'erp-promo-refill' }, { worker: 'erp-ugc-payout-summary' }, { worker: 'erp-promozon' }];
  const DB = { prepare() { return { bind() { return this; }, async all() { return { results: rows }; } }; } };
  const response = await route.request('/', {}, { DB });
  const result = (await response.json()).result;
  for (const list of [result.workers, result.last_24h, result.recent]) assert.deepEqual(list, [{ worker: 'erp-promozon' }]);
  assert.equal(rows.length, 3);
});
test('promotion report with no prior saved snapshot is unknown rather than fabricated zeros', async () => {
  const DB = { prepare() { return { bind() { return this; }, async first() { return null; } }; } };
  const response = await route.request('/promozon', {}, { DB });
  const result = (await response.json()).result;
  assert.equal(result.snapshot_at, null); assert.equal(result.sales_available, false); assert.deepEqual(result.rows, []);
});
function receipt(worker, at, { ok = 1, note = 'actual work', finished = true, dry = 0 } = {}) {
  return { worker, cron: worker === 'erp-site-sales-rebuild' ? '0 4 * * 4' : '* * * * *', started_at: at,
    finished_at: finished ? at : null, ok, dry_run: dry, note, error: ok ? null : 'fixture failure' };
}
test('second Wednesday missed nominal CF wakeup is quiet because no rebuild is due', async t => {
  const r = find(await guard(t, '2026-11-11T06:20:00Z'));
  assert.equal(r.transport_expected, 1); assert.equal(r.expected, 0); assert.equal(r.missed, 0); assert.equal(r.verdict, 'quiet');
});
test('first Wednesday genuine missing rebuild remains red', async t => {
  const r = find(await guard(t, '2026-11-04T06:20:00Z'));
  assert.equal(r.transport_expected, 1); assert.equal(r.expected, 1); assert.equal(r.missed, 1); assert.equal(r.verdict, 'red');
});
test('later Wednesday not-due receipt proves transport only, never actual work or recovery', async t => {
  const r = find(await guard(t, '2026-11-11T06:20:00Z', [receipt('erp-site-sales-rebuild', '2026-11-11T04:00:00Z',
    { note: 'site_sales_rebuild: not due (SKIPPED — first Wednesday only)' })]));
  assert.equal(r.ran, 1); assert.equal(r.journal_ok, 1); assert.equal(r.work_ok, 0); assert.equal(r.idle, 1);
  assert.equal(r.last_ok, null); assert.equal(r.verdict, 'quiet');
});
test('business failure is not recovered by not-due, running, held-lease, dry or unfinished receipts', async t => {
  const name = 'erp-ugc-payouts', notes = ['ig_dm: not due', 'ig_dm: taken by another run', 'ig_dm: running',
    'SKIPPED — WB sync already running'];
  for (const note of notes) {
    const r = find(await guard(t, '2026-11-11T06:20:00Z', [receipt(name, '2026-11-11T04:00:00Z', { ok: 0 }),
      receipt(name, '2026-11-11T04:05:00Z', { note })]), name);
    assert.equal(r.recovered, false, note); assert.equal(r.work_ok, 0, note); assert.equal(r.last_ok, null, note); assert.equal(r.verdict, 'red');
  }
  for (const opts of [{ dry: 1 }, { finished: false }]) {
    const r = find(await guard(t, '2026-11-11T06:20:00Z', [receipt(name, '2026-11-11T04:00:00Z', { ok: 0 }),
      receipt(name, '2026-11-11T04:05:00Z', opts)]), name);
    assert.equal(r.recovered, false); assert.equal(r.last_ok, null);
  }
});
test('a completed genuine later business pass can recover a recorded failure', async t => {
  const name = 'erp-site-sales-rebuild';
  const r = find(await guard(t, '2026-11-04T06:20:00Z', [receipt(name, '2026-11-04T04:00:00Z', { ok: 0 }),
    receipt(name, '2026-11-04T04:05:00Z')]));
  assert.equal(r.recovered, true); assert.equal(r.failed, 1); assert.equal(r.work_ok, 1); assert.equal(r.verdict, 'yellow');
});
test('real failures stay red even on a calendar date when no work was expected', async t => {
  const r = find(await guard(t, '2026-11-11T06:20:00Z', [receipt('erp-site-sales-rebuild', '2026-11-11T04:00:00Z', { ok: 0 })]));
  assert.equal(r.expected, 0); assert.equal(r.failed, 1); assert.equal(r.verdict, 'red');
});

test('healthy adaptive idle ticks stay green transport without claiming business work', async t => {
  const name = 'erp-ugc-payouts', start = Date.parse('2026-11-10T06:00:00Z');
  const rows = Array.from({ length: 144 }, (_, i) => receipt(name, new Date(start + i * 600_000).toISOString(), { note: 'ig_dm: not due' }));
  const r = find(await guard(t, '2026-11-11T06:20:00Z', rows), name);
  assert.equal(r.expected, 144); assert.equal(r.journal_ok, 144); assert.equal(r.idle, 144);
  assert.equal(r.work_ok, 0); assert.equal(r.last_ok, null); assert.equal(r.verdict, 'green');
});

test('first Wednesday idle receipt cannot stand in for a required actual rebuild', async t => {
  const r = find(await guard(t, '2026-11-04T06:20:00Z', [receipt('erp-site-sales-rebuild', '2026-11-04T04:00:00Z',
    { note: 'site_sales_rebuild: not due' })]));
  assert.equal(r.expected, 1); assert.equal(r.transport_missed, 0); assert.equal(r.work_ok, 0);
  assert.equal(r.missed, 1); assert.equal(r.verdict, 'red');
});

test('Direct inbox detector expects 480 three-minute ticks around the clock', async t => {
  const r = find(await guard(t, '2026-11-11T06:20:00Z', []), 'erp-ugc-direct');
  assert.equal(r.expected, 480);
});

test('a healthy Instagram timer cannot mask failed or unverified reply processing', async t => {
  const name = 'erp-ugc-direct';
  const now = '2026-11-11T06:20:00Z';
  const start = Date.parse('2026-11-10T06:00:00Z');
  const rows = Array.from({ length: 480 }, (_, i) => receipt(name, new Date(start + i * 180_000).toISOString()));
  assert.equal(find(await guard(t, now, rows), name).verdict, 'green');
  const failed = find(await guard(t, now, rows, 27), name);
  assert.equal(failed.verdict, 'red');
  assert.equal(failed.recovered, false);
  assert.match(failed.last_error, /Instagram.*27/);
  const unverified = find(await guard(t, now, rows, null), name);
  assert.equal(unverified.verdict, 'red');
  assert.match(unverified.last_error, /Не удалось проверить/);
  const disconnected = find(await guard(t, now, rows, 0, false), name);
  assert.equal(disconnected.verdict, 'red');
  assert.match(disconnected.last_error, /Подписочный Codex.*не подключён/);
});

test('online daily read-back returns the persisted report and receipt, not a health claim', async () => {
  let key;
  const stored={state:'sent',message_id:42,complete:false,text:'quoted mail',evidence:{coverage:[{name:'WB',ok:false}],mail:[{subject:'Claim letter'}]}};
  const session={token:'valid-session-token',expires_at:Date.now()+60000,id:'u',name:'U',role:'admin',active:1,permissions:'{}'};
  const DB={prepare(sql){const login=sql.includes('FROM sessions');return{bind(v){this.v=v;if(!login)key=v;return this;},
    async first(){return login?(this.v===session.token?session:null):{value:JSON.stringify(stored)};}}}};
  const ask=(headers={})=>route.request('/online-daily?date=2026-11-13',{headers},{DB});
  const response=await ask({Authorization:'Bearer valid-session-token'});
  assert.equal(response.status,200);assert.equal(key,'online-daily:2026-11-13');
  assert.deepEqual((await response.json()).result,stored);
  for(const headers of [{}, {Authorization:'Bearer some-unknown-token-value'}]){
    const body=await (await ask(headers)).text();
    assert.doesNotMatch(body,/Claim letter|quoted mail/);
    assert.deepEqual(JSON.parse(body).result.evidence.coverage,stored.evidence.coverage);
  }
});
test('online daily missing report and malformed date remain explicit',async()=>{
 const DB={prepare(){return{bind(){return this;},first:async()=>null}}};
 assert.equal((await route.request('/online-daily?date=2026-11-13',{}, {DB})).status,404);
 for(const date of ['bad','2026-99-13','2026-02-30'])assert.equal((await route.request('/online-daily?date='+date,{}, {DB})).status,400);
});
