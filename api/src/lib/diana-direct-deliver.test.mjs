import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {deliverDirectReply} from './diana-direct-deliver.mjs';
const ORIGINAL_TIME='2026-11-11T09:00:00Z';
const DAY=24*60*60*1000;
function fixture(t,{failProof=false,changed=false,rejectedSend=null}={}){
 const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());sql.exec('CREATE TABLE crm_sync_state(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER)');
 const db={prepare(q){let values=[];const p={bind(...v){values=v;return p;},async first(){return sql.prepare(q).get(...values)??null;},async run(){return {meta:{changes:Number(sql.prepare(q).run(...values).changes)}};}};return p;}};
 const posted=[];
 const fetchImpl=async(url,init={})=>{
  if(url.includes('fields=access_token'))return Response.json({access_token:'fixture'});
  if(url.includes('limit=1'))return Response.json({data:[{id:changed?'new':'m1',from:{id:'creator'},created_time:ORIGINAL_TIME}]});
  if(init.method==='POST'){
   posted.push(JSON.parse(init.body));
   if(posted.length===rejectedSend?.at)return Response.json({}, {status:rejectedSend.status});
   return Response.json({message_id:'out'+posted.length});
  }
  if(failProof)return new Response('',{status:503});
  return Response.json({id:'out1',from:{id:'17841466350261166'},message:'PRIVATE TEST REPLY'});
 };
 const input={db,conversationId:'chat',messageId:'m1',recipientId:'creator',text:'PRIVATE TEST REPLY',token:'fixture',fetchImpl,now:Date.parse(ORIGINAL_TIME)+DAY-1};
 return {sql,input,posted,sends:()=>posted.length};
}
test('verifies one original receipt without storing any message text',async t=>{const f=fixture(t);assert.equal((await deliverDirectReply(f.input)).status,'verified');assert.equal((await deliverDirectReply(f.input)).status,'already_claimed');assert.equal(f.sends(),1);assert.doesNotMatch(JSON.stringify(f.sql.prepare('SELECT * FROM crm_sync_state').all()),/PRIVATE TEST REPLY/);});
test('ambiguous delivery never retries',async t=>{const f=fixture(t,{failProof:true});assert.equal((await deliverDirectReply(f.input)).status,'unknown');assert.equal((await deliverDirectReply(f.input)).status,'already_claimed');assert.equal(f.sends(),1);});
test('a changed latest message prevents a send',async t=>{const f=fixture(t,{changed:true});assert.equal((await deliverDirectReply(f.input)).status,'superseded');assert.equal(f.sends(),0);});
test('a new incoming message after the claim prevents the outgoing reply',async t=>{
 const f=fixture(t);let reads=0;const original=f.input.fetchImpl;
 f.input.fetchImpl=async(url,init)=>{if(url.includes('limit=1')&&++reads===2)return Response.json({data:[{id:'new',from:{id:'creator'}}]});return original(url,init);};
 assert.equal((await deliverDirectReply(f.input)).status,'superseded');assert.equal(f.sends(),0);
});
test('an old delivery plan for this message is held for reconciliation',async t=>{const f=fixture(t);f.sql.prepare('INSERT INTO crm_sync_state VALUES(?,?,?)').run('ig_reply_delivery:chat:old',JSON.stringify({conversationId:'chat',incomingAt:'2026-11-11T09:00:00Z',status:'ambiguous',items:[{text:'PRIVATE OLD'}]}),1);assert.equal((await deliverDirectReply(f.input)).status,'legacy_delivery_review');assert.equal(f.sends(),0);});
test('an expired ordinary reply is held without a send claim',async t=>{
 const f=fixture(t);f.input.now=Date.parse(ORIGINAL_TIME)+DAY;
 assert.equal((await deliverDirectReply(f.input)).status,'outside_window');
 assert.equal(f.sends(),0);assert.deepEqual(f.sql.prepare('SELECT * FROM crm_sync_state').all(),[]);
});
for(const status of [400,403])test(`Meta ${status} never triggers an automatic send using a human tag`,async t=>{
 const f=fixture(t,{rejectedSend:{at:1,status}});
 assert.equal((await deliverDirectReply(f.input)).status,'unknown');
 assert.equal((await deliverDirectReply(f.input)).status,'already_claimed');
 assert.equal(f.sends(),1);assert.equal(f.posted[0].messaging_type,'RESPONSE');assert.ok(!Object.hasOwn(f.posted[0],'tag'));
});
test('follow-up text and images use the standard reply type',async t=>{
 const f=fixture(t);f.input.followTexts=['fixture'];f.input.images=['https://example.test/card.jpg'];
 assert.equal((await deliverDirectReply(f.input)).status,'verified');
 assert.equal(f.sends(),3);assert.ok(f.posted.every(item=>item.messaging_type==='RESPONSE'&&!Object.hasOwn(item,'tag')));
});
test('a rejected follow-up preserves the primary receipt for manual reconciliation',async t=>{
 const f=fixture(t,{rejectedSend:{at:2,status:403}});f.input.followTexts=['fixture'];
 assert.equal((await deliverDirectReply(f.input)).status,'unknown');
 assert.equal((await deliverDirectReply(f.input)).status,'already_claimed');
 assert.equal(f.sends(),2);assert.ok(f.posted.every(item=>item.messaging_type==='RESPONSE'&&!Object.hasOwn(item,'tag')));
 assert.equal(JSON.parse(f.sql.prepare('SELECT value FROM crm_sync_state').get().value).outgoing_id,'out1');
});
