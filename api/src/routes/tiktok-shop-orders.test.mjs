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

function fixture(t) {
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
  const request = (auth, path='/tiktok-shop/orders') => routes.fetch(new Request('https://erp.example'+path, {
    headers:auth ? {Authorization:'Bearer '+token} : {},
  }), { DB:db });
  return { sql, request };
}

test('ERP requires an active marketplace session and exposes only the order projection', async t => {
  const {sql,request} = fixture(t);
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

test('company imports isolate shops, preserve source revisions and expose paginated history only to marketplace users', async t => {
  const {sql,request} = fixture(t);
  sql.exec('PRAGMA foreign_keys = ON');
  sql.exec(readFileSync(new URL('../../../db/migrations/0168_vn_marketplace_orders.sql', import.meta.url), 'utf8'));
  const put = sql.prepare(readFileSync(new URL('../../../scripts/import-vn-marketplace-order.sql', import.meta.url), 'utf8'));
  const fields = ['shopee','s1','same-id',100,200,'completed',79000,null,'seller order list'];
  assert.throws(() => put.run(...fields), /FOREIGN KEY/);
  const addShop = sql.prepare('INSERT INTO vn_marketplace_shops VALUES(?,?,?,?)');
  addShop.run('shopee','s1','Shop A','seller profile');
  addShop.run('lazada','l1','Shop B','seller profile');
  assert.equal(put.run(...fields).changes,1);
  assert.equal(put.run(...fields).changes,0);
  assert.equal(put.run('shopee','s1','same-id',100,199,'pending',null,null,'older report').changes,0);
  assert.equal(put.run('lazada','l1','same-id',null,null,null,null,null,'seller order list').changes,1);
  for (let n=1;n<=50;n++) put.run('shopee','s1',String(n),100+n,null,null,null,null,'seller order list');
  const path = '/vn-marketplaces/shopee/orders';
  assert.equal((await request(false,path)).status,401);
  assert.equal((await request(true,path)).status,403);
  sql.prepare('UPDATE users SET permissions=?').run('{"/marketplaces":"read"}');
  const last = await request(true,path+'?page=2');
  assert.equal(last.headers.get('cache-control'),'private, no-store');
  const {result} = await last.json();
  assert.equal(result.count,51);
  assert.equal(result.pages,2);
  assert.equal(result.orders.length,1);
  assert.equal(result.orders[0].status,'completed');
  const lazada = (await (await request(true,'/vn-marketplaces/lazada/orders')).json()).result;
  assert.equal(lazada.count,1);
  assert.equal(lazada.orders[0].total_amount,null);
  assert.equal((await request(true,path+'?page=-1')).status,400);
});
