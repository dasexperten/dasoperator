import test from 'node:test';
import assert from 'node:assert/strict';
import {directThink} from './diana-direct-think.mjs';

const receiptFor=(body,over={})=>{const {requestId,operation}=JSON.parse(body);return {transport:'claude-code-native',auth:'subscription',model:'claude-sonnet-5-5',operation,requestId,...over};};

test('the Claude binding receives original text, image and schema for every operation',async()=>{
 const messages=[{role:'system',content:'Trusted instructions'},{role:'user',content:'name the color',images:[{mediaType:'image/png',data:'YQ=='}]}];
 const schema={type:'object',properties:{color:{type:'string'}},required:['color'],additionalProperties:false};
 const operations=[];
 const env={DIANA_CLAUDE_ACTIVE:'enabled',DIANA_CLAUDE:{async fetch(url,init){
  assert.equal(url,'https://subscription.internal/infer');
  const {operation,messages:input,schema:outputSchema,model}=JSON.parse(init.body);
  assert.deepEqual(input,messages);assert.deepEqual(outputSchema,schema);assert.equal(model,undefined);operations.push(operation);
  return Response.json({text:'{"color":"red"}',receipt:receiptFor(init.body)});
 }}};
 for(const operation of ['image','context','reply'])assert.equal((await directThink(env,operation)(messages,{schema})).text,'{"color":"red"}');
 assert.deepEqual(operations,['image','context','reply']);
});

test('a failing or non-subscription Claude runner is refused; the old Codex runner is never called',async()=>{
 const old={DIANA_NATIVE_CODEX_ACTIVE:'enabled',DIANA_NATIVE_CODEX:{async fetch(){assert.fail('old Codex runner called');}}};
 const messages=[{role:'user',content:'fixture'}];
 await assert.rejects(directThink(old,'reply')(messages),/direct_subscription_unavailable/);
 const failing={...old,DIANA_CLAUDE_ACTIVE:'enabled',DIANA_CLAUDE:{async fetch(){return Response.json({error:'native_subscription_limit'},{status:503});}}};
 await assert.rejects(directThink(failing,'reply')(messages),error=>error.message==='subscription_runner_http_503:native_subscription_limit');
 for(const over of [{auth:'api'},{transport:'codex-native'},{model:'claude-opus-5-5'},{requestId:'other'}]){
  const env={DIANA_CLAUDE_ACTIVE:'enabled',DIANA_CLAUDE:{async fetch(_u,init){return Response.json({text:'ok',receipt:receiptFor(init.body,over)});}}};
  await assert.rejects(directThink(env,'reply')(messages),/invalid_subscription_receipt/);
 }
});

test('the ChatGPT subscription door answers first, with the image and the verified model',async()=>{
 const calls=[];
 const env={CODEX_ROUTE_SECRET:'fixture',CODEX_DOOR:{async fetch(url,init){
  calls.push({url,init});const body=JSON.parse(init.body);
  return Response.json({ok:true,text:'```json\n{"color":"red"}\n```',model:body.model});
 }},DIANA_CLAUDE_ACTIVE:'enabled',DIANA_CLAUDE:{async fetch(){assert.fail('Claude called while the door works');}}};
 const schema={type:'object',properties:{color:{type:'string'}},required:['color'],additionalProperties:false};
 const out=await directThink(env,'image')([{role:'system',content:'S'},{role:'user',content:'u',images:[{mediaType:'image/png',data:'YQ=='}]}],{schema});
 assert.equal(out.text,'{"color":"red"}');
 assert.deepEqual(out.receipt,{transport:'organization_subscription',auth:'subscription',model:'gpt-6-luna',operation:'image'});
 assert.equal(calls[0].url,'https://organizacia.internal/api/codex/run');
 assert.equal(calls[0].init.headers.authorization,'Bearer fixture');
 assert.deepEqual(JSON.parse(calls[0].init.body).images,['data:image/png;base64,YQ==']);
});

test('a failing door falls back to the Claude runner; without it the door error stands',async()=>{
 const messages=[{role:'user',content:'fixture'}];
 const door={CODEX_ROUTE_SECRET:'fixture',CODEX_DOOR:{async fetch(){return new Response('down',{status:502});}}};
 await assert.rejects(directThink(door,'reply')(messages),/chatgpt_door_http_502/);
 const wrongModel={CODEX_ROUTE_SECRET:'fixture',CODEX_DOOR:{async fetch(){return Response.json({ok:true,text:'x',model:'gpt-5'});}}};
 await assert.rejects(directThink(wrongModel,'reply')(messages),/chatgpt_door_invalid_receipt/);
 const env={...door,DIANA_CLAUDE_ACTIVE:'enabled',DIANA_CLAUDE:{async fetch(_u,init){return Response.json({text:'ok',receipt:receiptFor(init.body)});}}};
 const out=await directThink(env,'reply')(messages);
 assert.equal(out.receipt.transport,'claude-code-native');
});

test('only the explicit synthetic probe can use an inactive Claude binding',async()=>{
 let calls=0;
 const messages=[{role:'user',content:'fictional fixture'}];
 const env={DIANA_CLAUDE:{async fetch(){calls++;return new Response(null,{status:503});}}};
 await assert.rejects(directThink(env,'reply')(messages),/direct_subscription_unavailable/);
 assert.equal(calls,0);
 await assert.rejects(directThink(env,'reply',{probeNative:true})(messages),/subscription_runner_http_503/);
 await assert.rejects(directThink({},'reply',{probeNative:true})(messages),/direct_subscription_unavailable/);
 assert.equal(calls,1);
});
