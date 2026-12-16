import {SHOP, ShopError, digest, now, authorizedShop, getGrant, orderFields, seal, shopRequest, unseal} from './provider.mjs';

const WEEK = 7 * 86400;
const YEAR = 365 * 86400;
// The company's order history begins on 2026-12-01 at 09:33:40 in Vietnam.
const FIRST_COMPANY_ORDER = 1796092420;
const stmt = (db, sql, ...args) => db.prepare(sql).bind(...args);
const json = (value, status = 200) => Response.json(value, {status, headers:{'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer'}});
const failure = e => e instanceof ShopError ? e.message : 'integration_error';
const connection = db => stmt(db, 'SELECT * FROM tiktok_shop_connection WHERE shop_code=?', SHOP).first();
const required = ['TIKTOK_ADMIN_TOKEN', 'TIKTOK_APP_KEY', 'TIKTOK_APP_SECRET', 'TIKTOK_TOKEN_KEY', 'TIKTOK_SERVICE_ID'];
const UPSERT = `INSERT INTO tiktok_shop_orders(shop_code,order_id,status,created_at,updated_at,currency,total_amount,line_items,payment_json)
  VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(shop_code,order_id) DO UPDATE SET status=excluded.status,
  created_at=excluded.created_at,updated_at=excluded.updated_at,currency=excluded.currency,
  total_amount=excluded.total_amount,line_items=excluded.line_items,payment_json=excluded.payment_json
  WHERE excluded.updated_at >= tiktok_shop_orders.updated_at OR tiktok_shop_orders.payment_json IS NULL`;

async function lease(db) {
  const id = crypto.randomUUID();
  const r = await stmt(db, 'UPDATE tiktok_shop_connection SET lease=?,lease_until=? WHERE shop_code=? AND lease_until<=?',
    id, now()+600, SHOP, now()).run();
  if (!r.meta.changes) throw new ShopError('connection_busy');
  return id;
}
async function unlock(db, id) {
  await stmt(db, 'UPDATE tiktok_shop_connection SET lease=NULL,lease_until=0 WHERE shop_code=? AND lease=?', SHOP, id).run();
}
async function rememberFailure(db, id, e) {
  await stmt(db, 'UPDATE tiktok_shop_connection SET last_error=? WHERE shop_code=? AND lease=?',failure(e),SHOP,id).run();
}
async function start(env) {
  const state = crypto.randomUUID() + crypto.randomUUID();
  await stmt(env.DB, 'UPDATE tiktok_shop_connection SET state_hash=?,state_expiry=? WHERE shop_code=?',
    await digest(state),now()+900,SHOP).run();
  const url = new URL('https://services.tiktokshop.com/open/authorize');
  url.searchParams.set('service_id',env.TIKTOK_SERVICE_ID);
  url.searchParams.set('state',state);
  return json({authorization_url:url.href});
}
async function callback(env, url) {
  const state = url.searchParams.get('state'), code = url.searchParams.get('code');
  if (!state || !code || state.length>200 || code.length>1024) return json({error:'missing_or_invalid_authorization'},400);
  const db = env.DB, hash = await digest(state);
  const target = await stmt(db,'SELECT 1 AS ok FROM tiktok_shop_connection WHERE shop_code=? AND state_hash=? AND state_expiry>=?',SHOP,hash,now()).first();
  if (!target) return json({error:'invalid_or_expired_state'},400);
  const id = await lease(db);
  let stage = 'state';
  try {
    const consumed = await stmt(db,'UPDATE tiktok_shop_connection SET state_hash=NULL,state_expiry=NULL WHERE shop_code=? AND state_hash=? AND state_expiry>=?',SHOP,hash,now()).run();
    if (!consumed.meta.changes) return json({error:'invalid_or_expired_state'},400);
    stage = 'token';
    const grant = await getGrant(env,code);
    stage = 'shop';
    grant.cipher = await authorizedShop(env,grant);
    stage = 'seal';
    const sealed = await seal(env,grant);
    stage = 'persist';
    await stmt(db,'UPDATE tiktok_shop_connection SET sealed_grant=?,last_error=NULL WHERE shop_code=? AND lease=?',
      sealed,SHOP,id).run();
    return new Response('Das Experten ERP is authorized for TikTok Shop ' + SHOP + '. You can close this page.',
      {headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer'}});
  } catch (error) {
    const detail = error instanceof ShopError ? error.message : 'runtime_error';
    const safeError = new ShopError('authorization_' + stage + '_' + detail);
    await rememberFailure(db,id,safeError);
    throw safeError;
  }
  finally {await unlock(db,id);}
}

async function sync(env) {
  const db = env.DB, id = await lease(db);
  let received=0;
  try {
    const row = await connection(db);
    if (!row.sealed_grant) return {status:'awaiting_authorization',received};
    let grant = await unseal(env,row.sealed_grant);
    if (grant.expires < now()+1800) {
      const refreshed = await getGrant(env,grant.refresh,true);
      // Persist refreshed credentials before further network calls; a refresh can rotate the token.
      grant = {...refreshed,cipher:grant.cipher};
      await stmt(db,'UPDATE tiktok_shop_connection SET sealed_grant=? WHERE shop_code=? AND lease=?',
        await seal(env,grant),SHOP,id).run();
    }
    const through = now()-60;
    const resume = row.window_start != null && row.window_start >= FIRST_COMPANY_ORDER;
    const needsPaymentBackfill = !resume && Boolean(await stmt(db,'SELECT 1 AS ok FROM tiktok_shop_orders WHERE shop_code=? AND payment_json IS NULL LIMIT 1',SHOP).first());
    const incrementalStart = (row.completed_until == null || needsPaymentBackfill) ? FIRST_COMPANY_ORDER : row.completed_until - 300;
    let start = resume ? row.window_start : Math.max(FIRST_COMPANY_ORDER, incrementalStart);
    let end = resume ? row.window_end : Math.min(start + WEEK, through);
    let page = resume ? row.page_token : null;
    for (let batch=0; batch<8 && end>start; batch++) {
      const query = {shop_cipher:grant.cipher,page_size:'50',sort_field:'update_time',sort_order:'ASC'};
      if (page) query.page_token=page;
      const data = await shopRequest(env,grant.access,'/order/202309/orders/search',query,{update_time_ge:start,update_time_lt:end});
      const next = data.next_page_token || null;
      if (!Array.isArray(data.orders)) {
        // A full final page can yield a cursor for one empty terminal response.
        // Its total_count describes the window, not the number left on this page.
        const emptyWindow = data.total_count === 0;
        const emptyTerminalPage = Boolean(page) && Number.isSafeInteger(data.total_count) && data.total_count > 0;
        if (data.orders != null || next || (!emptyWindow && !emptyTerminalPage)) {
          throw new ShopError('unexpected_orders_response');
        }
        data.orders = [];
      }
      if (next && next===page) throw new ShopError('repeated_page_token');
      const writes = [];
      for (const order of data.orders) {
        if (!Number.isSafeInteger(order?.create_time)) throw new ShopError('unexpected_order_format');
        if (order.create_time < FIRST_COMPANY_ORDER) continue;
        writes.push(stmt(db,UPSERT,...orderFields(order)));
      }
      const eligibleCount = writes.length;
      // D1 batches atomically store page contents and the checkpoint used on retry.
      if (next) {
        writes.push(stmt(db,'UPDATE tiktok_shop_connection SET window_start=?,window_end=?,page_token=?,last_error=NULL WHERE shop_code=? AND lease=?',start,end,next,SHOP,id));
      } else {
        const nextStart = end < through ? end : null;
        const nextEnd = nextStart === null ? null : Math.min(nextStart + WEEK, through);
        writes.push(stmt(db,'UPDATE tiktok_shop_connection SET completed_until=?,window_start=?,window_end=?,page_token=NULL,last_success=?,last_error=NULL WHERE shop_code=? AND lease=?',
          end,nextStart,nextEnd,now(),SHOP,id));
      }
      await db.batch(writes);
      received += eligibleCount;
      page=next;
      if (!page) {
        if (end===through) break;
        start=end;end=Math.min(start+WEEK,through);
      }
    }
    return {status:'ok',received};
  } catch(e) {await rememberFailure(db,id,e);throw e;}
  finally {await unlock(db,id);}
}

export default {
  async fetch(request,env) {
    const url = new URL(request.url);
    try {
      if (url.pathname==='/health' && request.method==='GET') {
        const row=await connection(env.DB);
        return json({shop:SHOP,configured:required.every(k=>Boolean(env[k])),authorized:Boolean(row?.sealed_grant),
          last_success:row?.last_success ?? null,last_error:row?.last_error ?? null});
      }
      if (url.pathname==='/oauth/callback' && request.method==='GET') return await callback(env,url);
      if (request.method!=='POST' || !['/oauth/start','/sync','/verify'].includes(url.pathname)) return json({error:'not_found'},404);
      const actual = request.headers.get('Authorization') || '';
      if (!env.TIKTOK_ADMIN_TOKEN || await digest(actual) !== await digest('Bearer '+env.TIKTOK_ADMIN_TOKEN)) return json({error:'unauthorized'},401);
      if (!required.every(k=>Boolean(env[k]))) return json({error:'configuration_incomplete'},503);
      if (url.pathname==='/oauth/start') return await start(env);
      if (url.pathname==='/sync') return json(await sync(env));
      const row=await connection(env.DB);
      const result=await stmt(env.DB,'SELECT count(*) AS orders FROM tiktok_shop_orders WHERE shop_code=?',SHOP).first();
      const orderId = url.searchParams.get('order_id');
      let order;
      if (orderId !== null) {
        if (!/^\d{1,24}$/.test(orderId)) return json({error:'invalid_order_id'},400);
        order = await stmt(env.DB,`SELECT order_id,status,created_at,total_amount,currency,json_array_length(line_items) AS lines
          FROM tiktok_shop_orders WHERE shop_code=? AND order_id=?`,SHOP,orderId).first();
      }
      return json({shop:SHOP,authorized:Boolean(row.sealed_grant),completed_until:row.completed_until,last_success:row.last_success,last_error:row.last_error,...result,order});
    } catch (e) {return json({error:failure(e)},e instanceof ShopError && e.message==='connection_busy'?409:502);}
  },
  async scheduled(event,env) {
    const started=new Date(event.scheduledTime).toISOString();
    let result, error;
    try {result=await sync(env);}
    catch(e) {error=failure(e);}
    await stmt(env.DB,`INSERT INTO erp_cron_runs(worker,cron,started_at,finished_at,ok,rows,note,error)
      VALUES('erp-tiktok-shop',?,?,?,?,?,?,?)`,event.cron,started,new Date().toISOString(),
      error || result?.status!=='ok'?0:1,result?.received ?? 0,result?.status ?? null,error ?? null).run();
    if(error) throw new ShopError(error);
  },
};
