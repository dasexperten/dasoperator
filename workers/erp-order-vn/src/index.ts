import { erpWorker, type BaseEnv } from '../../_shared/run';
import { STATE_KEY, QUERY, parseNotice, mergeNotices } from './order-mail.mjs';
import { NAME, PREFIX, KEY_RE, STAGES, blockedReason, dayKey, isOwnerKey, expireAbandonedClaims, signal, validEvidence, validIssue } from './alarm.mjs';

interface Env extends BaseEnv { EMAILER?: Fetcher }
const DAILY_CRON = '0 15 * * *';

async function bridge(env: Env, body: unknown, ms = 60_000): Promise<any> {
  const r = await env.EMAILER!.fetch('https://emailer/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(ms),
  });
  if (!r.ok) throw new Error(`gmail bridge HTTP ${r.status}`);
  return r.json();
}

// Hourly: read Shopee/Lazada seller notifications (read only) for the ERP Home button.
async function scanOrderMail(env: Env, dry: boolean) {
  if (!env.EMAILER) return { rows: 0, note: 'mail · no gmail bridge binding' };
  const stored = await env.DB.prepare('SELECT value FROM crm_sync_state WHERE key=?').bind(STATE_KEY).first<{ value: string }>();
  const state = stored ? JSON.parse(stored.value) : null;
  const found = await bridge(env, { action: 'find', query: QUERY, max_results: 50, skip_attachments: true }, 120_000);
  const read: Record<string, unknown> = {};
  let skipped = 0;
  for (const t of (found?.threads ?? []) as any[]) {
    const threadId = String(t.thread_id || t.id || '');
    if (!threadId || state?.notices?.[threadId]) continue;
    const thr = await bridge(env, { action: 'get_thread', thread_id: threadId, skip_attachments: true });
    for (const m of (thr?.messages ?? []) as any[]) {
      const notice = parseNotice({ subject: m.subject || thr.subject || t.subject || '', body: m.body_plain || m.body || m.plain || '' });
      if (!notice) { skipped++; continue; }
      const at = new Date(m.date || m.received_at || thr.last_message_date || Date.now());
      read[threadId] = { ...notice, at: isNaN(at.getTime()) ? new Date().toISOString() : at.toISOString() };
    }
  }
  if (dry) return { rows: 0, note: `dry · mail new=${Object.keys(read).length} unreadable=${skipped}` };
  const next = mergeNotices(state, read);
  await env.DB.prepare('INSERT INTO crm_sync_state (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
    .bind(STATE_KEY, JSON.stringify(next), Math.floor(Date.now() / 1000)).run();
  return { rows: Object.keys(read).length, note: `mail · new letters=${Object.keys(read).length} kept=${Object.keys(next.notices).length} unreadable=${skipped}` };
}

const timer = erpWorker<Env>(NAME, async (env, dry, cron, context) => {
  if (cron !== DAILY_CRON) return scanOrderMail(env, dry);
  if (dry) return { note: 'dry · alarm not queued' };
  const expired = await expireAbandonedClaims(env.DB, new Date());
  const now = new Date(context.scheduledTime ?? Date.now());
  const row = signal(now);
  const result = await env.DB.prepare(`INSERT OR IGNORE INTO crm_sync_state (key,value,updated_at) VALUES (?,?,?)`)
    .bind(dayKey(now), JSON.stringify(row), Math.floor(Date.now()/1000)).run();
  return { rows: result.meta.changes, note: `Tet wakeup queued · abandoned claims closed=${expired}` };
});
const reply = (data: unknown, status = 200) => Response.json(data, {status, headers:{'Cache-Control':'no-store'}});
export default {
  scheduled: timer.scheduled,
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/alarm')) return timer.fetch(request, env, ctx);
    const given = (request.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const secret = env.ERP_RUN_SECRET ?? '';
    let diff = given.length ^ secret.length;
    for (let i=0;i<secret.length;i++) diff |= secret.charCodeAt(i) ^ (given.charCodeAt(i)||0);
    if (!secret || diff) return reply({ok:false,error:'unauthorized'},401);
    if (request.method === 'GET' && url.pathname === '/alarm') {
      const rows = await env.DB.prepare(`SELECT key,value FROM crm_sync_state WHERE key LIKE ? ORDER BY key`).bind(PREFIX+'%').all<{key:string;value:string}>();
      const signals = rows.results.map(r=>({key:r.key,...JSON.parse(r.value)}));
      return reply({ok:true,name:NAME,target:'tet',finance:'justina-timber',schedule:'22:00 Asia/Ho_Chi_Minh (19:00 Asia/Yerevan)',signals});
    }
    const body = await request.json().catch(()=>null) as any;
    if (!body || typeof body.key !== 'string' || !KEY_RE.test(body.key)) return reply({ok:false,error:'exact_day_key_required'},422);
    const stored = await env.DB.prepare('SELECT value FROM crm_sync_state WHERE key=?').bind(body.key).first<{value:string}>();
    if (!stored) return reply({ok:false,error:'not_found'},404);
    const row = JSON.parse(stored.value);
    if (request.method === 'POST' && url.pathname === '/alarm/claim') {
      if (row.state !== 'pending') return reply({ok:false,error:'already_claimed'},409);
      // An Owner press belongs to the Mac listener beside the Jev browser only.
      if (isOwnerKey(body.key) !== (body.listener === 'owner')) return reply({ok:false,error:'wrong_listener'},409);
      const claim = crypto.randomUUID();
      const next = {...row,state:'working',claim,started_at:new Date().toISOString()};
      const result = await env.DB.prepare(`UPDATE crm_sync_state SET value=?,updated_at=? WHERE key=? AND value=?
        AND NOT EXISTS (SELECT 1 FROM crm_sync_state WHERE key LIKE ? AND json_extract(value,'$.state')='working')`)
        .bind(JSON.stringify(next),Math.floor(Date.now()/1000),body.key,stored.value,PREFIX+'%').run();
      return result.meta.changes ? reply({ok:true,key:body.key,claim,assignment:next}) : reply({ok:false,error:'busy_or_changed'},409);
    }
    if (request.method === 'POST' && url.pathname === '/alarm/result') {
      if (row.state !== 'working' || row.claim !== body.claim) return reply({ok:false,error:'claim_mismatch'},409);
      if (!['completed','blocked'].includes(body.state) || !validEvidence(body)) return reply({ok:false,error:'state_note_and_evidence_required'},422);
      const why = blockedReason(body);
      if (!why.ok || (why.reason && body.state !== 'blocked')) return reply({ok:false,error:'reason_login_required_with_portals_only'},422);
      const next = {...row,state:body.state,note:body.note,evidence:body.evidence,finished_at:new Date().toISOString(),
        ...(why.reason ? {reason:why.reason,portals:why.portals} : {})};
      const result=await env.DB.prepare('UPDATE crm_sync_state SET value=?,updated_at=? WHERE key=? AND value=?')
        .bind(JSON.stringify(next),Math.floor(Date.now()/1000),body.key,stored.value).run();
      return reply({ok:Boolean(result.meta.changes),state:next.state},result.meta.changes?200:409);
    }
    // Progress shown on the ERP Home button while the pass runs.
    if (request.method === 'POST' && url.pathname === '/alarm/progress') {
      if (row.state !== 'working' && !(row.state === 'completed' && !row.issue)) return reply({ok:false,error:'not_running'},409);
      if (row.claim !== body.claim) return reply({ok:false,error:'claim_mismatch'},409);
      if (!STAGES.includes(body.stage)) return reply({ok:false,error:'unknown_stage'},422);
      const next = {...row,stage:body.stage,stage_at:new Date().toISOString()};
      const result = await env.DB.prepare('UPDATE crm_sync_state SET value=?,updated_at=? WHERE key=? AND value=?')
        .bind(JSON.stringify(next),Math.floor(Date.now()/1000),body.key,stored.value).run();
      return reply({ok:Boolean(result.meta.changes),stage:body.stage},result.meta.changes?200:409);
    }
    // Issuing summary of a completed pass, written once by the same claim.
    if (request.method === 'POST' && url.pathname === '/alarm/issued') {
      if (row.state !== 'completed' || row.claim !== body.claim) return reply({ok:false,error:'claim_mismatch'},409);
      if (row.issue) return reply({ok:false,error:'already_recorded'},409);
      if (!validIssue(body.issue)) return reply({ok:false,error:'issue_summary_required'},422);
      const i = body.issue;
      const issue = {issued:i.issued,tax_accepted:i.tax_accepted,failed:i.failed,held:i.held,ready_left:i.ready_left,
        keys:Array.isArray(i.keys)?i.keys.filter((x:unknown)=>typeof x==='string').slice(0,100):[],
        problems:Array.isArray(i.problems)?i.problems.filter((x:unknown)=>typeof x==='string').slice(0,50):[]};
      const next = {...row,issue,issue_at:new Date().toISOString()};
      const result = await env.DB.prepare('UPDATE crm_sync_state SET value=?,updated_at=? WHERE key=? AND value=?')
        .bind(JSON.stringify(next),Math.floor(Date.now()/1000),body.key,stored.value).run();
      return reply({ok:Boolean(result.meta.changes)},result.meta.changes?200:409);
    }
    return reply({ok:false,error:'not_found'},404);
  }
};
