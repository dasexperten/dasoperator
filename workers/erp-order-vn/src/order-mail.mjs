// New-order signal for the ERP Home button (Owner 2 Dec 2026): there is no
// Shopee/Lazada API, so the marketplaces' own seller notifications are the
// signal. They arrive in dasexperten@gmail.com (the Gmail the ERP already reads
// through emailer-bridge, as erp-modulbank-mail does):
//   Shopee  info@mail.shopee.vn      "Nhanh chóng gửi đơn hàng #<id>!"     paid new order
//   Shopee  info@mail.shopee.vn      "Người mua … đã hủy đơn hàng #<id>"   cancelled
//   Lazada  noreply@support.lazada.vn "New Order just arrived", body "Order Number: <id>"
// Read only: letters are never archived, labelled or answered.
// No delivered/completed notification was found in that mailbox (2 Dec 2026);
// status changes keep coming from the order load (not-final statuses fallback).

export const STATE_KEY = 'vn-order-mail';
export const QUERY = 'from:(info@mail.shopee.vn OR noreply@support.lazada.vn) '
  + '(subject:"gửi đơn hàng" OR subject:"hủy đơn hàng" OR subject:"New Order just arrived") newer_than:30d';
export const KEEP_DAYS = 45;
// Older than this, the mail check is not trusted to say "no new orders".
export const MAIL_STALE_MS = 3 * 3600_000;

const SHOPEE_ID = /#([0-9A-Z]{14})\b/;
export function parseNotice({ subject = '', body = '' } = {}) {
  const s = String(subject);
  if (/gửi đơn hàng/i.test(s)) {
    const m = SHOPEE_ID.exec(s) ?? SHOPEE_ID.exec(String(body));
    return m ? { marketplace: 'shopee', order_id: m[1], kind: 'new' } : null;
  }
  if (/hủy đơn hàng/i.test(s)) {
    const m = SHOPEE_ID.exec(s) ?? SHOPEE_ID.exec(String(body));
    return m ? { marketplace: 'shopee', order_id: m[1], kind: 'cancelled' } : null;
  }
  if (/New Order just arrived/i.test(s)) {
    const m = /Order Number:\s*(\d{12,20})/.exec(String(body)) ?? /tradeOrderId=(\d{12,20})/.exec(String(body));
    return m ? { marketplace: 'lazada', order_id: m[1], kind: 'new' } : null;
  }
  return null;
}

// Merge freshly read letters into the stored state; drop entries past KEEP_DAYS.
export function mergeNotices(state, read, now = new Date()) {
  const notices = { ...(state?.notices ?? {}) };
  for (const [threadId, n] of Object.entries(read)) notices[threadId] = n;
  const floor = now.getTime() - KEEP_DAYS * 86400_000;
  for (const [k, n] of Object.entries(notices)) if (Date.parse(n.at ?? '') < floor) delete notices[k];
  return { checked_at: now.toISOString(), notices };
}

// Orders announced by mail that are not loaded into the ERP yet.
// loaded: Set of "marketplace:order_id" already in vn_marketplace_orders.
export function unloadedOrders(state, loaded) {
  const all = Object.values(state?.notices ?? {});
  const cancelled = new Set(all.filter((n) => n.kind === 'cancelled').map((n) => `${n.marketplace}:${n.order_id}`));
  const out = new Map();
  for (const n of all) {
    const key = `${n.marketplace}:${n.order_id}`;
    if (n.kind !== 'new' || cancelled.has(key) || loaded.has(key)) continue;
    out.set(key, n.marketplace);
  }
  const by = { shopee: 0, lazada: 0 };
  for (const m of out.values()) by[m] = (by[m] ?? 0) + 1;
  return { count: out.size, shopee: by.shopee, lazada: by.lazada, keys: [...out.keys()] };
}
