import test from 'node:test';
import assert from 'node:assert/strict';
import { buttonState, openOrders, lastRunLine, plural } from './button.mjs';

const now = new Date('2026-12-02T12:00:00Z');
const ago = (h) => new Date(now.getTime() - h * 3600_000).toISOString();
const empty = { ready: { count: 0 }, held: { count: 0 } };
const done = [
  { category: 'already_documented', status: 'Completed' },
  { category: 'not_eligible', status: 'Cancelled' },
  { category: 'not_eligible', status: 'Package Returned' },
];

test('unlit only when nothing is ready, held, open or stale: "Всё выставлено"', () => {
  const s = buttonState({ summary: empty, candidates: done, lastLoadAt: ago(2), now });
  assert.equal(s.lit, false);
  assert.equal(s.busy, false);
  assert.equal(s.status, 'Всё выставлено');
  assert.equal(s.label, 'Выпустить счета Вьетнам');
});

test('lit by ready or held orders, with the reason in plain words', () => {
  const s = buttonState({ summary: { ready: { count: 2 }, held: { count: 1 } }, candidates: done, lastLoadAt: ago(1), now });
  assert.equal(s.lit, true);
  assert.deepEqual(s.reasons, ['2 заказа готовы к выставлению', '1 заказ ждёт разбивку суммы']);
});

test('lit by an order still on its way once the last load is a few hours old', () => {
  const open = [...done, { category: 'not_eligible', status: 'To Ship' }, { category: 'not_eligible', status: 'Shipped' }];
  assert.equal(openOrders(open), 2);
  assert.equal(buttonState({ summary: empty, candidates: open, lastLoadAt: ago(1), now }).lit, false);
  const s = buttonState({ summary: empty, candidates: open, lastLoadAt: ago(7), now });
  assert.equal(s.lit, true);
  assert.match(s.status, /2 заказа ещё в пути/);
});

test('lit when the last completed load is older than 24 hours or never happened', () => {
  assert.match(buttonState({ summary: empty, candidates: done, lastLoadAt: ago(25), now }).status, /больше суток/);
  assert.match(buttonState({ summary: empty, candidates: done, lastLoadAt: null, now }).status, /ещё не загружались/);
  assert.equal(buttonState({ summary: empty, candidates: done, lastLoadAt: ago(23), now }).lit, false);
});

test('lit, never silently unlit, when the invoice report cannot be read', () => {
  const s = buttonState({ summary: null, candidates: [], lastLoadAt: ago(1), now });
  assert.equal(s.lit, true);
});

test('while a run is waiting or working the button is busy and says what happens', () => {
  const waiting = buttonState({ summary: { ready: { count: 3 }, held: { count: 0 } }, lastLoadAt: ago(30), now,
    run: { state: 'pending', requested_at: ago(0.05) } });
  assert.equal(waiting.busy, true);
  assert.equal(waiting.lit, false);
  assert.equal(waiting.phase, 'waiting');
  assert.match(buttonState({ summary: empty, now, run: { state: 'pending', requested_at: ago(1) } }).status, /не отвечает/);
  const working = buttonState({ summary: empty, now, run: { state: 'working', started_at: ago(0.2), stage: 'lazada' } });
  assert.equal(working.phase, 'working');
  assert.equal(working.status, 'Читаю заказы Лазады…');
  const issuing = buttonState({ summary: empty, now, run: { state: 'completed', finished_at: ago(0.1) } });
  assert.equal(issuing.phase, 'issuing');
  assert.equal(issuing.busy, true);
});

test('a signed-out portal stops the run and the button asks to sign in, naming the portal', () => {
  const s = buttonState({ summary: empty, lastLoadAt: ago(1), now,
    run: { state: 'blocked', reason: 'login_required', portals: ['shopee'], finished_at: ago(0.1) } });
  assert.equal(s.lit, true);
  assert.equal(s.phase, 'login');
  assert.equal(s.label, 'Войдите в Шопи в браузере Jev');
  const both = buttonState({ summary: empty, now, run: { state: 'blocked', reason: 'login_required', portals: ['shopee', 'lazada'] } });
  assert.equal(both.label, 'Войдите в Шопи и Лазаду в браузере Jev');
});

test('last-run line: issued, tax-accepted, failures and held, Yerevan time', () => {
  const run = { state: 'completed', finished_at: '2026-12-02T10:00:00Z', issue_at: '2026-12-02T10:05:00Z',
    issue: { issued: 5, tax_accepted: 4, failed: 1, held: 2, ready_left: 0 } };
  assert.equal(lastRunLine(run), 'Последний запуск 2 дек 14:05: выставлено 5 счетов, принято налоговой 4, не прошли 1 — нужна проверка, ждут разбивку суммы 2');
  assert.equal(lastRunLine({ ...run, issue: { issued: 0, tax_accepted: 0, failed: 0, held: 0, ready_left: 0 } }),
    'Последний запуск 2 дек 14:05: новых счетов нет');
  const s = buttonState({ summary: empty, candidates: done, lastLoadAt: ago(1), now, run });
  assert.equal(s.lit, false);
  assert.equal(s.phase, 'problem'); // one invoice did not pass
  assert.equal(lastRunLine({ state: 'pending' }), null);
});

test('a run that stopped reporting for 6 hours no longer shows as in progress', () => {
  const s = buttonState({ summary: empty, candidates: done, lastLoadAt: ago(1), now, run: { state: 'working', started_at: ago(7) } });
  assert.equal(s.busy, false);
  assert.equal(s.lit, true);
});

test('Russian plural forms', () => {
  assert.deepEqual([1, 2, 5, 11, 21, 22, 25].map((n) => plural(n, 'a', 'b', 'c')), ['a', 'b', 'c', 'c', 'a', 'b', 'c']);
});

test('a return after the invoice lights the button as a problem, first in the list', () => {
  const summary = { ...empty, ready: { count: 1 }, returned_after_invoice: { count: 2, total_vnd: 198000, orders: [] } };
  const s = buttonState({ summary, candidates: done, lastLoadAt: ago(1), now });
  assert.equal(s.lit, true);
  assert.equal(s.phase, 'problem');
  assert.equal(s.reasons[0], 'Возврат после счёта: 2 счёта нужно исправить');
  const one = buttonState({ summary: { ...empty, returned_after_invoice: { count: 1 } }, candidates: done, lastLoadAt: ago(1), now });
  assert.equal(one.status, 'Возврат после счёта: 1 счёт нужно исправить');
});
