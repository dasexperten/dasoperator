// ERP Home button "Выпустить счета Вьетнам": state and the owner run request.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const dir = mkdtempSync(join(tmpdir(), 'vn-run-api-test-'));
require('esbuild').buildSync({
  entryPoints: [fileURLToPath(new URL('./vn-marketplace-run.ts', import.meta.url))],
  bundle: true, platform: 'node', format: 'esm', outfile: join(dir, 'route.mjs'),
});
const { default: route } = await import(pathToFileURL(join(dir, 'route.mjs')));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const TOKEN = 'session-fixture-not-a-real-token';
function world({ access = 'rw', role = 'manager', summary = { ready: { count: 0 }, held: { count: 0 } }, candidates = [] } = {}) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE users (id TEXT, name TEXT, role TEXT, active INTEGER, permissions TEXT);
    CREATE TABLE sessions (token TEXT, user_id TEXT, expires_at INTEGER);
    CREATE TABLE crm_sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE vn_marketplace_orders (marketplace TEXT, shop_id TEXT, order_id TEXT);`);
  sql.prepare('INSERT INTO users VALUES (?,?,?,1,?)').run('owner-test', 'Owner', role, JSON.stringify({ '/operations': access }));
  sql.prepare('INSERT INTO sessions VALUES (?,?,?)').run(TOKEN, 'owner-test', Date.now() + 60_000);
  const DB = { prepare(q) { let args = []; const st = {
    bind(...a) { args = a; return st; },
    async first() { return sql.prepare(q).get(...args) ?? null; },
    async all() { return { results: sql.prepare(q).all(...args) }; },
    async run() { const r = sql.prepare(q).run(...args); return { success: true, meta: { changes: Number(r.changes) } }; },
  }; return st; } };
  const forwarded = [];
  const env = { DB, ERP_RUN_SECRET: 'service-fixture-not-a-real-secret',
    VN_EINVOICE: { async fetch(req) { forwarded.push({ url: req.url, method: req.method, auth: req.headers.get('authorization') });
      return Response.json({ ok: true, summary, candidates }); } } };
  const state = (key, value) => sql.prepare('INSERT OR REPLACE INTO crm_sync_state VALUES (?,?,0)').run(key, JSON.stringify(value));
  const rows = () => sql.prepare("SELECT key, value FROM crm_sync_state WHERE key LIKE '%:owner-%'").all().map((r) => ({ key: r.key, ...JSON.parse(r.value) }));
  const order = (m, id) => sql.prepare('INSERT INTO vn_marketplace_orders VALUES (?,?,?)').run(m, 's', id);
  return { env, forwarded, state, rows, order };
}
const call = (w, method = 'GET', token = TOKEN) => route.request('/', { method, headers: { Authorization: `Bearer ${token}` } }, w.env);

test('signed-out and read-only users cannot press; read-only can see', async () => {
  const w = world({ access: 'ro' });
  assert.equal((await call(w, 'GET', 'x'.repeat(20))).status, 401);
  assert.equal((await call(w, 'POST')).status, 403);
  assert.equal((await call(w, 'GET')).status, 200);
  assert.equal(w.rows().length, 0);
  assert.equal((await call(world({ access: 'none' }), 'GET')).status, 403);
});

test('GET: lit with reasons from the invoice report and the last completed load; report read with the service secret', async () => {
  const w = world({ summary: { ready: { count: 3 }, held: { count: 0 } } });
  w.state('erp-order-vn:2026-12-01', { state: 'completed', finished_at: new Date(Date.now() - 3600_000).toISOString() });
  const body = await (await call(w)).json();
  assert.equal(body.success, true);
  assert.equal(body.result.lit, true);
  assert.deepEqual(body.result.reasons, ['3 заказа готовы к выставлению']);
  assert.deepEqual(body.result.counts, { ready: 3, held: 0 });
  assert.equal(w.forwarded[0].url, 'https://vn-einvoice/bridge/marketplace/candidates');
  assert.equal(w.forwarded[0].method, 'GET');
  assert.equal(w.forwarded[0].auth, 'Bearer service-fixture-not-a-real-secret');
});

test('GET: unlit "Всё выставлено" after a fresh load with nothing to issue', async () => {
  const w = world();
  w.state('erp-order-vn:2026-12-02', { state: 'completed', finished_at: new Date().toISOString() });
  const r = (await (await call(w)).json()).result;
  assert.equal(r.lit, false);
  assert.equal(r.status, 'Всё выставлено');
});

test('POST queues exactly one owner run; a second press while it is open queues nothing; no invoice call is made', async () => {
  const w = world({ role: 'admin', access: 'none' });
  const first = (await (await call(w, 'POST')).json()).result;
  assert.equal(first.queued, true);
  assert.match(first.key, /^erp-order-vn:\d{4}-\d{2}-\d{2}:owner-\d{13}$/);
  assert.equal(first.busy, true);
  assert.equal(first.phase, 'waiting');
  const second = (await (await call(w, 'POST')).json()).result;
  assert.equal(second.queued, false);
  const rows = w.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'pending');
  assert.equal(rows[0].source, 'owner');
  assert.equal(rows[0].requested_by, 'owner-test');
  assert.equal(rows[0].target, 'tet');
  assert.ok(w.forwarded.every((f) => f.url.endsWith('/bridge/marketplace/candidates') && f.method === 'GET'));
});

test('POST after a finished or login-stopped run queues a new one; the view shows the login request until then', async () => {
  const w = world();
  w.state('erp-order-vn:2026-12-02:owner-1764670000000', { state: 'blocked', source: 'owner', reason: 'login_required', portals: ['lazada'], finished_at: new Date().toISOString() });
  const view = (await (await call(w)).json()).result;
  assert.equal(view.phase, 'login');
  assert.equal(view.label, 'Войдите в Лазаду в браузере Jev');
  const pressed = (await (await call(w, 'POST')).json()).result;
  assert.equal(pressed.queued, true);
  assert.equal(w.rows().length, 2);
});

test('POST: a run that stopped reporting 6 hours ago is closed and no longer blocks a new press', async () => {
  const w = world();
  w.state('erp-order-vn:2026-12-01:owner-1764570000000', { state: 'working', source: 'owner', started_at: new Date(Date.now() - 7 * 3600_000).toISOString() });
  const pressed = (await (await call(w, 'POST')).json()).result;
  assert.equal(pressed.queued, true);
  const old = w.rows().find((r) => r.key.endsWith('1764570000000'));
  assert.equal(old.state, 'blocked');
});

test('GET: marketplace letters for orders not yet loaded light the button with the count per marketplace', async () => {
  const w = world();
  w.state('erp-order-vn:2026-12-02', { state: 'completed', finished_at: new Date().toISOString() });
  w.state('vn-order-mail', { checked_at: new Date().toISOString(), notices: {
    a: { marketplace: 'shopee', order_id: '261202SEMP8Q0C', kind: 'new', at: new Date().toISOString() },
    b: { marketplace: 'shopee', order_id: '261102793JTHUJ', kind: 'new', at: new Date().toISOString() },
    c: { marketplace: 'lazada', order_id: '539999999999999', kind: 'new', at: new Date().toISOString() },
  } });
  w.order('shopee', '261102793JTHUJ');
  const r = (await (await call(w)).json()).result;
  assert.equal(r.lit, true);
  assert.equal(r.reasons[0], 'Новых заказов: 2 — Шопи 1, Лазада 1');
  assert.equal(r.new_orders.count, 2);
});
