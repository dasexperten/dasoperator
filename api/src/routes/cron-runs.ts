// =============================================================================
// /api/cron-runs — the erp-* timer workers' run log (table erp_cron_runs)
//   GET /       — last run per worker + failures in the last 24 h + the 50 newest runs
//   GET /guard  — Viktor's ERP guard: expected vs actual timer runs per worker
// =============================================================================

import { Hono } from 'hono';
import type { Env } from '../types';
import { validateSession } from '../lib/auth';
import { expectedFires } from '../lib/cron-expect';
// @ts-expect-error plain JS module
import { directSubscriptionConfigured } from '../lib/diana-direct-think.mjs';
import SCHEDULES from '../generated/erp-schedules.json';
import BORN from '../generated/erp-born.json';
import BUSINESS_SCHEDULES from '../../../scripts/erp-clock/schedules.json';
import RETIRED from '../../../scripts/erp-retired.json';
import { REPORT_KEY, runPromotionMonitor } from '../../../workers/_promozon/monitor';

const route = new Hono<{ Bindings: Env }>();

// Authenticated ERP read-back of the actual report, coverage and Telegram receipt.
route.get('/online-daily', async (c) => {
  const date = c.req.query('date') || new Date(Date.now() + 4 * 3600000).toISOString().slice(0,10);
  const parsedDate = new Date(date + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0,10) !== date)
    return c.json({ success: false, error: 'valid_date_required' }, 400);
  const row = await c.env.DB.prepare('SELECT value FROM crm_sync_state WHERE key=?').bind(`online-daily:${date}`).first<{ value: string }>();
  if (!row) return c.json({ success: false, error: 'report_not_found' }, 404);
  const report = JSON.parse(row.value);
  // The report quotes company mail. The gate over /api only observes, so this door checks the session itself.
  const token = /^Bearer\s+(.+)$/i.exec(c.req.header('Authorization') ?? '')?.[1]?.trim();
  if (token && await validateSession(c.env.DB, token)) return c.json({ success: true, result: report });
  return c.json({ success: true, result: { state: report.state, complete: report.complete, message_id: report.message_id,
    evidence: { coverage: report.evidence?.coverage ?? [] }, login_required_for: 'text, mail' } });
});

route.get('/promozon', async (c) => {
  try {
    if (c.req.query('refresh') === '1') return c.json({ success: true, result: await runPromotionMonitor(c.env) });
    const row = await c.env.DB.prepare('SELECT value FROM crm_sync_state WHERE key=?').bind(REPORT_KEY).first<{ value: string }>();
    return c.json({ success: true, result: row ? JSON.parse(row.value) : { snapshot_at: null, rows: [], sales_available: false, timezone: 'Asia/Yerevan' } });
  } catch (e) {
    return c.json({ success: false, errors: [{ message: e instanceof Error ? e.message : 'Promotion monitor unavailable' }] }, 503);
  }
});

route.get('/', async (c) => {
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const [latest, fails, recent] = await Promise.all([
    c.env.DB.prepare(
      `SELECT r.* FROM erp_cron_runs r
         JOIN (SELECT worker, MAX(id) AS mid FROM erp_cron_runs GROUP BY worker) m ON r.id = m.mid
        ORDER BY r.worker`,
    ).all(),
    c.env.DB.prepare(
      `SELECT worker, SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END) AS ok_24h,
              SUM(CASE WHEN ok = 0 AND finished_at IS NOT NULL THEN 1 ELSE 0 END) AS failed_24h
         FROM erp_cron_runs WHERE started_at >= ? GROUP BY worker`,
    ).bind(since).all(),
    c.env.DB.prepare('SELECT * FROM erp_cron_runs ORDER BY id DESC LIMIT 50').all(),
  ]);
  return c.json({
    success: true,
    // Owner 2026-11-08: remove the two retired jobs from the active screen;
    // historical receipts remain stored in erp_cron_runs.
    result: { workers: latest.results.filter((r: any) => !RETIRED.includes(r.worker)),
      last_24h: fails.results.filter((r: any) => !RETIRED.includes(r.worker)),
      recent: recent.results.filter((r: any) => !RETIRED.includes(r.worker)) },
  });
});

// Viktor Palich is the ERP guard (Owner 2026-09-18). For each erp-* worker over the window:
// timer fires expected (from its wrangler.toml, api/src/generated/erp-schedules.json)
// against runs logged. A worker born inside the window (api/src/generated/erp-born.json) is
// judged from its birth. A run that skipped for a missing key is not a success.
type Verdict = 'green' | 'yellow' | 'red' | 'quiet';
// Match the notifier's not-due/held-lease exclusions; this route additionally
// distinguishes unfinished receipts and generic running/skipped transport ticks.
const idleReceipt = (note: string | null) => /:\s*(?:not due|taken by another run|running)\b/i.test(note ?? '');
const skippedReceipt = (note: string | null) => /^SKIPPED\b/i.test(note ?? '');
const businessGate = (worker: string) => (BUSINESS_SCHEDULES as Record<string, { gate?: string }>)[worker]?.gate;
const businessDue = (worker: string, time: Date) => businessGate(worker) !== 'first_wednesday'
  || (time.getUTCDay() === 3 && time.getUTCDate() <= 7);

route.get('/guard', async (c) => {
  const hours = Math.min(Math.max(Number(c.req.query('hours') ?? 24), 1), 168);
  const to = new Date(Date.now() - 20 * 60_000); // runs need time to finish
  const from = new Date(to.getTime() - hours * 3600_000);
  const [{ results }, directReplies] = await Promise.all([c.env.DB.prepare(
    `SELECT worker, cron, started_at, finished_at, ok, dry_run, note, error FROM erp_cron_runs
      WHERE started_at >= ? ORDER BY id`,
  ).bind(new Date(from.getTime() - 7 * 86400_000).toISOString()).all<{
    worker: string; cron: string; started_at: string; finished_at: string | null; ok: number; dry_run: number; note: string | null; error: string | null;
  }>(), c.env.DB.prepare(
    `SELECT COUNT(*) AS failed
       FROM crm_sync_state alarm
       JOIN crm_sync_state outcome ON outcome.key = 'diana_direct_event:' ||
         json_extract(CASE WHEN json_valid(alarm.value) THEN alarm.value ELSE '{}' END, '$.event_id')
      WHERE alarm.key LIKE 'diana_round_alarm:%'
        AND json_extract(CASE WHEN json_valid(outcome.value) THEN outcome.value ELSE '{}' END, '$.reason') = 'direct_execution_failed'`,
  ).first<{ failed: number }>().catch(() => null)]);
  const born = BORN as Record<string, string>;
  const seen = new Set<string>();
  const lastOk = new Map<string, string>();
  for (const r of results) {
    seen.add(r.worker);
    if (r.ok && r.finished_at && !r.dry_run && !skippedReceipt(r.note) && !idleReceipt(r.note)) lastOk.set(r.worker, r.started_at);
  }

  const directReady = directSubscriptionConfigured(c.env);
  const workers = Object.entries(SCHEDULES as Record<string, string[]>).map(([worker, crons]) => {
    const birth = born[worker] ? Date.parse(born[worker]!) : from.getTime();
    const start = new Date(Math.max(from.getTime(), birth));
    const slots = crons.flatMap((cr) => expectedFires(cr, start, to));
    const transport_expected = slots.length;
    const expected = slots.filter((time) => businessDue(worker, time)).length;
    const rows = results.filter((r) => r.worker === worker && r.cron !== 'manual' && r.started_at >= start.toISOString() && r.started_at < to.toISOString());
    const ran = rows.length;
    const successful = rows.filter((r) => r.ok && r.finished_at && !r.dry_run);
    const journal_ok = successful.length;
    const skipped = successful.filter((r) => skippedReceipt(r.note)).length;
    const idle = successful.filter((r) => !skippedReceipt(r.note) && idleReceipt(r.note)).length;
    const ok = journal_ok - skipped; // Includes healthy adaptive idle transport.
    const work_ok = ok - idle; // Only real completed work can establish recovery.
    const dry = rows.filter((r) => r.dry_run).length;
    const failed = rows.filter((r) => !r.ok && r.finished_at).length;
    const transport_missed = Math.max(0, transport_expected - ran);
    const missed = Math.max(0, expected - (businessGate(worker) ? work_ok + failed + dry : ran));
    let lastError = [...rows].reverse().find((r) => !r.ok && r.finished_at)?.error ?? null;
    const lastFail = [...rows].reverse().find((r) => !r.ok && r.finished_at)?.started_at ?? '';
    // A failure followed by a later good run (a manual one counts) is a recovery, not an open fault.
    let recovered = failed > 0 && (lastOk.get(worker) ?? '') > lastFail;
    let verdict: Verdict = 'green';
    if (!seen.has(worker)) verdict = expected > 0 ? 'red' : 'quiet';
    else if (recovered && missed <= Math.max(1, Math.floor(expected * 0.05))) verdict = 'yellow';
    else if (failed > 0 || (expected > 0 && (businessGate(worker) ? work_ok : ok) === 0 && dry === 0)) verdict = 'red';
    else if (skipped > 0 && ok === 0) verdict = 'red';
    else if (missed > Math.max(1, Math.floor(expected * 0.05))) verdict = 'red';
    else if (dry > 0 || missed > 0 || skipped > 0) verdict = 'yellow';
    else if (expected === 0) verdict = 'quiet';
    if (worker === 'erp-ugc-direct' && (!directReady || !directReplies || directReplies.failed > 0)) {
      verdict = 'red';
      recovered = false;
      lastError = !directReady ? 'Подписочный Codex для ответов в Instagram не подключён' : directReplies
        ? `Ошибка обработки входящих Instagram в диалогах: ${directReplies.failed}`
        : 'Не удалось проверить ошибки обработки входящих Instagram';
    }
    return { worker, crons, expected, transport_expected, ran, ok, journal_ok, work_ok, idle, failed, dry, skipped, missed, transport_missed, recovered, last_ok: lastOk.get(worker) ?? null, last_error: lastError, verdict };
  });
  // Owner 10.12.2026: Dieter's reel queue (red frames → 7 platforms + Drive originals) was locked 12 days
  // and this instrument never showed it. A stop flag, or waiting reels with no start for 48 h, is red.
  const dieter = await c.env.DB.prepare(
    `SELECT (SELECT value FROM crm_sync_state WHERE key='dieter_cloud_mode') mode,
            (SELECT COUNT(*) FROM crm_sync_state WHERE key IN ('dieter_cloud_runtime_stop','dieter_cloud_preflight_blocked')) stopped,
            (SELECT COUNT(*) FROM ugc_reel_jobs WHERE status='queued' AND attempts<3) waiting,
            (SELECT MAX(started_at) FROM ugc_reel_jobs) last_start,
            (SELECT MAX(updated_at) FROM crm_sync_state WHERE key LIKE 'dieter_upload_completion:%') last_done`,
  ).first<{ mode: string | null; stopped: number; waiting: number; last_start: string | null; last_done: number | null }>().catch(() => null);
  if (dieter) {
    const stale = dieter.waiting > 0 && (!dieter.last_start || Date.parse(dieter.last_start) < Date.now() - 48 * 3600_000);
    const red = dieter.mode !== 'enabled' || dieter.stopped > 0 || stale;
    const last_error = !red ? null : dieter.stopped > 0 ? `Очередь Дитера остановлена, ждут роликов: ${dieter.waiting}`
      : dieter.mode !== 'enabled' ? 'Облачная загрузка Дитера выключена' : `Ролики ждут, а Дитер не начинал больше 48 часов: ${dieter.waiting}`;
    workers.push({ worker: 'erp-ugc-diter', crons: [], expected: 0, transport_expected: 0, ran: 0, ok: 0, journal_ok: 0, work_ok: 0, idle: 0,
      failed: red ? 1 : 0, dry: 0, skipped: 0, missed: 0, transport_missed: 0, recovered: false,
      last_ok: dieter.last_done ? new Date(dieter.last_done < 1e12 ? dieter.last_done * 1000 : dieter.last_done).toISOString() : null, last_error, verdict: red ? 'red' : 'green' });
  }
  const count = (v: Verdict) => workers.filter((w) => w.verdict === v).length;
  return c.json({
    success: true,
    result: {
      window: { from: from.toISOString(), to: to.toISOString(), hours },
      totals: { workers: workers.length, green: count('green'), yellow: count('yellow'), red: count('red'), quiet: count('quiet') },
      workers,
    },
  });
});

export default route;
