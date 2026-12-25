import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {stripTypeScriptTypes} from 'node:module';
import {refreshCadence,dueCadenceSql} from './ugc-refresh-cadence.mjs';
import {classifyUgcLink,isSafePublicHttpUrl} from './ugc-link-classifier.mjs';
function load(name,bindings,fn){
 const source=stripTypeScriptTypes(readFileSync(new URL(name,import.meta.url),'utf8')).replace(/^import .*;\n/gm,'').replace(/export /g,'');
 bindings={refreshCadence,dueCadenceSql,...bindings};
 return Function(...Object.keys(bindings),source+`;return ${fn};`)(...Object.values(bindings));
}
function db(rows){const writes=[],queries=[];return {writes,queries,prepare(sql){queries.push(sql);let args;return {bind(...v){args=v;return this},async first(){return {worker:'ok'}},async all(){return {results:rows}},async run(){writes.push({sql,args});return {success:true}}}},async batch(statements){for(const s of statements)await s.run()}}}
function profile(db,fallback,measure={followers:null,er:null},options={}){
 return load('./ugc-blogger-profiles.ts',{instagramProfileFallback:fallback,measureInstagram:async()=>measure,render:async()=>null,parseInstagramProfile:()=>({avatar:null}),isInstagramAvatarUrl:()=>false},'refreshBloggerProfiles')({DB:db},'p',1,options);
}
test('pending profile operation stays due and never rewrites good metrics',async()=>{
 const d=db([{id:'p',normalized_handle:'katy',igsid:null}]);const r=await profile(d,async()=>({status:'pending'}));assert.equal(r.apify_pending,1);assert.equal(d.writes.filter(x=>x.sql.includes('UPDATE ugc_creator_platforms')).length,0);
});
test('fallback fills missing fields but preserves primary followers and rejects mismatched ER',async()=>{
 const d=db([{id:'p',normalized_handle:'katy',igsid:null}]);await profile(d,async()=>({status:'ok',followers:500,posts:30,er:8,sample:6,avatar:null}),{followers:100,er:null});const w=d.writes.find(x=>x.sql.includes('UPDATE ugc_creator_platforms'));assert.equal(w.args[1],100);assert.equal(w.args[2],30);assert.equal(w.args[4],null);assert.match(w.sql,/followers=COALESCE/);
});
async function links(fallback,status=403){
 const d=db([{id:'c',content_url:'https://www.instagram.com/reel/ExampleCode/'}]);let calls=0;const original=globalThis.fetch;globalThis.fetch=async()=>new Response('blocked',{status});
 try{const f=load('./ugc-link-health.ts',{instagramPostFallback:async(...args)=>{calls++;return fallback(...args)},classifyUgcLink,isSafePublicHttpUrl},'runUgcLinkHealthBatch');return {d,r:await f({DB:d},1,'c'),calls}}finally{globalThis.fetch=original}
}
test('pending paid post keeps lightweight restriction due without saving terminal check',async()=>{const {d,r}=await links(async()=>({status:'pending'}));assert.equal(r.pending,1);assert.equal(r.checked,0);assert.equal(d.writes.length,0)});
test('unknown actor response cannot turn restriction into missing or active',async()=>{const {d}=await links(async()=>({status:'unknown'}));assert.equal(d.writes[0].args[0],'restricted')});
test('positive exact post result upgrades ambiguous check and carries provider observed date',async()=>{const {d}=await links(async()=>({status:'ok',url:'https://www.instagram.com/reel/ExampleCode/',observedAt:'2026-11-08T06:00:00Z'}));assert.equal(d.writes[0].args[0],'active');assert.equal(d.writes[0].args[1],'2026-11-08T06:00:00Z')});
test('active Instagram link uses bounded Apify for metrics, missing link does not',async()=>{const ok=await links(async()=>({status:'ok',views:12,likes:0,comments:2,observedAt:'2026-11-08T06:00:00Z'}),200);assert.equal(ok.calls,1);const metrics=ok.d.writes.find(x=>x.sql.includes('SET views=COALESCE'));assert.deepEqual(metrics.args.slice(0,5),[12,0,2,'2026-11-08T06:00:00Z','apify']);const missing=await links(()=>{throw Error('unexpected paid fallback')},404);assert.equal(missing.calls,0)});

test('exhausted shared day budget keeps both consumers due for tomorrow',async()=>{const d=db([{id:'p',normalized_handle:'katy',igsid:null}]);const p=await profile(d,async()=>({status:'budget_exhausted'}));assert.equal(p.apify_pending,1);assert.equal(d.writes.filter(x=>x.sql.includes('UPDATE ugc_creator_platforms')).length,0);const {d:ld,r}=await links(async()=>({status:'budget_exhausted'}));assert.equal(r.pending,1);assert.equal(ld.writes.length,0)});

test('cached fallback carries observation dates rather than making old metrics fresh',async()=>{const d=db([{id:'p',normalized_handle:'katy',igsid:null}]);await profile(d,async()=>({status:'ok',observedAt:'2026-11-02T00:00:00Z',followers:500,posts:30,er:8,sample:6,avatar:null}));const w=d.writes.find(x=>x.sql.includes('UPDATE ugc_creator_platforms'));assert.equal(w.args[11],'2026-11-02T00:00:00Z');assert.equal(w.args[12],'2026-11-02T00:00:00Z');assert.notEqual(w.args[6],w.args[12]);});

test('avatar-only fallback never updates metric or attempt clocks',async()=>{const d=db([{id:'p',normalized_handle:'katy',igsid:null}]);await profile(d,async()=>({status:'ok',followers:500,posts:30,er:8,sample:6,avatar:null}),undefined,{avatarOnly:true});assert.equal(d.writes.filter(x=>x.sql.includes('UPDATE ugc_creator_platforms')).length,0)});

test('pending paid fallback saves valid primary observations while retaining due state',async()=>{const d=db([{id:'p',normalized_handle:'katy',igsid:null}]);await profile(d,async()=>({status:'budget_exhausted'}),{followers:100,er:null});const w=d.writes.find(x=>x.sql.includes('UPDATE ugc_creator_platforms'));assert.equal(w.args[1],100);assert.doesNotMatch(w.sql,/profile_attempted_at|profile_checked_at/)});

test('actual profile selector SQL uses campaign/contact age, not row or check updates',async()=>{
 const fake=db([]);await profile(fake,async()=>({status:'disabled'}));const query=fake.queries.find(x=>x.startsWith('WITH collaboration_activity'));
 const d=new DatabaseSync(':memory:');d.exec(`CREATE TABLE ugc_creators(id TEXT,archived_at TEXT); CREATE TABLE ugc_creator_platforms(id TEXT,creator_id TEXT,platform TEXT,normalized_handle TEXT,profile_attempted_at TEXT); CREATE TABLE ugc_collaborations(creator_id TEXT,last_contact_at TEXT,invited_at TEXT,accepted_at TEXT,sample_sent_at TEXT,published_at TEXT); CREATE TABLE ugc_ig_messages(direction TEXT,from_username TEXT,from_id TEXT,conversation_id TEXT,created_at TEXT); INSERT INTO ugc_creators VALUES('c',NULL); INSERT INTO ugc_creator_platforms VALUES('p','c','instagram','katy',datetime('now','-4 days')); INSERT INTO ugc_collaborations VALUES('c',datetime('now','-20 days'),NULL,NULL,NULL,NULL);`);
 assert.equal(d.prepare(query).all(null,20).length,1);d.exec("UPDATE ugc_creator_platforms SET profile_attempted_at=datetime('now','-2 days')");assert.equal(d.prepare(query).all(null,20).length,0);assert.equal(d.prepare(query).all('p',20).length,1);d.exec("INSERT INTO ugc_ig_messages VALUES('in','katy','123','conv',datetime('now','-1 day'))");assert.equal(d.prepare(query).all(null,20).length,1);d.close();
});

test('bounded profile drain reports remaining due work instead of claiming full cadence',async()=>{const d=db(Array.from({length:10},(_,n)=>({id:'p'+n,normalized_handle:'katy',igsid:null,due_count:10})));const original=Date.now;let tick=0;Date.now=()=>1700000000000+(tick++)*200000;try{const result=await profile(d,async()=>({status:'budget_exhausted'}));assert.equal(result.due,10);assert.equal(result.selected,10);assert.equal(result.time_budget_exhausted,true);assert.ok(result.attempted<10);assert.equal(result.deferred,10)}finally{Date.now=original}});

test('pending post metrics preserve the successful lightweight link check and leave metrics due',async()=>{
 const {d,r}=await links(async()=>({status:'pending'}),200);
 assert.equal(r.pending,1);assert.equal(d.writes.some(x=>x.sql.includes('SET views=COALESCE')),false);
 assert.equal(d.writes.some(x=>x.sql.includes('UPDATE ugc_content SET link_status')),true);
});
test('unknown post metrics are not written as zero',async()=>{
 const {d}=await links(async()=>({status:'ok',views:null,likes:null,comments:null}),200);
 assert.equal(d.writes.some(x=>x.sql.includes('SET views=COALESCE')),false);
});

test('slow post checks leave the remainder explicitly deferred',async t=>{
 const rows=Array.from({length:6},(_,i)=>({id:'c'+i,content_url:'https://www.instagram.com/reel/ExampleCode/'}));
 const d=db(rows); let now=1000000;t.mock.method(Date,'now',()=>now);
 t.mock.method(globalThis,'fetch',async()=>{now+=300000;return new Response('gone',{status:404})});
 const f=load('./ugc-link-health.ts',{instagramPostFallback:async()=>{throw Error('unexpected paid call')},classifyUgcLink,isSafePublicHttpUrl},'runUgcLinkHealthBatch');
 const result=await f({DB:d},6);assert.equal(result.checked,3);assert.equal(result.deferred,3);
});

test('2026-12-25: the profile selector takes the newest sender id in one pass, not one archive scan per blogger',async()=>{
 const fake=db([]);await profile(fake,async()=>({status:'disabled'}));const query=fake.queries.find(x=>x.startsWith('WITH collaboration_activity'));
 const d=new DatabaseSync(':memory:');d.exec(`CREATE TABLE ugc_creators(id TEXT,archived_at TEXT); CREATE TABLE ugc_creator_platforms(id TEXT,creator_id TEXT,platform TEXT,normalized_handle TEXT,profile_attempted_at TEXT); CREATE TABLE ugc_collaborations(creator_id TEXT,last_contact_at TEXT,invited_at TEXT,accepted_at TEXT,sample_sent_at TEXT,published_at TEXT); CREATE TABLE ugc_ig_messages(direction TEXT,from_username TEXT,from_id TEXT,conversation_id TEXT,created_at TEXT);
  INSERT INTO ugc_creators VALUES('a',NULL),('b',NULL); INSERT INTO ugc_creator_platforms VALUES('pa','a','instagram','katy',NULL),('pb','b','instagram','silent',NULL);
  INSERT INTO ugc_ig_messages VALUES('in','Katy','new','c1','2026-12-02'),('in','katy','old','c1','2026-12-01'),('in','katy',NULL,'c1','2026-12-03'),('out','katy','ours','c1','2026-12-04');`);
 assert.deepEqual(d.prepare(query).all(null,20).map(r=>[r.normalized_handle,r.igsid]).sort(),[['katy','new'],['silent',null]]);
 assert.equal(query.match(/FROM ugc_ig_messages/g).length,2);assert.doesNotMatch(query,/lower\(m\.from_username\)=cp/);d.close();
});
test('2026-12-25: one reel the database refuses never stops the night; a night of refusals is an error',async t=>{
 const original=globalThis.fetch;globalThis.fetch=async()=>new Response('blocked',{status:403});t.after(()=>{globalThis.fetch=original});
 for(const [bad,ok] of [[['c1'],5],[['c0','c1','c2','c3','c4','c5'],0]]){
  const d=db(Array.from({length:6},(_,i)=>({id:'c'+i,content_url:'https://www.instagram.com/reel/ExampleCode'+i+'/'})));
  const save=d.batch;d.batch=async s=>save(s);const prepare=d.prepare.bind(d);
  d.prepare=sql=>{const s=prepare(sql),bind=s.bind,run=s.run;let v;s.bind=(...a)=>{v=a;bind.apply(s,a);return s};s.run=async()=>{if(bad.some(b=>v.includes(b)))throw Error('D1 DB is overloaded');return run()};return s};
  const f=load('./ugc-link-health.ts',{instagramPostFallback:async()=>({status:'unknown'}),classifyUgcLink,isSafePublicHttpUrl},'runUgcLinkHealthBatch');
  if(!ok)await assert.rejects(f({DB:d},6),/all 6 checks failed/);
  else{const r=await f({DB:d},6);assert.equal(r.checked,ok);assert.equal(r.failed,1);assert.equal(r.deferred,0);}
 }
});
test('2026-12-25: paid readings of one group wait together',async t=>{
 const original=globalThis.fetch;globalThis.fetch=async()=>new Response('blocked',{status:403});t.after(()=>{globalThis.fetch=original});
 let now=0,peak=0;const d=db(Array.from({length:3},(_,i)=>({id:'c'+i,content_url:'https://www.instagram.com/reel/ExampleCode'+i+'/'})));
 const f=load('./ugc-link-health.ts',{instagramPostFallback:async()=>{peak=Math.max(peak,++now);await new Promise(r=>setTimeout(r,20));now--;return {status:'unknown'}},classifyUgcLink,isSafePublicHttpUrl},'runUgcLinkHealthBatch');
 assert.equal((await f({DB:d},3)).checked,3);assert.equal(peak,3);
});
test('2026-12-25: videos stored in the ERP itself never enter the public link check',async()=>{
 const fake=db([]);await load('./ugc-link-health.ts',{instagramPostFallback:async()=>({status:'unknown'}),classifyUgcLink,isSafePublicHttpUrl},'runUgcLinkHealthBatch')({DB:fake},10);
 const d=new DatabaseSync(':memory:');d.exec(`CREATE TABLE ugc_content(id,content_url,published_at,link_checked_at,metrics_checked_at,imported_at);
  INSERT INTO ugc_content(id,content_url) VALUES('own','https://dasoperator-api.dasexperten.workers.dev/ugc-video/ugcc_dv_1'),('reel','https://www.instagram.com/reel/ExampleCode/');`);
 assert.deepEqual(d.prepare(fake.queries[0]).all(10,null).map(r=>r.id),['reel']);d.close();
});
