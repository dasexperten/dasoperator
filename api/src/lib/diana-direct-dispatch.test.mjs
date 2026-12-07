import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
const out=await build({entryPoints:[fileURLToPath(new URL('./diana-direct-dispatch.ts',import.meta.url))],bundle:true,platform:'node',format:'esm',write:false});
const {dispatchDianaDirect}=await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].text).toString('base64'));
const at=Date.parse('2026-11-11T09:00:00+03:00');
function fixture(t){
 const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());sql.exec('CREATE TABLE crm_sync_state(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER)');
 const DB={prepare(q){let v=[];const p={bind(...args){v=args;return p;},async first(){return sql.prepare(q).get(...v)??null},async all(){return {results:sql.prepare(q).all(...v)}},async run(){return {meta:{changes:Number(sql.prepare(q).run(...v).changes)}}}};return p;}};
 const created=[];const env={DB,DIANA_CLAUDE_ACTIVE:'enabled',DIANA_CLAUDE:{async fetch(){assert.fail('dispatcher ran the model');}},DIANA_DIRECT:{async create(input){created.push(input)}}};
 const set=(key,value,updatedAt=at)=>sql.prepare('INSERT OR REPLACE INTO crm_sync_state VALUES(?,?,?)').run(key,JSON.stringify(value),updatedAt);
 const signal={cid:'chat',message_id:'m1',event_id:'message:m1',handle:'creator',at:new Date(at).toISOString(),reason:'new_message'};
 set('diana_round_alarm:chat',signal);return {env,sql,set,signal,created};
}
test('dispatches one metadata-only signal and prevents concurrent starts',async t=>{const f=fixture(t);assert.equal((await dispatchDianaDirect(f.env,undefined,at)).dispatched,true);assert.equal(f.created.length,1);assert.equal(f.created[0].params.events[0].message_id,'m1');assert.ok(!('text' in f.created[0].params.events[0]));assert.equal((await dispatchDianaDirect(f.env,undefined,at)).reason,'diana_cloud_working');});
test('payout and uncertain delivery remain pending and are not redispatched',async t=>{for(const reason of ['payout_handoff_pending','delivery_unknown']){const f=fixture(t);f.set('diana_direct_event:message:m1',{status:'pending',reason});assert.equal((await dispatchDianaDirect(f.env,undefined,at)).reason,'no_direct_signal_ready');assert.equal(f.created.length,0);}});
test('an outside-window event stays visible for review without starting another workflow',async t=>{
 const f=fixture(t),key='diana_direct_event:message:m1';
 f.set(key,{status:'needs_review',reason:'delivery_outside_window',review_since_ms:at-3600000});
 assert.equal((await dispatchDianaDirect(f.env,undefined,at)).reason,'no_direct_signal_ready');
 assert.equal(f.created.length,0);
 assert.equal(JSON.parse(f.sql.prepare('SELECT value FROM crm_sync_state WHERE key=?').get(key).value).reason,'delivery_outside_window');
});
test('unavailable attachment waits three minutes and stops after the third attempt',async t=>{const f=fixture(t);f.set('diana_direct_event:message:m1',{status:'pending',reason:'original_attachment_unavailable',attempt:1,retry_at:at+180000});assert.equal((await dispatchDianaDirect(f.env,undefined,at)).reason,'media_retry_waiting');assert.equal((await dispatchDianaDirect(f.env,undefined,at+180000)).dispatched,true);assert.equal(f.created[0].params.events[0].attempt,2);});
test('uncertain creation holds the claim and cannot create a duplicate',async t=>{const f=fixture(t);f.env.DIANA_DIRECT.create=async()=>{throw Error('unknown')};assert.equal((await dispatchDianaDirect(f.env,undefined,at)).reason,'workflow_creation_unknown');assert.equal((await dispatchDianaDirect(f.env,undefined,at)).reason,'diana_cloud_working');});
test('terminal workflow without receipt is held for review and releases only its exact lock',async t=>{
 const f=fixture(t);await dispatchDianaDirect(f.env,undefined,at);const id=f.created[0].id;
 f.env.DIANA_DIRECT.get=async()=>({status:async()=>({status:'errored'})});
 const result=await dispatchDianaDirect(f.env,undefined,at+181000);
 assert.equal(result.reason,'media_retry_waiting');assert.equal(f.created.length,1);
 const review=JSON.parse(f.sql.prepare('SELECT value FROM crm_sync_state WHERE key=?').get('diana_direct_event:message:m1').value);
 assert.equal(review.reason,'terminal_workflow_without_verified_receipt');assert.equal(review.review_owner,'diana-helios');
 assert.equal(f.sql.prepare("SELECT value FROM crm_sync_state WHERE key='diana_direct_active'").get(),undefined);
 // Owner 2026-11-11: parked once, revisited 10 minutes later with a forced answer; never left alone.
 const again=await dispatchDianaDirect(f.env,undefined,at+181000+600000);
 assert.equal(again.dispatched,true);assert.equal(f.created.at(-1).params.events[0].revisit,true);
});
test('unreachable workflow never releases an uncertain lock by age alone',async t=>{
 const f=fixture(t);await dispatchDianaDirect(f.env,undefined,at);f.env.DIANA_DIRECT.get=async()=>{throw Error('unavailable')};
 assert.equal((await dispatchDianaDirect(f.env,undefined,at+181000)).reason,'workflow_status_unknown');assert.equal(f.created.length,1);
});
test('an event with a newer outcome gets a new instance even when the attempt counter repeats',async t=>{
 const f=fixture(t),key='diana_direct_event:message:m1';
 const state={status:'pending',reason:'direct_execution_failed',attempt:1};
 f.set(key,state);
 assert.equal((await dispatchDianaDirect(f.env,undefined,at)).dispatched,true);
 f.set(key,state,at+1000);
 f.env.DIANA_DIRECT.get=async()=>({status:async()=>({status:'complete'})});
 assert.equal((await dispatchDianaDirect(f.env,undefined,at+181000)).dispatched,true);
 assert.equal(f.created[0].params.events[0].attempt,f.created[1].params.events[0].attempt);
 assert.notEqual(f.created[0].id,f.created[1].id);
});
test('an ended retry that wrote no newer outcome is parked instead of reopening the same instance',async t=>{
 const f=fixture(t),key='diana_direct_event:message:m1';
 f.set(key,{status:'pending',reason:'direct_execution_failed',attempt:1},at-1000);
 await dispatchDianaDirect(f.env,undefined,at);
 f.env.DIANA_DIRECT.get=async()=>({status:async()=>({status:'errored'})});
 assert.equal((await dispatchDianaDirect(f.env,undefined,at+181000)).reason,'media_retry_waiting');
 assert.equal(f.created.length,1);
 assert.equal(JSON.parse(f.sql.prepare('SELECT value FROM crm_sync_state WHERE key=?').get(key).value).reason,'terminal_workflow_without_verified_receipt');
});
test('without the subscription, the queue waits without starting a workflow or consuming an attempt',async t=>{
 const f=fixture(t);
 delete f.env.DIANA_CLAUDE_ACTIVE;
 const key='diana_direct_event:message:m1';
 f.set(key,{status:'pending',reason:'direct_execution_failed',attempt:2});
 const before=f.sql.prepare('SELECT value,updated_at FROM crm_sync_state WHERE key=?').get(key);
 assert.deepEqual(await dispatchDianaDirect(f.env,undefined,at),{dispatched:false,reason:'direct_subscription_unavailable'});
 assert.deepEqual(f.sql.prepare('SELECT value,updated_at FROM crm_sync_state WHERE key=?').get(key),before);
 assert.ok(f.sql.prepare("SELECT 1 FROM crm_sync_state WHERE key='diana_round_alarm:chat'").get());
 assert.equal(f.created.length,0);
});
test('the single-session native runner takes a conversation without dropping the rest of the queue',async t=>{
 const f=fixture(t);
 f.env.DIANA_CLAUDE_ACTIVE='enabled';
 f.set('diana_round_alarm:priority',{cid:'cart-chat',message_id:'m2',event_id:'message:m2',at:new Date(at-1000).toISOString(),pay:true});
 const first=await dispatchDianaDirect(f.env,undefined,at);
 assert.deepEqual(first.event_ids,['message:m2']);
 assert.equal(f.created[0].params.events.length,1);
 assert.ok(f.sql.prepare("SELECT 1 FROM crm_sync_state WHERE key='diana_round_alarm:chat'").get());
 f.sql.prepare("DELETE FROM crm_sync_state WHERE key='diana_round_alarm:priority'").run();
 f.env.DIANA_DIRECT.get=async()=>({status:async()=>({status:'complete'})});
 const next=await dispatchDianaDirect(f.env,undefined,at+181000);
 assert.deepEqual(next.event_ids,['message:m1']);
});
test('an older terminal batch without receipts still flags each unresolved signal for review',async t=>{
 const f=fixture(t);f.set('diana_round_alarm:second',{cid:'second',message_id:'m2',event_id:'message:m2',at:new Date(at).toISOString()});
 await dispatchDianaDirect(f.env,undefined,at);
 f.set('diana_direct_instance:'+f.created[0].id,{event_ids:['message:m1','message:m2'],created_at:at});
 f.env.DIANA_DIRECT.get=async()=>({status:async()=>({status:'errored'})});await dispatchDianaDirect(f.env,undefined,at+181000);
 for(const id of ['message:m1','message:m2']){const row=f.sql.prepare('SELECT value FROM crm_sync_state WHERE key=?').get('diana_direct_event:'+id);assert.equal(JSON.parse(row.value).status,'needs_review');}assert.equal(f.created.length,1);
});
test('Owner 2026-11-29: at night the Gold welcome leaves at once, an ordinary message waits for 06:00',async t=>{
 const night=Date.parse('2026-11-29T05:44:00+04:00');
 const f=fixture(t);assert.equal((await dispatchDianaDirect(f.env,undefined,night)).reason,'outside_direct_hours');assert.equal(f.created.length,0);
 f.set('diana_action_pending:action:gold1',{handle:'creator',cid:'chat-gold',message_id:'g1',event_id:'action:gold1',task:'gold_welcome',at:new Date(night).toISOString(),reason:'diana_action_pending'});
 const out=await dispatchDianaDirect(f.env,undefined,night);
 assert.equal(out.dispatched,true);assert.deepEqual(f.created[0].params.events.map(e=>e.event_id),['action:gold1']);
});

test('an outside-window chat is told to the Owner by Telegram once, with the hand-reply deadline',async t=>{
 const f=fixture(t);const sent=[];
 f.env.DASORG_API_KEY='k';f.env.ORGANIZATION={async fetch(_u,init){sent.push(JSON.parse(init.body));return new Response(JSON.stringify({ok:true,message_id:sent.length}));}};
 f.set('diana_direct_event:message:m1',{status:'needs_review',reason:'delivery_outside_window',review_since_ms:at-3600000});
 const now=at+2*86400000;
 await dispatchDianaDirect(f.env,undefined,now);
 await dispatchDianaDirect(f.env,undefined,now+180000);
 assert.equal(sent.length,1);
 assert.equal(sent[0].slug,'diana-helios');
 assert.match(sent[0].text,/@creator — ответить до 18 ноября/);
 assert.equal(f.created.length,0);
});

test('a chat older than seven days or still answerable sends no Telegram',async t=>{
 const f=fixture(t);const sent=[];
 f.env.DASORG_API_KEY='k';f.env.ORGANIZATION={async fetch(_u,init){sent.push(init);return new Response(JSON.stringify({ok:true,message_id:1}));}};
 f.set('diana_direct_event:message:m1',{status:'needs_review',reason:'delivery_outside_window',review_since_ms:at});
 await dispatchDianaDirect(f.env,undefined,at+8*86400000);
 f.set('diana_direct_event:message:m1',{status:'needs_review',reason:'reply_needs_review',review_since_ms:at});
 await dispatchDianaDirect(f.env,undefined,at+3600000);
 assert.equal(sent.length,0);
});
