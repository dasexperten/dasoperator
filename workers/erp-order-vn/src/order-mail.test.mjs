import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNotice, mergeNotices, unloadedOrders, QUERY } from './order-mail.mjs';
import { buttonState, newOrdersText } from './button.mjs';

test('Shopee new-order and cancellation letters give the order number only, never the buyer', () => {
  assert.deepEqual(parseNotice({ subject: 'Nhanh chóng gửi đơn hàng #261202SEMP8Q0C!' }), { marketplace: 'shopee', order_id: '261202SEMP8Q0C', kind: 'new' });
  const c = parseNotice({ subject: 'Người mua vt2019 đã hủy đơn hàng #261129JB5DBAJC' });
  assert.deepEqual(c, { marketplace: 'shopee', order_id: '261129JB5DBAJC', kind: 'cancelled' });
  assert.ok(!JSON.stringify(c).includes('vt2019'));
});

test('Lazada "New Order just arrived" gives the order number from the body', () => {
  const body = 'New Order just arrived Dear DasExperten, You received a new order in Seller Center. Order Number: 530649215601006 Order Item List: Das Experten Detox Toothpaste 70 ml';
  assert.deepEqual(parseNotice({ subject: 'New Order just arrived', body }), { marketplace: 'lazada', order_id: '530649215601006', kind: 'new' });
  assert.equal(parseNotice({ subject: 'New Order just arrived', body: 'no number' }), null);
});

test('fee invoices and announcements are not orders', () => {
  assert.equal(parseNotice({ subject: '[Lazada VN] Hoá đơn điện tử 1K26TSE 1675291' }), null);
  assert.equal(parseNotice({ subject: '[SHOPEE] Thông báo kết quả đăng ký Shopee Mall' }), null);
  assert.match(QUERY, /info@mail\.shopee\.vn/);
  assert.match(QUERY, /noreply@support\.lazada\.vn/);
});

test('an announced order not yet loaded lights the button: «Новых заказов: 3 — Шопи 2, Лазада 1»', () => {
  const now = new Date('2026-12-02T12:00:00Z');
  const state = mergeNotices(null, {
    t1: { marketplace: 'shopee', order_id: '261202SEMP8Q0C', kind: 'new', at: '2026-12-02T01:38:51Z' },
    t2: { marketplace: 'shopee', order_id: '261202T5MVTWTN', kind: 'new', at: '2026-12-02T03:00:00Z' },
    t3: { marketplace: 'shopee', order_id: '261129KC6DBEYR', kind: 'new', at: '2026-11-29T03:00:00Z' },
    t4: { marketplace: 'shopee', order_id: '261129KC6DBEYR', kind: 'cancelled', at: '2026-11-29T04:00:00Z' },
    t5: { marketplace: 'shopee', order_id: '261102793JTHUJ', kind: 'new', at: '2026-11-02T03:00:00Z' },
    t6: { marketplace: 'lazada', order_id: '530649215601006', kind: 'new', at: '2026-11-11T14:33:39Z' },
    t7: { marketplace: 'lazada', order_id: '539999999999999', kind: 'new', at: '2026-12-01T14:33:39Z' },
  }, now);
  const loaded = new Set(['shopee:261102793JTHUJ', 'lazada:530649215601006']);
  const u = unloadedOrders(state, loaded);
  assert.deepEqual([u.count, u.shopee, u.lazada], [3, 2, 1]); // cancelled and loaded ones do not count
  assert.equal(newOrdersText(u), 'Новых заказов: 3 — Шопи 2, Лазада 1');
  const s = buttonState({ summary: { ready: { count: 0 }, held: { count: 0 } }, lastLoadAt: '2026-12-02T11:00:00Z', mail: u, now });
  assert.equal(s.lit, true);
  assert.equal(s.reasons[0], 'Новых заказов: 3 — Шопи 2, Лазада 1');
  // Once loaded, the same letters no longer light it.
  const all = new Set([...loaded, ...u.keys]);
  const after = buttonState({ summary: { ready: { count: 0 }, held: { count: 0 } }, lastLoadAt: '2026-12-02T11:00:00Z', mail: unloadedOrders(state, all), now });
  assert.equal(after.lit, false);
  assert.equal(after.status, 'Всё выставлено');
});

test('letters older than 45 days are dropped from the kept state', () => {
  const s = mergeNotices({ notices: { old: { marketplace: 'shopee', order_id: 'X', kind: 'new', at: '2026-09-01T00:00:00Z' } } }, {}, new Date('2026-12-02T00:00:00Z'));
  assert.deepEqual(s.notices, {});
});
