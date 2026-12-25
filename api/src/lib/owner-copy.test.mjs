import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const require=createRequire(import.meta.url),dir=mkdtempSync(join(tmpdir(),'owner-copy-'));
const {transformSync}=require('esbuild');
writeFileSync(join(dir,'h.mjs'),transformSync(readFileSync(new URL('./owner-copy.ts',import.meta.url),'utf8'),{loader:'ts',format:'esm'}).code);
const {needsOwnerCopy,copyToOwner}=await import(pathToFileURL(join(dir,'h.mjs')));
const base={emailId:'e1',mailbox:'retail@dasexperten.ru',from:'"Паршин Д." <p@tensor.ru>',to:['retail@dasexperten.ru'],subject:'Re: EDI',text:'t',html:'<p>t</p>',messageId:'<m@tensor.ru>',references:'["<a@x>","<b@x>"]'};
const run=async(statuses,m)=>{const old=globalThis.fetch,calls=[];globalThis.fetch=async(u,i)=>{calls.push({key:i.headers['Idempotency-Key'],body:JSON.parse(i.body)});return new Response('{}',{status:statuses[calls.length-1]});};try{return {calls,result:await copyToOwner('k',m)}}finally{globalThis.fetch=old}};
test('кому копия нужна',()=>{
 assert.equal(needsOwnerCopy(base),true);
 assert.equal(needsOwnerCopy({...base,mailbox:'retail+h2ovsl@dasexperten.ru'}),true);
 assert.equal(needsOwnerCopy({...base,cc:['A <DasExperten@gmail.com>']}),false);
 assert.equal(needsOwnerCopy({...base,from:'Денис <retail@dasexperten.ru>'}),false);
 assert.equal(needsOwnerCopy({...base,mailbox:'yeva@olympia-yerevan.com'}),false);
});
test('копия несёт отправителя, ветку и файл',async()=>{
 const {calls,result}=await run([200],{...base,attachments:[{filename:'a.pdf',mimeType:'application/pdf',content:new Uint8Array([1,2,3]).buffer}]});
 assert.equal(result,'sent');const b=calls[0].body;
 assert.deepEqual(b.to,['dasexperten@gmail.com']);assert.equal(b.reply_to,'p@tensor.ru');assert.match(b.from,/^"Паршин Д\. \(retail@\)" <retail@dasexperten\.ru>$/);
 assert.equal(b.headers.References,'<a@x> <b@x> <m@tensor.ru>');assert.equal(b.attachments[0].content,'AQID');assert.equal(calls[0].key,'owner-copy-e1');
});
test('отказ из-за файлов — уходит копия без них; временный сбой — повтор',async()=>{
 const a=[{filename:'a',content:new ArrayBuffer(1)}];
 const {calls,result}=await run([422,200],{...base,attachments:a});assert.equal(result,'sent_without_files');assert.equal(calls[1].body.attachments,undefined);assert.match(calls[1].body.text,/лежат в ERP/);
 assert.equal((await run([422],base)).result,'rejected');
 await assert.rejects(run([503],base),/unavailable/);
});
