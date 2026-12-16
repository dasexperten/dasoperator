import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createHmac,randomBytes} from 'node:crypto';
import worker from './worker.mjs';
import {SHOP,SHOP_ID,signedUrl,now} from './provider.mjs';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../../../db/migrations/0167_tiktok_shop_orders.sql',import.meta.url),'utf8'));
  sql.exec(readFileSync(new URL('../../../db/migrations/0173_tiktok_shop_payment_json.sql',import.meta.url),'utf8'));
  const DB = {
    prepare(query) {return {bind(...args) {const s=sql.prepare(query);return {
      first:async()=>s.get(...args) ?? null, run:async()=>({meta:s.run(...args)}),
    };}};},
    async batch(stmts) {
      sql.exec('BEGIN');
      try {for(const s of stmts)await s.run();sql.exec('COMMIT');}
      catch(e){sql.exec('ROLLBACK');throw e;}
    }
  };
  return {env:{DB,TIKTOK_APP_KEY:'test',TIKTOK_APP_SECRET:'test-secret',TIKTOK_ADMIN_TOKEN:'test-admin',TIKTOK_TOKEN_KEY:randomBytes(32).toString('base64'),TIKTOK_SERVICE_ID:'123'},sql};
}
test('sign POST against the independently constructed canonical request',async()=>{
  const url=await signedUrl({TIKTOK_APP_KEY:'test',TIKTOK_APP_SECRET:'secret'},'/order',{shop_cipher:'example'},'{}',123);
  const mac=createHmac('sha256','secret').update('secret/orderapp_keytestshop_cipherexampletimestamp123{}secret').digest('hex');
  assert.equal(url.searchParams.get('sign'),mac);
});
test('authorize only the specified shop, reject replay and import eligible orders on manual and scheduled retries',async(t)=>{
  const {env,sql}=fixture();
  const cutoff = 1796092420;
  t.mock.method(Date, 'now', () => (cutoff + 86400) * 1000);
  const grant={access_token:'sample-access',refresh_token:'sample-refresh',access_token_expire_in:now()+86400,user_type:0};
  let shopId='unrelated',orderStatus='AWAITING_SHIPMENT',badPage=false,terminalPages=0;
  const windows=[];
  const order={id:'7000000000000000001',create_time:cutoff,update_time:now()-100,status:orderStatus,
    buyer_email:'private',payment:{currency:'VND',original_total_product_price:'199000',seller_discount:'20000',platform_discount:'10000',sub_total:'169000',total_amount:'169000'},
    line_items:[{id:'1',seller_sku:'DE210',quantity:1,original_price:'199000',seller_discount:'20000',platform_discount:'10000',sale_price:'169000'}]};
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const path=new URL(url).pathname;
    let data;
    if(path==='/api/v2/token/get') data=grant;
    else if(path==='/authorization/202309/shops') data={shops:[{id:shopId,code:SHOP,region:'VN',cipher:'example'}]};
    else {
      assert.equal(path,'/order/202309/orders/search');
      assert.equal(init.headers['x-tts-access-token'],grant.access_token);
      windows.push(JSON.parse(init.body));
      const token = new URL(url).searchParams.get('page_token');
      if (badPage) data={total_count:50};
      else if (token) { data={total_count:50,next_page_token:''};terminalPages++; }
      else data={orders:[{...order,status:orderStatus},
        {...order,id:'7000000000000000002',create_time:cutoff-1},
        {...order,id:'7000000000000000003',create_time:cutoff+1}],
        next_page_token:'last-empty-page'};
    }
    return Response.json({code:0,data});
  });
  const call=(path,method='GET',admin=false)=>worker.fetch(new Request('https://erp.example'+path,{
    method,headers:admin?{Authorization:'Bearer test-admin'}:{}}),env);
  const start=async()=>new URL((await (await call('/oauth/start','POST',true)).json()).authorization_url).searchParams.get('state');
  assert.equal((await call('/sync','POST')).status,401);
  assert.equal((await call('/oauth/callback?state=invalid&code=abc')).status,400);
  let path='/oauth/callback?code=abc&state='+await start();
  assert.equal((await call(path)).status,502);
  assert.equal(sql.prepare('SELECT sealed_grant FROM tiktok_shop_connection').get().sealed_grant,null);
  shopId=SHOP_ID;
  path='/oauth/callback?code=abc&state='+await start();
  assert.equal((await call(path)).status,200);
  assert.equal((await call(path)).status,400);
  assert.ok(!sql.prepare('SELECT sealed_grant FROM tiktok_shop_connection').get().sealed_grant.includes(grant.access_token));
  // An older release may have persisted a pre-cutoff page cursor.
  sql.prepare('UPDATE tiktok_shop_connection SET window_start=?,window_end=?,page_token=?')
    .run(cutoff-86400,cutoff+50,'stale-pre-cutoff');
  const firstSync = await (await call('/sync','POST',true)).json();
  assert.equal(firstSync.status,'ok');
  assert.equal(firstSync.received,2);
  assert.ok(terminalPages > 0);
  assert.equal(windows[0].update_time_ge,cutoff);
  assert.ok(windows.every(w=>w.update_time_lt-w.update_time_ge <= 7*86400));
  orderStatus='DELIVERED';
  assert.equal((await (await call('/sync','POST',true)).json()).status,'ok');
  const rows=sql.prepare('SELECT * FROM tiktok_shop_orders').all();
  assert.equal(rows.length,2);
  assert.deepEqual(rows.map(o=>o.created_at).sort(),[cutoff,cutoff+1]);
  assert.equal(rows[0].status,'DELIVERED');
  const pay=JSON.parse(rows[0].payment_json);
  assert.equal(pay.original_total_product_price,'199000');
  assert.equal(pay.seller_discount,'20000');
  assert.equal(pay.platform_discount,'10000');
  sql.exec('CREATE TABLE erp_cron_runs (worker,cron,started_at,finished_at,ok,rows,note,error)');
  await worker.scheduled({scheduledTime:Date.now(),cron:'41 * * * *'},env);
  assert.equal(sql.prepare('SELECT rows FROM erp_cron_runs').get().rows,2);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM tiktok_shop_orders WHERE created_at<?').get(cutoff).n,0);
  assert.equal((await (await call('/verify?order_id='+order.id,'POST',true)).json()).order.lines,1);
  assert.ok(!JSON.stringify(rows).includes('private'));
  const saved=sql.prepare('SELECT completed_until FROM tiktok_shop_connection').get().completed_until;
  badPage=true;
  assert.equal((await call('/sync','POST',true)).status,502);
  assert.equal(sql.prepare('SELECT completed_until FROM tiktok_shop_connection').get().completed_until,saved);
});
