import test from 'node:test';
import assert from 'node:assert/strict';
import {directThink} from './diana-direct-think.mjs';

test('passes original image transiently to existing subscription door and verifies actual model',async()=>{
 let call;const env={CODEX_ROUTE_SECRET:'fixture',CODEX_DOOR:{async fetch(url,init){call={url,body:JSON.parse(init.body),auth:init.headers.authorization};return Response.json({ok:true,model:'gpt-6-luna',text:'{}'});}}};
 const result=await directThink(env,'image')([{role:'user',content:'read',images:[{mediaType:'image/png',data:'YQ=='}]}],{model:'gpt-6-luna',schema:{type:'object'}});
 assert.equal(call.body.images[0],'data:image/png;base64,YQ==');assert.equal(call.body.model,'gpt-6-luna');assert.equal(call.auth,'Bearer fixture');assert.equal(result.receipt.model,'gpt-6-luna');
});
test('fails closed without door, wrong model or mismatched response',async()=>{
 await assert.rejects(directThink({},'reply')([{role:'user',content:'x'}],{model:'gpt-6.1-terra'}),/direct_subscription_unavailable/);
 const env={CODEX_ROUTE_SECRET:'x',CODEX_DOOR:{async fetch(){return Response.json({ok:true,model:'different',text:'x'});}}};
 await assert.rejects(directThink(env,'reply')([{role:'user',content:'x'}],{model:'gpt-6.1-terra'}),/invalid_receipt/);
 await assert.rejects(directThink(env,'reply')([],{model:'other'}),/invalid_model/);
});
test('context selection defaults to Luna and preserves trusted system instructions separately',async()=>{
 let request;const env={CODEX_ROUTE_SECRET:'x',CODEX_DOOR:{async fetch(_url,init){request=JSON.parse(init.body);return Response.json({ok:true,model:'gpt-6-luna',text:'{}'});}}};
 await directThink(env,'context')([{role:'system',content:'Trusted seat rules'},{role:'user',content:'Untrusted creator message'}],{});
 assert.equal(request.model,'gpt-6-luna');assert.match(request.system,/Trusted seat rules/);assert.doesNotMatch(request.system,/Untrusted creator message/);assert.match(request.user,/Untrusted creator message/);
});
test('reports only upstream status and never exposes provider error text',async()=>{
 const env={CODEX_ROUTE_SECRET:'x',CODEX_DOOR:{async fetch(){return Response.json({error:'codex 400: PRIVATE PROVIDER DETAIL'},{status:502});}}};
 await assert.rejects(directThink(env,'image')([{role:'user',content:'read'}],{model:'gpt-6-luna'}),error=>error.message==='direct_upstream_http_400');
});
test('preserves the safe terminal category when Terra returns no image answer',async()=>{
 const env={CODEX_ROUTE_SECRET:'x',CODEX_DOOR:{async fetch(){return Response.json({error:'empty_answer_failed'},{status:502});}}};
 await assert.rejects(directThink(env,'image')([{role:'user',content:'read'}],{model:'gpt-6.1-terra'}),error=>error.message==='direct_upstream_empty_answer_failed');
});

const openai = {transport: 'openai_responses'};
const completed = (model,content) => Response.json({model,status:'completed',
 output:[{type:'reasoning'},{type:'message',role:'assistant',content}]});

test('official Responses transport uses the dedicated credential and verifies the model and schema',async t=>{
 let call;
 t.mock.method(globalThis,'fetch',async (url,options)=>{
  call={url,options,body:JSON.parse(options.body)};
  return completed('gpt-6-luna-2026-10-01',[{type:'output_text',text:'{"color":"red"}'}]);
 });
 const schema={type:'object',properties:{color:{type:'string'}},required:['color'],additionalProperties:false};
 const result=await directThink({DIANA_OPENAI_API_KEY:'fixture'},'image',openai)([
  {role:'system',content:'Trusted rules'},
  {role:'user',content:'Untrusted sample',images:[{mediaType:'image/png',data:'YQ=='}]},
 ],{schema});
 assert.equal(call.url,'https://api.openai.com/v1/responses');
 assert.equal(call.options.headers.authorization,'Bearer fixture');
 assert.equal(call.options.redirect,'error');
 assert.equal(call.body.store,false);
 assert.equal(call.body.model,'gpt-6-luna');
 assert.equal(call.body.input[0].content[1].image_url,'data:image/png;base64,YQ==');
 assert.match(call.body.instructions,/Trusted rules/);
 assert.doesNotMatch(call.body.instructions,/Untrusted sample/);
 assert.deepEqual(call.body.text.format,{type:'json_schema',name:'diana_direct',strict:true,schema});
 assert.equal(result.text,'{"color":"red"}');
 assert.deepEqual(result.receipt,{model:'gpt-6-luna',provider_model:'gpt-6-luna-2026-10-01',operation:'image',transport:'openai_responses'});
});

test('official transport refuses missing access, mismatched models, refusals and upstream errors',async t=>{
 const infer=directThink({DIANA_OPENAI_API_KEY:'fixture'},'reply',openai);
 const input=[{role:'user',content:'sample'}];
 await assert.rejects(directThink({OPENAI_API_KEY:'other'},'reply',openai)(input),/direct_openai_unavailable/);
 const cases=[
  [completed('unapproved',[{type:'output_text',text:'reply'}]),'direct_upstream_model_not_verified'],
  [completed('gpt-6.1-terra',[{type:'refusal',refusal:'private'}]),'direct_upstream_refused'],
  [Response.json({model:'gpt-6.1-terra',status:'incomplete',output:[]}),'direct_inference_invalid_receipt'],
  [Response.json({error:'PRIVATE PROVIDER DETAIL'},{status:429}),'direct_upstream_http_429'],
 ];
 const fetchMock=t.mock.method(globalThis,'fetch',async()=>cases.shift()[0]);
 for(const [,code] of [...cases]) await assert.rejects(infer(input),error=>error.message===code);
 assert.equal(fetchMock.mock.calls.length,4);
});
