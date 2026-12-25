import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {DatabaseSync} from 'node:sqlite';
// This query chooses whom to delete: the fast form must choose exactly the same bloggers as the old one.
test('2026-12-25: the one-pass sender list selects the same silent bloggers as a scan per blogger',()=>{
 const sql=readFileSync(new URL('./ugc-silent-purge.ts',import.meta.url),'utf8').match(/prepare\(`([\s\S]*?)`\)\.bind\(cutoff/)[1];
 const old=sql.replace(/AND \(p\.normalized_handle IS NULL OR[\s\S]*?m\.direction = 'in'\)\)/,"AND NOT EXISTS (SELECT 1 FROM ugc_ig_messages m WHERE m.direction = 'in' AND LOWER(COALESCE(m.from_username, '')) = LOWER(p.normalized_handle))");
 assert.notEqual(old,sql);
 const d=new DatabaseSync(':memory:');d.exec(`CREATE TABLE ugc_creators(id,lifecycle_stage,created_at);CREATE TABLE ugc_creator_platforms(creator_id,platform,normalized_handle);CREATE TABLE ugc_ig_messages(direction,from_username);
  CREATE TABLE ugc_payouts(creator_id);CREATE TABLE ugc_source_records(creator_id);CREATE TABLE ugc_content(creator_id);CREATE TABLE ugc_collaborations(creator_id,status);`);
 const handles=['anna','Mixed','quiet','',null,'ours_only','paid','новая'];
 handles.forEach((h,i)=>{d.prepare('INSERT INTO ugc_creators VALUES(?,?,1)').run('c'+i,i%2?'silent':null);d.prepare("INSERT INTO ugc_creator_platforms VALUES(?,'instagram',?)").run('c'+i,h);});
 d.prepare("INSERT INTO ugc_payouts VALUES('c6')").run();
 const pick=q=>d.prepare(q).all(5,200).map(r=>r.id).sort();
 assert.deepEqual(pick(sql),pick(old));assert.equal(pick(sql).length,7);
 for(const [dir,u] of [['out','ours_only'],['in','ANNA'],['in','mixed'],['in',null]]){d.prepare('INSERT INTO ugc_ig_messages VALUES(?,?)').run(dir,u);assert.deepEqual(pick(sql),pick(old));}
 assert.deepEqual(pick(sql),['c2','c4','c5','c7']);
});
