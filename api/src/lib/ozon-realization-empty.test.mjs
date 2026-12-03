import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const require=createRequire(import.meta.url),dir=mkdtempSync(join(tmpdir(),'ozon-empty-'));
require('esbuild').buildSync({entryPoints:[fileURLToPath(new URL('./marketplace-pull.ts',import.meta.url))],bundle:true,platform:'node',format:'esm',outfile:join(dir,'pull.mjs')});
const {tickMarketplacePull}=await import(pathToFileURL(join(dir,'pull.mjs')));
test.after(()=>rmSync(dir,{recursive:true,force:true}));
function env(status,staging,catalog){
  const task={id:'empty-fixture',marketplace:'ozon',status,task_type:'realization',period_from:'2026-11-01',period_to:'2026-11-30'};
  const writes=[];
  return {writes,env:{OZON_CLIENT_ID:'x',OZON_API_KEY:'y',DB:{prepare(sql){let args=[];return {bind(...a){args=a;return this;},
    async first(){if(sql.includes('SELECT * FROM marketplace_pull_tasks'))return task;if(sql.includes('SELECT id FROM operations'))return {id:'op_ozn_261130_monthly'};return null;},
    async all(){if(sql.includes('FROM ozon_realization_staging'))return {results:staging};if(sql.includes('SELECT id FROM products'))return {results:catalog};throw new Error(sql);},
    async run(){writes.push({sql,args});}};},async batch(s){for(const x of s)await x.run();}}}};
}
const destructive=w=>/DELETE FROM (line_items|marketplace_pnl_lines)|UPDATE operations|INSERT INTO operations|status='fetched'/.test(w.sql);
test('empty Ozon response fails loudly and writes nothing to the month',async()=>{
  const f=env('pending',[],[]);
  const orig=globalThis.fetch;globalThis.fetch=async()=>new Response(JSON.stringify({result:{header:{},rows:[]}}),{status:200});
  try{await assert.rejects(tickMarketplacePull(f.env),/empty report/);}finally{globalThis.fetch=orig;}
  assert.equal(f.writes.filter(destructive).length,0);
  assert.ok(f.writes.some(w=>w.args[0]==='error'&&String(w.args[1]).startsWith('empty_realization_report')));
});
test('build with no catalog lines refuses to overwrite an existing month',async()=>{
  const f=env('fetched',[{offer_id:'unknown',qty:1,dc_total:5}],[]);
  await assert.rejects(tickMarketplacePull(f.env),/no lines to build/);
  assert.equal(f.writes.filter(destructive).length,0);
});
