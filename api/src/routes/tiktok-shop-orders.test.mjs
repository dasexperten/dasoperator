import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('./integrations.ts', import.meta.url))],
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const { default: routes } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

test('ERP requires an active marketplace session and exposes only the order projection', async t => {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL('../../../db/migrations/0167_tiktok_shop_orders.sql', import.meta.url), 'utf8'));
  sql.exec(`CREATE TABLE users(id TEXT, name TEXT, role TEXT, active INTEGER, permissions TEXT);
            CREATE TABLE sessions(token TEXT, user_id TEXT, expires_at INTEGER);`);
  const token = 'example-session-12345';
  sql.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('user', 'Example', 'manager', 1, '{}');
  sql.prepare('INSERT INTO sessions VALUES(?,?,?)').run(token, 'user', Date.now()+60000);
  const db = {
    prepare(query) { return { bind(...args) {
      return { first: () => sql.prepare(query).get(...args), all: () => ({results:sql.prepare(query).all(...args)}) };
    } }; },
    batch: statements => Promise.all(statements.map(s => s.all())),
  };
  const request = auth => routes.fetch(new Request('https://erp.example/tiktok-shop/orders', {
    headers:auth ? {Authorization:'Bearer '+token} : {},
  }), { DB:db });
  assert.equal((await request(false)).status,401);
  assert.equal((await request(true)).status,403);
  sql.prepare('UPDATE users SET permissions=?').run('{"/marketplaces":"read"}');
  const now = Math.floor(Date.now()/1000);
  sql.prepare('UPDATE tiktok_shop_connection SET sealed_grant=?,completed_until=?').run('fixture-private',now);
  sql.prepare('INSERT INTO tiktok_shop_orders VALUES(?,?,?,?,?,?,?,?)')
    .run('VNVNLC7GLHU6','123','DELIVERED',now-60,now-5,'VND','10000','[]');
  const result = await request(true);
  assert.equal(result.status,200);
  assert.equal(result.headers.get('cache-control'),'private, no-store');
  const data = await result.json();
  assert.equal(data.result.count,1);
  assert.equal(data.result.orders[0].order_id,'123');
  assert.ok(!JSON.stringify(data).includes('fixture-private'));
});
