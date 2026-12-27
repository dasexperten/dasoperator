import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
let build;const require=createRequire(import.meta.url);try{({build}=require('esbuild'));}catch{({build}=createRequire(new URL('../../../workers/package.json',import.meta.url))('esbuild'));}
const dir=mkdtempSync(join(tmpdir(),'llm-vision-')),outfile=join(dir,'llm.mjs');
await build({entryPoints:[fileURLToPath(new URL('./llm.ts',import.meta.url))],outfile,bundle:true,platform:'node',format:'esm'});
const {callVision,callPro}=await import(pathToFileURL(outfile));rmSync(dir,{recursive:true});
const messages=[{role:'system',content:'Read the screenshot.'},{role:'user',content:'Basket',images:[{mediaType:'image/png',data:'fixture',label:'Screenshot at time'}]}];
async function fakeFetch(fn,run){const orig=globalThis.fetch;globalThis.fetch=fn;try{return await run();}finally{globalThis.fetch=orig;}}
const runner=reply=>{const calls=[];return {calls,fetch:async(_url,init)=>{const body=JSON.parse(init.body);calls.push(body);return reply(body);}};};
test('the Claude runner receives the images themselves rather than attachment placeholders',async()=>{
 const r=runner(b=>Response.json({text:'Read',receipt:{transport:'claude-code-native',auth:'subscription',model:'claude-sonnet-5-6',requestId:b.requestId,operation:b.operation}}));
 assert.equal((await callVision(messages,{env:{DIANA_CLAUDE:r}})).text,'Read');
 assert.deepEqual(r.calls[0].messages[1].images,messages[1].images);
});
test('fallback preserves the actual image on a vision-capable model',async()=>{
 const r=runner(()=>Response.json({error:'native_subscription_limit'},{status:503})),urls=[];
 await fakeFetch(async(url,init)=>{urls.push(url);const b=JSON.parse(init.body);assert.match(b.model,/claude-sonnet/);assert.equal(b.messages[1].content.at(-1).image_url.url,'data:image/png;base64,fixture');return Response.json({choices:[{message:{content:'Read'}}]});},async()=>{assert.equal((await callVision(messages,{env:{DIANA_CLAUDE:r,OPENROUTER_ERP:'test'}})).provider,'openrouter');});
 assert.equal(r.calls.length,1);assert.equal(urls.length,1);assert.match(urls[0],/openrouter.ai/);
});
test('images cannot silently fall through to a text-only provider',async()=>{
 await assert.rejects(callPro(messages,{env:{DEEPSEEK_API_KEY:'test'}}),/callVision/);
 await assert.rejects(callVision(messages,{env:{DEEPSEEK_API_KEY:'test'}}),/No vision/);
});
