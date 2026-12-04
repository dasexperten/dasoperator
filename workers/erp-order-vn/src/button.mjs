// State of the ERP Home button "Выпустить счета Вьетнам" (Owner 2 Dec 2026).
// Pure: no I/O, so the lit/unlit rule is tested on its own. Text is for the
// Owner: Russian, plain words, numbers as digits, no codes.

export const LOAD_STALE_MS = 24 * 3600_000;
// An order still on its way is a reason to look again only once the last load
// is this old; right after a pass it would keep the button lit for nothing.
export const OPEN_RECHECK_MS = 6 * 3600_000;
// Nobody picked the request up: the Mac with the Jev browser is off or asleep.
export const PICKUP_WARN_MS = 10 * 60_000;
// The order pass finished but the issuing summary never came back.
export const ISSUE_WAIT_MS = 30 * 60_000;
// Same limit as the worker's abandoned-claim expiry.
export const WORKING_STALE_MS = 6 * 3600_000;

const CLOSED = /cancel|return|refund|fail|lost/i;
const PORTAL_NAME = { shopee: 'Шопи', lazada: 'Лазаду' };
const STAGE_TEXT = {
  shopee: 'Читаю заказы Шопи…',
  lazada: 'Читаю заказы Лазады…',
  finance: 'Записываю суммы заказов…',
  issuing: 'Выставляю счета…',
  tax_check: 'Жду ответа налоговой…',
};

// Orders loaded in a status that is neither final-eligible nor closed
// (To Ship, Shipped, Ready to ship…): they may have been delivered since.
export function openOrders(candidates = []) {
  return candidates.filter(
    (c) => c.category === 'not_eligible' && c.status && !CLOSED.test(c.status),
  ).length;
}

export function plural(n, one, few, many) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b === 1) return one;
  if (b >= 2 && b <= 4) return few;
  return many;
}
const orders = (n) => `${n} ${plural(n, 'заказ', 'заказа', 'заказов')}`;
const invoices = (n) => `${n} ${plural(n, 'счёт', 'счёта', 'счетов')}`;

export function yerevanTime(iso) {
  const t = Date.parse(iso ?? '');
  if (!Number.isFinite(t)) return null;
  const d = new Date(t + 4 * 3600_000);
  const months = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${hh}:${mm}`;
}

function loginText(portals = []) {
  const names = portals.map((p) => PORTAL_NAME[p]).filter(Boolean);
  return `Войдите в ${names.length ? names.join(' и ') : 'Шопи/Лазаду'} в браузере Jev`;
}

// Last finished owner run in one line.
export function lastRunLine(run) {
  if (!run || !['completed', 'blocked'].includes(run.state)) return null;
  const when = yerevanTime(run.issue_at ?? run.finished_at) ?? '';
  const head = `Последний запуск ${when}`.trim();
  if (run.state === 'blocked') {
    if (run.reason === 'login_required') return `${head}: остановлен, нужен вход в браузере Jev`;
    return `${head}: остановлен, счета не выставлены`;
  }
  const issue = run.issue;
  if (!issue) return `${head}: заказы загружены`;
  const parts = [issue.issued ? `выставлено ${invoices(issue.issued)}` : 'новых счетов нет'];
  if (issue.issued) parts.push(`принято налоговой ${issue.tax_accepted}`);
  if (issue.failed) parts.push(`не прошли ${issue.failed} — нужна проверка`);
  if (issue.held) parts.push(`ждут разбивку суммы ${issue.held}`);
  return `${head}: ${parts.join(', ')}`;
}

/**
 * @param {{summary?: any, candidates?: any[], lastLoadAt?: string|null, run?: any, now?: Date}} input
 * phase: idle | waiting | working | issuing | login | problem
 */
export function newOrdersText(mail) {
  if (!mail?.count) return null;
  const parts = [mail.shopee ? `Шопи ${mail.shopee}` : null, mail.lazada ? `Лазада ${mail.lazada}` : null].filter(Boolean);
  return `Новых заказов: ${mail.count} — ${parts.join(', ')}`;
}

export function buttonState({ summary = null, candidates = [], lastLoadAt = null, run = null, mail = null, now = new Date() }) {
  const t = now.getTime();
  const last = lastRunLine(run);
  const since = (iso) => t - (Date.parse(iso ?? '') || 0);

  if (run?.state === 'pending') {
    const late = since(run.requested_at) > PICKUP_WARN_MS;
    return { lit: false, busy: true, phase: 'waiting', label: 'Запрос отправлен',
      status: late ? 'Компьютер с браузером Jev не отвечает. Проверьте, что он включён.'
        : 'Ждём компьютер с браузером Jev…', reasons: [], last };
  }
  const stuck = run?.state === 'working' && since(run.started_at) > WORKING_STALE_MS;
  if (run?.state === 'working' && !stuck)
    return { lit: false, busy: true, phase: 'working', label: 'Идёт выставление',
      status: STAGE_TEXT[run.stage] ?? 'Читаю заказы Шопи и Лазады…', reasons: [], last };
  if (run?.state === 'completed' && !run.issue && since(run.finished_at) < ISSUE_WAIT_MS)
    return { lit: false, busy: true, phase: 'issuing', label: 'Идёт выставление',
      status: STAGE_TEXT[run.stage] ?? STAGE_TEXT.issuing, reasons: [], last };

  const reasons = [];
  if (run?.state === 'blocked' && run.reason === 'login_required') {
    const text = loginText(run.portals);
    return { lit: true, busy: false, phase: 'login', label: text,
      status: `${text}, затем нажмите кнопку ещё раз`, reasons: [text], last };
  }
  // Main signal: orders the marketplaces announced by mail that are not loaded yet.
  const fresh = newOrdersText(mail);
  if (fresh) reasons.push(fresh);
  const ready = summary?.ready?.count ?? 0;
  const held = summary?.held?.count ?? 0;
  if (ready) reasons.push(`${orders(ready)} ${plural(ready, 'готов', 'готовы', 'готовы')} к выставлению`);
  if (held) reasons.push(`${orders(held)} ${plural(held, 'ждёт', 'ждут', 'ждут')} разбивку суммы`);
  // A returned or cancelled order whose invoice is already issued: the
  // invoice must be corrected (finance confirms each one). Shown first.
  const returned = summary?.returned_after_invoice?.count ?? 0;
  if (returned)
    reasons.unshift(`Возврат после счёта: ${invoices(returned)} нужно исправить`);
  const loadAge = lastLoadAt ? since(lastLoadAt) : Infinity;
  const open = openOrders(candidates);
  if (open && loadAge > OPEN_RECHECK_MS)
    reasons.push(`${orders(open)} ещё в пути — ${plural(open, 'мог', 'могли', 'могли')} завершиться`);
  if (!lastLoadAt) reasons.push('Заказы ещё не загружались');
  else if (loadAge > LOAD_STALE_MS) reasons.push('Заказы не загружались больше суток');
  if (!summary) reasons.push('Нет связи со счетами — проверьте ещё раз');
  if (stuck) reasons.push('Прошлый запуск не закончился — нажмите ещё раз');
  const problem = stuck || run?.state === 'blocked'
    || (run?.state === 'completed' && !run.issue)
    || (run?.issue?.failed ?? 0) > 0
    || returned > 0;
  if (reasons.length)
    return { lit: true, busy: false, phase: problem ? 'problem' : 'idle', label: 'Выпустить счета Вьетнам',
      status: reasons.join(' · '), reasons, last };
  return { lit: false, busy: false, phase: problem ? 'problem' : 'idle', label: 'Выпустить счета Вьетнам',
    status: 'Всё выставлено', reasons: [], last };
}
