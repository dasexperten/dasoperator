// Alarm endpoints for the Owner button run: claim by the right listener,
// progress, login stop and the issuing summary. SQLite stands in for D1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'erp-order-vn-'));
const out = await build({ entryPoints: [new URL('./index.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false });
writeFileSync(join(dir, 'index.mjs'), out.outputFiles[0].text);
const { default: worker } = await import(join(dir, 'index.mjs'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const OWNER = 'erp-order-vn:2026-12-02:owner-1764670000000';
function world() {
  const sql = new DatabaseSync(':memory:');
  sql.exec('CREATE TABLE crm_sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  sql.prepare('INSERT INTO crm_sync_state VALUES (?,?,0)').run(OWNER, JSON.stringify({ name: 'erp-order-vn', state: 'pending', source: 'owner' }));
  sql.prepare('INSERT INTO crm_sync_state VALUES (?,?,0)').run('erp-order-vn:2026-12-01', JSON.stringify({ name: 'erp-order-vn', state: 'blocked' }));
  const DB = { prepare(q) { let a = []; const st = { bind(...x) { a = x; return st; },
    async first() { return sql.prepare(q).get(...a) ?? null; },
    async all() { return { results: sql.prepare(q).all(...a) }; },
    async run() { const r = sql.prepare(q).run(...a); return { meta: { changes: Number(r.changes) } }; } }; return st; } };
  const env = { DB, ERP_RUN_SECRET: 'fixture-secret' };
  const post = async (path, body) => {
    const r = await worker.fetch(new Request('https://x' + path, { method: 'POST', headers: { Authorization: 'Bearer fixture-secret' }, body: JSON.stringify(body) }), env, {});
    return { status: r.status, body: await r.json() };
  };
  const row = () => JSON.parse(sql.prepare('SELECT value FROM crm_sync_state WHERE key=?').get(OWNER).value);
  return { post, row };
}

test('an Owner press is claimed only by the Mac owner listener, never by the daily listener', async () => {
  const w = world();
  assert.equal((await w.post('/alarm/claim', { key: OWNER })).body.error, 'wrong_listener');
  assert.equal(w.row().state, 'pending');
  const c = await w.post('/alarm/claim', { key: OWNER, listener: 'owner' });
  assert.equal(c.body.ok, true);
  assert.equal(w.row().state, 'working');
});

test('progress stages show while working; a signed-out portal ends the run blocked with login_required', async () => {
  const w = world();
  const { claim } = (await w.post('/alarm/claim', { key: OWNER, listener: 'owner' })).body;
  assert.equal((await w.post('/alarm/progress', { key: OWNER, claim, stage: 'shopee' })).body.ok, true);
  assert.equal(w.row().stage, 'shopee');
  assert.equal((await w.post('/alarm/progress', { key: OWNER, claim, stage: 'login' })).status, 422);
  assert.equal((await w.post('/alarm/progress', { key: OWNER, claim: 'other', stage: 'lazada' })).status, 409);
  const bad = await w.post('/alarm/result', { key: OWNER, claim, state: 'completed', note: 'x', evidence: ['a'], reason: 'login_required', portals: ['shopee'] });
  assert.equal(bad.status, 422);
  const r = await w.post('/alarm/result', { key: OWNER, claim, state: 'blocked', note: 'Shopee seller centre shows the login page', evidence: ['jev:shopee-login-page'], reason: 'login_required', portals: ['shopee'] });
  assert.equal(r.body.ok, true);
  assert.equal(w.row().reason, 'login_required');
  assert.deepEqual(w.row().portals, ['shopee']);
});

test('the issuing summary is written once, after a completed pass, by the same claim', async () => {
  const w = world();
  const { claim } = (await w.post('/alarm/claim', { key: OWNER, listener: 'owner' })).body;
  const issue = { issued: 2, tax_accepted: 2, failed: 0, held: 1, ready_left: 0, keys: ['shopee:A', 'lazada:B'] };
  assert.equal((await w.post('/alarm/issued', { key: OWNER, claim, issue })).status, 409); // not completed yet
  await w.post('/alarm/result', { key: OWNER, claim, state: 'completed', note: 'loaded', evidence: ['erp:vn_marketplace_orders'] });
  assert.equal((await w.post('/alarm/progress', { key: OWNER, claim, stage: 'issuing' })).body.ok, true);
  assert.equal((await w.post('/alarm/issued', { key: OWNER, claim, issue: { ...issue, tax_accepted: 3 } })).status, 422);
  assert.equal((await w.post('/alarm/issued', { key: OWNER, claim: 'other', issue })).status, 409);
  assert.equal((await w.post('/alarm/issued', { key: OWNER, claim, issue })).body.ok, true);
  assert.deepEqual(w.row().issue.keys, ['shopee:A', 'lazada:B']);
  assert.equal((await w.post('/alarm/issued', { key: OWNER, claim, issue })).body.error, 'already_recorded');
});
