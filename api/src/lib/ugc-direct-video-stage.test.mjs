import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';

// Owner 2026-11-29: the ERP verified her video from Direct but left her at «paid» for a week.
const POSTED_STAGE=readFileSync(new URL('./ugc-direct-content.ts',import.meta.url),'utf8').match(/POSTED_STAGE = "([^"]+)"/)[1];
const BACKFILL=readFileSync(new URL('../../../db/migrations/0166_ugc_direct_video_posted_backfill.sql',import.meta.url),'utf8');
function db(){const d=new DatabaseSync(':memory:');d.exec(`CREATE TABLE ugc_creators(id TEXT PRIMARY KEY,lifecycle_stage TEXT,updated_at INTEGER,archived_at INTEGER);
 CREATE TABLE ugc_content(id TEXT PRIMARY KEY,creator_id TEXT,product_status TEXT,link_status TEXT);
 CREATE TABLE crm_sync_state(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER);
 INSERT INTO ugc_creators VALUES('paid','paid',0,NULL),('creation','creation',0,NULL),('gold','gold',0,NULL),('manual','paid',0,NULL),('novideo','paid',0,NULL),('old','paid',0,1);
 INSERT INTO ugc_content VALUES('ugcc_dv_1','paid','identified','active'),('ugcc_dv_2','creation','identified','active'),('ugcc_dv_3','gold','identified','active'),('ugcc_dv_4','manual','identified','active'),('ugcc_dm_5','novideo','queued',NULL),('ugcc_dv_6','old','identified','active');
 INSERT INTO crm_sync_state VALUES('manual_stage:manual','{"from":"ordered","to":"paid","by":"Aram","at":1}',1);`);return d;}
const stage=(d,id)=>d.prepare('SELECT lifecycle_stage s FROM ugc_creators WHERE id=?').get(id).s;

test('a verified Direct video moves a pre-posted creator to posted, never over gold or a manual stage',()=>{
 const d=db();for(const id of ['paid','creation','gold','manual'])d.prepare(POSTED_STAGE).run(id,5);
 assert.equal(stage(d,'paid'),'posted');assert.equal(stage(d,'creation'),'posted');assert.equal(stage(d,'gold'),'gold');assert.equal(stage(d,'manual'),'paid');
});
test('backfill repairs only creators with a verified Direct video',()=>{
 const d=db();d.exec(BACKFILL);
 assert.deepEqual(['paid','creation','gold','manual','novideo','old'].map(x=>stage(d,x)),['posted','posted','gold','paid','paid','paid']);
});
