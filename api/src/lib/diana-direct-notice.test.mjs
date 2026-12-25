import test from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';
import {noticeNote,noticeStatesOutcome,runPayoutNotice,runGoldWelcome,runOwnerChoice,sendProactive} from './diana-direct-notice.mjs';
const NOW=Date.parse('2026-11-11T09:00:00Z');
const EXPIRED=Date.parse('2026-11-12T08:00:00Z');
function db(){const d=new DatabaseSync(':memory:');d.exec(`CREATE TABLE ugc_payouts(id TEXT PRIMARY KEY,handle TEXT,status TEXT,amount_minor INTEGER,product TEXT,note TEXT,konsol_payment_id TEXT,konsol_status TEXT,paid_at TEXT,failed_at TEXT,notice_status TEXT,notice_message_id TEXT,notice_error TEXT,notice_at TEXT,paid_notice_at TEXT,updated_at INTEGER);CREATE TABLE crm_sync_state(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER);`);
 const wrap=s=>({bind:(...a)=>({first:async()=>d.prepare(s).get(...a)??null,run:async()=>({meta:{changes:d.prepare(s).run(...a).changes}}),_s:s,_a:a})});
 return{d,env:{GITHUB_TOKEN:'t',DB:{prepare:wrap,batch:async st=>st.map(x=>({meta:{changes:d.prepare(x._s).run(...x._a).changes}}))}}};}
function meta(sent, earlier=[], rejectedAt=0, receiptFields={}){return async(url,init)=>{const u=String(url);
 if(u.includes('fields=access_token'))return new Response(JSON.stringify({access_token:'p'}));
 if(u.includes('/messages?fields'))return new Response(JSON.stringify({data:[{id:'m2',from:{id:'u1',username:'alice'},message:'+79990000000 Сбер Анна',created_time:'2026-11-11T08:00:00Z'},{id:'m1',from:{id:'17841466350261166'},message:'Пришлите реквизиты',created_time:'2026-11-11T07:59:00Z'},...earlier]}));
 if(init?.method==='POST'){const b=JSON.parse(init.body);sent.push(b);if(sent.length===rejectedAt)return Response.json({}, {status:403});return Response.json({message_id:'out1'});}
 if(u.includes('out1?'))return Response.json({id:'out1',message:sent.at(-1).message.text,from:{id:'17841466350261166'},...receiptFields});
 throw Error('unexpected '+u);};}
const ctx=async()=>({system:'DIANA'});
test('Owner 11.11: confirmed paid payout -> Diana writes the notice, Meta receipt read back, payout marked delivered, never twice',async()=>{
 const {d,env}=db();d.prepare("INSERT INTO ugc_payouts(id,handle,status,amount_minor,konsol_payment_id,konsol_status,paid_at) VALUES('p1','alice','paid',45300,'k1','executed','2026-11-11T08:05:00Z')").run();
 const sent=[];let prompt='';const infer=async(m)=>{prompt=m[0].content;return{text:JSON.stringify({send_cards:true,reply:'Перевели 453 ₽ по СБП, проверьте, пожалуйста) Теперь оформите заказ и пришлите скрин.'})};};
 const ev={cid:'c1',message_id:'m2',event_id:'action:x',task:'payout_paid_notice',payout_id:'p1'};
 const r=await runPayoutNotice({env,event:ev,token:'t',infer,prepareContext:ctx,fetchImpl:meta(sent),now:NOW});
 assert.equal(r.status,'complete');/* Owner 2026-11-12: notice, three idea lines, four cards */assert.equal(sent.length,8);assert.equal(sent[0].recipient.id,'u1');assert.match(sent[1].message.text,/свою идею/);assert.match(sent[2].message.text,/лицо.*только про распаковку/s);assert.equal(sent.slice(4).filter(x=>x.message.attachment?.type==='image').length,4);assert.match(prompt,/next unfinished step/);
 assert.equal(d.prepare("SELECT notice_status FROM ugc_payouts").get().notice_status,'delivered');
 const again=await runPayoutNotice({env,event:ev,token:'t',infer,prepareContext:ctx,fetchImpl:meta(sent)});
 assert.equal(again.status,'complete');assert.equal(sent.length,8);
});
test('an unconfirmed payout sends nothing',async()=>{
 const {d,env}=db();d.prepare("INSERT INTO ugc_payouts(id,handle,status,amount_minor) VALUES('p1','alice','approved',45300)").run();
 const sent=[];const r=await runPayoutNotice({env,event:{cid:'c1',message_id:'m2',event_id:'action:x',task:'payout_paid_notice',payout_id:'p1'},token:'t',infer:async()=>({text:'{"reply":"x"}'}),prepareContext:ctx,fetchImpl:meta(sent)});
 assert.equal(r.status,'pending');assert.equal(sent.length,0);
});

test('a Gold welcome outside the standard window waits for the owner in the Chrome queue',async()=>{
 const {d,env}=db();const sent=[];
 const infer=async()=>({text:JSON.stringify({reply:'Анна, вы в закрытом круге Gold.'})});
 const ev={cid:'c1',message_id:null,event_id:'action:gold-1',task:'gold_welcome',handle:'alice'};
 const r=await runGoldWelcome({env,event:ev,token:'t',infer,prepareContext:ctx,fetchImpl:meta(sent),now:EXPIRED});
 assert.equal(r.status,'complete');assert.equal(r.reason,'gold_welcome_queued');assert.equal(sent.length,0);
 const q=JSON.parse(d.prepare("SELECT value FROM crm_sync_state WHERE key='browser_queue:alice'").get().value);
 assert.equal(q.kind,'gold');assert.equal(q.items[0].text,'Анна, вы в закрытом круге Gold.');
 const again=await runGoldWelcome({env,event:ev,token:'t',infer,prepareContext:ctx,fetchImpl:meta(sent),now:Date.parse('2026-11-25T08:05:00Z')});
 assert.equal(again.reason,'gold_welcome_queued');assert.equal(JSON.parse(d.prepare("SELECT value FROM crm_sync_state WHERE key='browser_queue:alice'").get().value).items.length,1);
});

test('a previously selected idea is visible to both payout paths and suppresses automatic instructions',async()=>{
 for(const manual of [false,true]){
  const {d,env}=db();
  d.prepare("INSERT INTO ugc_payouts(id,handle,status,amount_minor,konsol_payment_id,konsol_status,paid_at) VALUES('p1','alice','paid',45300,'k1',?,'2026-11-11T08:05:00Z')").run(manual?'paid_outside':'executed');
  d.prepare("INSERT INTO crm_sync_state VALUES('termo_info:c1','sent',0)").run();
  const sent=[];
  const prior={id:'old',from:{id:'u1',username:'alice'},message:'Я уже выбрала идею 1, заказ оформила.'};
  const infer=async messages=>{
    assert.ok(JSON.parse(messages[1].content).conversation.some(m=>m.text===prior.message));
    return {text:JSON.stringify({reply:'Перевели 453 ₽ по СБП.',send_cards:false})};
  };
  const result=await runPayoutNotice({env,event:{cid:'c1',event_id:'action:x',payout_id:'p1',task:manual?'payout_manual_followup':'payout_paid_notice'},token:'t',infer,prepareContext:ctx,fetchImpl:meta(sent,[prior]),now:NOW});
  assert.equal(result.status,'complete');
  assert.equal(sent.length,manual?0:1);
 }
});

test('a brush-only manual payout uses the internal note even with no product column value',async()=>{
 const {d,env}=db();
 d.prepare("INSERT INTO ugc_payouts(id,handle,status,konsol_status,note) VALUES('p2','alice','paid','paid_outside','SENSITIV 4 щётки')").run();
 const sent=[];
 const infer=async m=>{
   assert.equal(JSON.parse(m[1].content).payout_note,'SENSITIV 4 щётки');
   assert.equal(JSON.parse(m[1].content).product,null);
   return {text:JSON.stringify({send_cards:true,send_termo_info:true})};
 };
 const r=await runPayoutNotice({env,event:{cid:'c1',event_id:'action:p2',task:'payout_manual_followup',payout_id:'p2'},token:'t',infer,prepareContext:ctx,fetchImpl:meta(sent),now:NOW});
 assert.equal(r.status,'complete');assert.equal(sent.length,0);
});

test('confirmed payments without an open reply window stay recorded without claiming a notice',async()=>{
 for(const manual of [false,true]){
  const {d,env}=db();const sent=[];
  d.prepare("INSERT INTO ugc_payouts(id,handle,status,amount_minor,konsol_payment_id,konsol_status,paid_at) VALUES('p1','alice','paid',45300,'k1',?,'2026-11-11T08:05:00Z')").run(manual?'paid_outside':'executed');
  const out=await runPayoutNotice({env,event:{cid:'c1',event_id:'action:p',task:manual?'payout_manual_followup':'payout_paid_notice',payout_id:'p1'},token:'t',infer:async()=>{throw Error('must not infer');},prepareContext:ctx,fetchImpl:meta(sent),now:EXPIRED});
  assert.deepEqual(out,{status:'pending',reason:'notice_outside_window'});
  assert.equal(sent.length,0);assert.deepEqual({...d.prepare('SELECT status, notice_status FROM ugc_payouts').get()},{status:'paid',notice_status:null});
  assert.deepEqual(d.prepare('SELECT * FROM crm_sync_state').all(),[]);
 }
});

test('an owner choice remains recorded and unanswered after the window closes',async()=>{
 const {d,env}=db();const sent=[];
 const choice={cid:'c1',choice:'yes',decision_at:'2026-11-11T12:00:00Z',options:{yes:['Подтвердить']}};
 d.prepare("INSERT INTO crm_sync_state VALUES('ig_hard:q',?,0)").run(JSON.stringify(choice));
 const out=await runOwnerChoice({env,event:{event_id:'action:q',task:'owner_choice',question_id:'q'},token:'t',infer:async()=>{throw Error('must not infer');},prepareContext:ctx,fetchImpl:meta(sent),now:EXPIRED});
 assert.deepEqual(out,{status:'pending',reason:'owner_choice_outside_window'});
 assert.equal(sent.length,0);assert.deepEqual(JSON.parse(d.prepare('SELECT value FROM crm_sync_state').get().value),choice);
});

test('a rejected notice or proactive message never reposts using a human tag',async()=>{
 const {d,env}=db();const sent=[];
 d.prepare("INSERT INTO ugc_payouts(id,handle,status,amount_minor,konsol_payment_id,konsol_status,paid_at) VALUES('p1','alice','paid',45300,'k1','executed','2026-11-11T08:05:00Z')").run();
 const input={env,event:{cid:'c1',event_id:'action:p',task:'payout_paid_notice',payout_id:'p1'},token:'t',infer:async()=>({text:'{"reply":"Перевели 453 ₽.","send_cards":true}'}),prepareContext:ctx,fetchImpl:meta(sent,[],1),now:NOW};
 assert.deepEqual(await runPayoutNotice(input),{status:'pending',reason:'notice_delivery_unknown'});
 assert.deepEqual(await runPayoutNotice(input),{status:'pending',reason:'notice_delivery_unknown_never_replayed'});
 assert.equal(d.prepare('SELECT notice_status FROM ugc_payouts').get().notice_status,null);
 assert.equal(sent.length,1);assert.equal(sent[0].messaging_type,'RESPONSE');assert.ok(!Object.hasOwn(sent[0],'tag'));
 const proactive=[];
 assert.equal(await sendProactive(meta(proactive,[],1),'fixture','u1','Привет'),null);
 assert.equal(proactive.length,1);assert.equal(proactive[0].messaging_type,'RESPONSE');assert.ok(!Object.hasOwn(proactive[0],'tag'));
});

test('a rejected manual follow-up image is not marked sent or repeated',async()=>{
 const {d,env}=db();const sent=[];
 d.prepare("INSERT INTO ugc_payouts(id,handle,status,konsol_status,product) VALUES('p1','alice','paid','paid_outside','TERMO')").run();
 const input={env,event:{cid:'c1',event_id:'action:p',task:'payout_manual_followup',payout_id:'p1'},token:'t',infer:async()=>({text:'{"send_cards":false,"send_termo_info":true}'}),prepareContext:ctx,fetchImpl:meta(sent,[],1),now:NOW};
 assert.deepEqual(await runPayoutNotice(input),{status:'pending',reason:'notice_delivery_unknown'});
 assert.deepEqual(await runPayoutNotice(input),{status:'pending',reason:'notice_delivery_unknown'});
 assert.equal(sent.length,1);assert.equal(d.prepare('SELECT value FROM crm_sync_state').get().value,'unknown');
});

test('an accepted manual follow-up is marked sent only with the exact outgoing Meta receipt and company sender',async()=>{
 for(const receiptFields of [{},{id:'other'},{from:{id:'u1'}}]){
  const {d,env}=db();const sent=[];
  d.prepare("INSERT INTO ugc_payouts(id,handle,status,konsol_status,product) VALUES('p1','alice','paid','paid_outside','TERMO')").run();
  const valid=Object.keys(receiptFields).length===0;
  const input={env,event:{cid:'c1',event_id:'action:p',task:'payout_manual_followup',payout_id:'p1'},token:'t',infer:async()=>({text:'{"send_cards":false,"send_termo_info":true}'}),prepareContext:ctx,fetchImpl:meta(sent,[],0,receiptFields),now:NOW};
  const out=await runPayoutNotice(input);
  assert.equal(out.status,valid?'complete':'pending');assert.equal(out.outgoing_id,valid?'out1':undefined);
  assert.equal(d.prepare('SELECT value FROM crm_sync_state').get().value,valid?'sent':'unknown');
  await runPayoutNotice(input);assert.equal(sent.length,1);
 }
});

test('Owner 07.12: an overlong paid notice gets one shorter retry instead of being dropped',async()=>{
 const {d,env}=db();d.prepare("INSERT INTO ugc_payouts(id,handle,status,amount_minor,konsol_payment_id,konsol_status,paid_at) VALUES('p1','alice','paid',46000,'k1','executed','2026-11-11T08:05:00Z')").run();
 const sent=[];const prompts=[];
 const infer=async m=>{prompts.push(m[0].content);return{text:JSON.stringify({send_cards:false,reply:prompts.length===1?'Перевели 460 ₽. '.repeat(40):'Перевели 460 ₽ по СБП, проверьте, пожалуйста)'})};};
 const r=await runPayoutNotice({env,event:{cid:'c1',message_id:'m2',event_id:'action:x',task:'payout_paid_notice',payout_id:'p1'},token:'t',infer,prepareContext:ctx,fetchImpl:meta(sent),now:NOW});
 assert.equal(r.status,'complete');assert.equal(prompts.length,2);assert.match(prompts[0],/at most 200 characters/);assert.match(prompts[1],/too long/);
 assert.equal(sent[0].message.text,'Перевели 460 ₽ по СБП, проверьте, пожалуйста)');
});
test('Owner 07.12: a notice still overlong after the retry sends nothing',async()=>{
 const {d,env}=db();d.prepare("INSERT INTO ugc_payouts(id,handle,status,amount_minor,konsol_payment_id,konsol_status,paid_at) VALUES('p1','alice','paid',46000,'k1','executed','2026-11-11T08:05:00Z')").run();
 const sent=[];const infer=async()=>({text:JSON.stringify({send_cards:false,reply:'x'.repeat(260)})});
 const r=await runPayoutNotice({env,event:{cid:'c1',message_id:'m2',event_id:'action:x',task:'payout_paid_notice',payout_id:'p1'},token:'t',infer,prepareContext:ctx,fetchImpl:meta(sent),now:NOW});
 assert.equal(r.reason,'notice_reply_invalid');assert.equal(r.detail,'too_long_260');assert.equal(sent.length,0);
});

test('Owner 07.12: a notice of two sentences over 200 characters goes out as two messages',async()=>{
 const {d,env}=db();d.prepare("INSERT INTO ugc_payouts(id,handle,status,amount_minor,konsol_payment_id,konsol_status,paid_at) VALUES('p1','alice','paid',46000,'k1','executed','2026-11-11T08:05:00Z')").run();
 const first='Перевели 460 ₽ по СБП на Т-Банк, проверьте, пожалуйста, поступление. '+'Спасибо, что вы с нами. '.repeat(4);
 const second='Теперь ждём ваш ролик с пастой в деле, пришлите его сюда в Direct, когда будет готов.';
 const sent=[];const infer=async()=>({text:JSON.stringify({send_cards:false,reply:first+second})});
 const r=await runPayoutNotice({env,event:{cid:'c1',message_id:'m2',event_id:'action:x',task:'payout_paid_notice',payout_id:'p1'},token:'t',infer,prepareContext:ctx,fetchImpl:meta(sent),now:NOW});
 assert.equal(r.status,'complete');assert.equal(sent.length,2);
 assert.ok(sent.every(x=>x.message.text.length<=200));assert.equal(sent[1].message.text,second);
});

test('2026-12-25: the approval wording of the intake note never reaches the model; payment is stated as a fact',async()=>{
 assert.equal(noticeNote('Реквизиты проверены по исходной переписке. Ожидает одобрения Владельца.'),'Реквизиты проверены по исходной переписке.');
 assert.equal(noticeNote('SENSITIV 4 щётки'),'SENSITIV 4 щётки');assert.equal(noticeNote(null),null);
 const {d,env}=db();d.prepare("INSERT INTO ugc_payouts(id,handle,status,amount_minor,note,konsol_payment_id,konsol_status,paid_at) VALUES('p1','alice','paid',45300,'Реквизиты проверены. Ожидает одобрения Владельца.','k1','executed','2026-11-11T08:05:00Z')").run();
 const sent=[];let seen,prompt;
 const r=await runPayoutNotice({env,event:{cid:'c1',event_id:'action:p',task:'payout_paid_notice',payout_id:'p1'},token:'t',infer:async m=>{prompt=m[0].content;seen=JSON.parse(m[1].content);return{text:'{"reply":"Перевели 453 ₽.","send_cards":false}'};},prepareContext:ctx,fetchImpl:meta(sent),now:NOW});
 assert.equal(r.status,'complete');assert.equal(seen.payout_status,'paid');assert.doesNotMatch(JSON.stringify(seen),/одобрени/);assert.match(prompt,/we have transferred 453 RUB/);
});

test('2026-12-25: an empty answer gets exactly one more try; a second empty one sends nothing',async()=>{
 for(const [answers,status,posts] of [[['','Перевели 453 ₽.'],'complete',1],[['',''],'pending',0],[['Перевод 453 ₽ ожидает одобрения.','Перевели 453 ₽.'],'complete',1],[['Не могу подготовить ответ.','Не могу подготовить ответ.'],'pending',0]]){
  const {d,env}=db();d.prepare("INSERT INTO ugc_payouts(id,handle,status,amount_minor,konsol_payment_id,konsol_status,paid_at) VALUES('p1','alice','paid',45300,'k1','executed','2026-11-11T08:05:00Z')").run();
  const sent=[];let n=0;
  const r=await runPayoutNotice({env,event:{cid:'c1',event_id:'action:p',task:'payout_paid_notice',payout_id:'p1'},token:'t',infer:async()=>({text:JSON.stringify({reply:answers[n++],send_cards:false})}),prepareContext:ctx,fetchImpl:meta(sent),now:NOW});
  assert.equal(r.status,status);assert.equal(n,2);assert.equal(sent.length,posts);if(!posts)assert.equal(r.detail,answers[1]?'outcome_not_stated':'empty');
 }
});

test('2026-12-25: only a text that states the real outcome counts as a notice',()=>{
 for(const t of ['Перевели вам 1 218 ₽ по СБП.','Мы перевели 1218 рублей','Отправили 1\u00a0218 ₽'])assert.equal(noticeStatesOutcome(t,true,'1218'),true,t);
 assert.equal(noticeStatesOutcome('Перевели 485,50 ₽',true,'485.50'),true);
 for(const t of ['Перевели 218 ₽','Перевели деньги, проверьте','Перевод 1218 ₽ ожидает одобрения','1218'])assert.equal(noticeStatesOutcome(t,true,'1218'),false,t);
 assert.equal(noticeStatesOutcome('Банк отклонил наш перевод. Подскажите другой банк?',false,'485'),true);assert.equal(noticeStatesOutcome('Не могу подготовить ответ.',false,'485'),false);
});
