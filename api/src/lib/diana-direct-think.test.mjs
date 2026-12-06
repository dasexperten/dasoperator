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

test('the private native binding receives original input and only its matching subscription receipt is accepted',async()=>{
 const messages=[{role:'user',content:'name the color',images:[{mediaType:'image/png',data:'YQ=='}]}];
 const schema={type:'object',properties:{color:{type:'string'}},required:['color'],additionalProperties:false};
 const env={DIANA_NATIVE_CODEX_ACTIVE:'enabled',DIANA_NATIVE_CODEX:{async fetch(url,init){
  assert.equal(url,'https://subscription.internal/infer');
  const {requestId,operation,model,messages:input,schema:outputSchema}=JSON.parse(init.body);
  assert.deepEqual(input,messages);assert.deepEqual(outputSchema,schema);
  assert.equal(operation,'image');assert.equal(model,'gpt-6-luna');
  return Response.json({text:'{"color":"red"}',receipt:{transport:'codex-native',auth:'subscription',model,operation,requestId}});
 }}};
 const result=await directThink(env,'image')(messages,{schema});
 assert.equal(result.text,'{"color":"red"}');
});

test('native unavailability never repeats a creator request through the other door',async()=>{
 let calls=0;
 const env={CODEX_ROUTE_SECRET:'fixture',CODEX_DOOR:{async fetch(){calls++;}},DIANA_NATIVE_CODEX_ACTIVE:'enabled',DIANA_NATIVE_CODEX:{async fetch(){return new Response(null,{status:503});}}};
 await assert.rejects(directThink(env,'reply')([{role:'user',content:'fixture'}]),/subscription_runner_http_503/);
 assert.equal(calls,0);
});

test('a deployed private binding can be probed explicitly before normal Direct is switched',async()=>{
 const messages=[{role:'user',content:'fixture'}];
 const env={CODEX_ROUTE_SECRET:'fixture',CODEX_DOOR:{async fetch(){return Response.json({ok:true,model:'gpt-6.1-terra',text:'old'});}},DIANA_NATIVE_CODEX:{async fetch(){return new Response(null,{status:503});}}};
 assert.equal((await directThink(env,'reply')(messages)).text,'old');
 await assert.rejects(directThink(env,'reply',{probeNative:true})(messages),/subscription_runner_http_503/);
 await assert.rejects(directThink({},'reply',{probeNative:true})(messages),/direct_subscription_unavailable/);
});
