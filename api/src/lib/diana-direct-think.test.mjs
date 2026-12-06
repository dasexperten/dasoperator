import test from 'node:test';
import assert from 'node:assert/strict';
import {directThink} from './diana-direct-think.mjs';

test('the native binding receives original text, image and schema, with Luna for image and context',async()=>{
 const messages=[{role:'system',content:'Trusted instructions'},{role:'user',content:'name the color',images:[{mediaType:'image/png',data:'YQ=='}]}];
 const schema={type:'object',properties:{color:{type:'string'}},required:['color'],additionalProperties:false};
 const operations=[];
 const env={DIANA_NATIVE_CODEX_ACTIVE:'enabled',DIANA_NATIVE_CODEX:{async fetch(url,init){
  assert.equal(url,'https://subscription.internal/infer');
  const {requestId,operation,model,messages:input,schema:outputSchema}=JSON.parse(init.body);
  assert.deepEqual(input,messages);assert.deepEqual(outputSchema,schema);
  assert.equal(model,'gpt-6-luna');operations.push(operation);
  return Response.json({text:'{"color":"red"}',receipt:{transport:'codex-native',auth:'subscription',model,operation,requestId}});
 }}};
 for(const operation of ['image','context'])assert.equal((await directThink(env,operation)(messages,{schema})).text,'{"color":"red"}');
 assert.deepEqual(operations,['image','context']);
});

test('a missing or failing native binding never calls the old model door',async()=>{
 const previousDoor={CODEX_ROUTE_SECRET:'fixture',CODEX_DOOR:{async fetch(){assert.fail('old model door called');}}};
 const messages=[{role:'user',content:'fixture'}];
 await assert.rejects(directThink(previousDoor,'reply')(messages),/direct_subscription_unavailable/);
 const env={...previousDoor,DIANA_NATIVE_CODEX_ACTIVE:'enabled',DIANA_NATIVE_CODEX:{async fetch(_url,init){
  assert.equal(JSON.parse(init.body).model,'gpt-6.1-terra');
  return Response.json({error:'private provider detail'},{status:503});
 }}};
 await assert.rejects(directThink(env,'reply')(messages),error=>error.message==='subscription_runner_http_503');
});

test('only the explicit synthetic probe can use an inactive native binding',async()=>{
 let calls=0;
 const messages=[{role:'user',content:'fictional fixture'}];
 const env={DIANA_NATIVE_CODEX:{async fetch(){calls++;return new Response(null,{status:503});}}};
 await assert.rejects(directThink(env,'reply')(messages),/direct_subscription_unavailable/);
 assert.equal(calls,0);
 await assert.rejects(directThink(env,'reply',{probeNative:true})(messages),/subscription_runner_http_503/);
 await assert.rejects(directThink({},'reply',{probeNative:true})(messages),/direct_subscription_unavailable/);
 assert.equal(calls,1);
});
