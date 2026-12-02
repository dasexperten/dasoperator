export const NAME = 'erp-order-vn';
export const PREFIX = `${NAME}:`;
export const ABANDONED_AFTER_MS = 6 * 60 * 60 * 1000;

export async function expireAbandonedClaims(db, now) {
  const expiredBefore = new Date(now.getTime() - ABANDONED_AFTER_MS).toISOString();
  const result = await db.prepare(
    `UPDATE crm_sync_state
        SET value=json_set(value,
          '$.state','blocked',
          '$.finished_at',?,
          '$.note','Executor stopped reporting. Reconcile ERP and EasyInvoice before processing affected orders.',
          '$.evidence',json_array('alarm:claim-expired')),
          updated_at=?
      WHERE key LIKE ? AND json_extract(value,'$.state')='working'
        AND json_extract(value,'$.started_at') <= ?`,
  ).bind(now.toISOString(), Math.floor(now.getTime() / 1000), PREFIX + '%', expiredBefore).run();
  return result.meta.changes;
}
export function dayKey(now = new Date()) {
  return PREFIX + new Date(now.getTime() + 4 * 3600000).toISOString().slice(0, 10);
}
export function signal(now = new Date()) {
  return { name: NAME, target: 'tet', finance: 'justina-timber', state: 'pending',
    day: dayKey(now).slice(PREFIX.length), requested_at: now.toISOString() };
}
export function validEvidence(body) {
  return body && typeof body.note === 'string' && body.note.trim().length > 0
    && Array.isArray(body.evidence) && body.evidence.length > 0
    && body.evidence.every(x => typeof x === 'string' && x.trim().length > 0);
}

// Owner button (Owner 2 Dec 2026): "Выпустить счета Вьетнам" on ERP Home queues an
// owner run. It is an alarm like the daily one, with its own key, picked up only
// by the Mac listener next to the signed-in Jev browser (runner.py --owner).
export const OWNER_TAG = ':owner-';
export const KEY_RE = /^erp-order-vn:\d{4}-\d{2}-\d{2}(:owner-\d{13})?$/;
export function ownerKey(now = new Date()) {
  return dayKey(now) + OWNER_TAG + now.getTime();
}
export function ownerSignal(now = new Date(), actor = null) {
  return { ...signal(now), source: 'owner', requested_by: actor };
}
export const isOwnerKey = (key) => typeof key === 'string' && key.includes(OWNER_TAG);
export const PORTALS = ['shopee', 'lazada'];
// A blocked result may say why; login_required stops the run and asks the Owner
// to sign in himself. Nobody ever logs in for him.
export function blockedReason(body) {
  if (!body || body.reason === undefined) return { ok: true, reason: null, portals: [] };
  if (body.reason !== 'login_required') return { ok: false };
  const portals = Array.isArray(body.portals) ? [...new Set(body.portals)] : [];
  if (!portals.length || !portals.every((p) => PORTALS.includes(p))) return { ok: false };
  return { ok: true, reason: 'login_required', portals };
}
export const STAGES = ['shopee', 'lazada', 'finance', 'issuing', 'tax_check'];
// Issuance summary the Mac transport records after a completed owner run.
export function validIssue(issue) {
  if (!issue || typeof issue !== 'object') return false;
  const n = (x) => Number.isSafeInteger(x) && x >= 0;
  return n(issue.issued) && n(issue.tax_accepted) && n(issue.failed) && n(issue.held) && n(issue.ready_left)
    && issue.tax_accepted <= issue.issued;
}
