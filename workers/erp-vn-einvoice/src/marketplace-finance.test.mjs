// Per-order finance breakdown -> invoice amount (Justina 2026-12-02): merchandise
// minus SHOP-funded discounts; platform vouchers, coins, shipping, fees never deducted.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "vn-finance-"));
const out = await build({
  entryPoints: [new URL("./marketplace-bridge.ts", import.meta.url).pathname],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
writeFileSync(join(dir, "bridge.mjs"), out.outputFiles[0].text);
const bridge = await import(join(dir, "bridge.mjs"));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
  throw new Error("network forbidden in finance tests");
};
test.after(() => {
  globalThis.fetch = originalFetch;
  rmSync(dir, { recursive: true, force: true });
});

const migration = (n) =>
  readFileSync(new URL(`../../../db/migrations/${n}`, import.meta.url), "utf8");

const cfgEnv = {
  ERP_RUN_SECRET: "s",
  VN_BRIDGE_UNIT: "Tuýp",
  VN_BRIDGE_VAT_RATE: "8",
  VN_BRIDGE_VAT_EVIDENCE_REF: "test finance ref",
  VN_BRIDGE_PAYMENT_METHOD: "TM/CK",
  VN_BRIDGE_DEFAULT_BUYER: JSON.stringify({
    kind: "consumer",
    name: "Bán cho người tiêu dùng",
    address: "",
    evidence_ref: "rule",
    address_waiver_ref: "waiver",
  }),
};

function world() {
  const sql = new DatabaseSync(":memory:");
  for (const m of [
    "0095_vn_einvoice.sql",
    "0142_vn_einvoice_manual.sql",
    "0168_vn_marketplace_orders.sql",
    "0170_vn_marketplace_order_finance.sql",
  ])
    sql.exec(migration(m));
  sql.exec(`INSERT INTO vn_marketplace_shops VALUES ('shopee','s1','shop','ref'),('lazada','l1','shop','ref')`);
  const ins = sql.prepare(`INSERT INTO vn_marketplace_orders
    (marketplace, shop_id, order_id, created_at, status, total_amount, items_json, source_ref)
    VALUES (?,?,?,?,?,?,?,?)`);
  const one = JSON.stringify([{ name: "Toothpaste", sku: "DE203", quantity: 1 }]);
  const three = JSON.stringify([
    { name: "A", sku: "DE201", quantity: 1 },
    { name: "B", sku: "DE202", quantity: 2 },
    { name: "C", sku: "DE203", quantity: 1 },
  ]);
  ins.run("shopee", "s1", "SHOPV", 1762300000, "Completed", 69301, one, "shopee src");
  ins.run("shopee", "s1", "PLATV", 1762300001, "Completed", 69301, one, "shopee src");
  ins.run("lazada", "l1", "MULTI", 1762300002, "Delivered", 300000, three, "lazada src");
  ins.run("shopee", "s1", "NOROW", 1762300003, "Completed", 99000, one, "shopee src");
  ins.run("shopee", "s1", "NOROWMULTI", 1762300004, "Completed", 300000, three, "shopee src");
  ins.run("lazada", "l1", "530124445322445", 1761400000, "Confirmed", 298000, one, "lazada src");
  ins.run("shopee", "s1", "ISSUED", 1762000000, "Completed", 99000, one, "shopee src");
  sql.prepare(`INSERT INTO vn_einvoice_documents
    (id, source, source_event_id, source_order_id, action, ikey, state, invoice_no,
     request_r2_key, created_at, updated_at, workflow, normalized_order_json)
    VALUES ('doc2','manual_shopee','manual:shopee:ISSUED','ISSUED',
     'issue','swh-shopee-ISSUED','issued','2','k',1,1,'manual',?)`).run(
    JSON.stringify({ channel: "shopee", source_order_id: "ISSUED" }),
  );
  const DB = {
    prepare(q) {
      let args = [];
      const st = {
        bind(...a) { args = a; return st; },
        async all() { return { results: sql.prepare(q).all(...args) }; },
        async first() { return sql.prepare(q).get(...args) ?? null; },
        async run() {
          const r = sql.prepare(q).run(...args);
          return { success: true, meta: { changes: Number(r.changes) } };
        },
      };
      return st;
    },
  };
  return { sql, env: { DB, ...cfgEnv } };
}

const row = (o) => ({
  marketplace: "shopee",
  order_id: "SHOPV",
  merchandise_gross: 99000,
  seller_discount: 0,
  platform_discount: 0,
  buyer_shipping: 0,
  shipping_rebate: 0,
  fees: 0,
  payout: null,
  items: [{ sku: "DE203", name: "Toothpaste", quantity: 1, unit_price_original: 99000 }],
  source_ref: "Shopee Order Details + My Income, read 2026-12-02",
  read_by: "erp-order-vn",
  read_at: "2026-12-02T15:00:00Z",
  ...o,
});
const post = (env, rows, auth = "Bearer s") =>
  bridge.bridgeRoutes(
    new Request("https://x/bridge/marketplace/finance", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ rows }),
    }),
    env,
  );
const byId = (r) => Object.fromEntries(r.candidates.map((c) => [c.order_id, c]));

test("single item with shop voucher: invoice = merchandise minus seller-funded discount", async () => {
  const w = world();
  const r = await (await post(w.env, [row({
    seller_discount: 10000, platform_discount: 19699, buyer_shipping: 16500, shipping_rebate: 16500, fees: 12000, payout: 77000,
    seller_funded_evidence: "Shop voucher 10K (Voucher của Shop)",
  })])).json();
  assert.deepEqual(r.outcomes, [{ index: 0, key: "shopee:SHOPV", accepted: true, status: "inserted" }]);
  const c = byId(await bridge.candidateReport(w.env)).SHOPV;
  assert.equal(c.category, "ready", JSON.stringify(c.reasons));
  assert.equal(c.amount_source, "finance");
  assert.equal(c.order.total_gross, 89000);
  assert.equal(c.order.items[0].gross_amount, 89000);
  assert.equal(c.order.shipping_gross, 0);
  assert.match(c.order.source_evidence_ref, /^marketplace-bridge; .*finance Shopee Order Details.*seller-funded 10000 VND \(Shop voucher 10K/);
});

test("platform voucher, coins, shipping and fees are not deducted", async () => {
  const w = world();
  await post(w.env, [row({ order_id: "PLATV", platform_discount: 29699, buyer_shipping: 30000, shipping_rebate: 30000, fees: 15000 })]);
  const c = byId(await bridge.candidateReport(w.env)).PLATV;
  assert.equal(c.category, "ready");
  assert.equal(c.order.total_gross, 99000); // not the 69301 the buyer paid
  assert.equal(c.total_amount, 69301);
});

test("multi-item: seller discount allocated by line gross, remainder on the last line", async () => {
  const w = world();
  const items = [
    { sku: "DE201", name: "A", quantity: 1, unit_price_original: 100000 },
    { sku: "DE202", name: "B", quantity: 2, unit_price_original: 50000 },
    { sku: "DE203", name: "C", quantity: 1, unit_price_original: 100000 },
  ];
  const r = await (await post(w.env, [row({ marketplace: "lazada", order_id: "MULTI", items, merchandise_gross: 300000, seller_discount: 10000 })])).json();
  assert.equal(r.accepted, 1, JSON.stringify(r));
  const c = byId(await bridge.candidateReport(w.env)).MULTI;
  assert.equal(c.category, "ready", JSON.stringify(c.reasons));
  assert.deepEqual(c.order.items.map((x) => [x.sku, x.quantity, x.gross_amount]), [
    ["DE201", 1, 96667],
    ["DE202", 2, 96667],
    ["DE203", 1, 96666],
  ]);
  assert.equal(c.order.total_gross, 290000);
});

test("an order without a finance row stays held; with VOUCHER_FREE the old path still works", async () => {
  const w = world();
  const c = byId(await bridge.candidateReport(w.env));
  assert.deepEqual(c.NOROW.reasons, ["voucher_shipping_evidence"]);
  assert.deepEqual(c.NOROWMULTI.reasons, ["per_item_gross_multi_item"]);
  const vf = { ...w.env, VN_BRIDGE_VOUCHER_FREE: JSON.stringify({ "shopee:NOROW": "evidence" }) };
  const again = byId(await bridge.candidateReport(vf)).NOROW;
  assert.equal(again.category, "ready");
  assert.equal(again.amount_source, "voucher_free");
  assert.equal(again.order.total_gross, 99000);
});

test("validation rejects bad rows with a reason and writes nothing for them", async () => {
  const w = world();
  const bad = [
    row({ merchandise_gross: 98000 }),
    row({ seller_discount: -1 }),
    row({ fees: 1.5 }),
    row({ platform_discount: "0" }),
    row({ seller_discount: 120000 }),
    row({ source_ref: "" }),
    row({ marketplace: "tiktok" }),
    row({ items: [{ sku: "DE999", name: "X", quantity: 1, unit_price_original: 99000 }] }),
    row({ items: [{ sku: "DE203", name: "X", quantity: 2, unit_price_original: 49500 }] }),
    row({ order_id: "NOPE" }),
    row({ items: [{ sku: "DE203", name: "X", quantity: 0, unit_price_original: 99000 }] }),
  ];
  const r = await (await post(w.env, bad)).json();
  assert.equal(r.accepted, 0);
  assert.deepEqual(r.outcomes.map((x) => x.reason), [
    "merchandise_gross_mismatch",
    "seller_discount_invalid",
    "fees_invalid",
    "platform_discount_invalid",
    "seller_discount_exceeds_merchandise",
    "source_ref_required",
    "marketplace_unsupported",
    "items_mismatch_order",
    "items_mismatch_order",
    "order_not_found",
    "item_quantity_invalid",
  ]);
  assert.equal(w.sql.prepare("SELECT COUNT(*) n FROM vn_marketplace_order_finance").get().n, 0);
  assert.equal((await post(w.env, [row({})], "Bearer no")).status, 401);
  assert.equal((await post(w.env, [])).status, 400);
});

test("a row whose order already has an issued invoice is never changed; never-reissue lock too", async () => {
  const w = world();
  // First record for an issued order is stored for the books.
  const first = await (await post(w.env, [row({ order_id: "ISSUED" })])).json();
  assert.equal(first.outcomes[0].status, "inserted");
  const same = await (await post(w.env, [row({ order_id: "ISSUED", source_ref: "next pass" })])).json();
  assert.deepEqual(same.outcomes[0], { index: 0, key: "shopee:ISSUED", accepted: true, status: "unchanged" });
  const changed = await (await post(w.env, [row({ order_id: "ISSUED", seller_discount: 5000 })])).json();
  assert.deepEqual(changed.outcomes[0], { index: 0, key: "shopee:ISSUED", accepted: false, reason: "invoice_already_issued" });
  const stored = w.sql.prepare("SELECT seller_discount FROM vn_marketplace_order_finance WHERE order_id='ISSUED'").get();
  assert.equal(stored.seller_discount, 0);
  const c = byId(await bridge.candidateReport(w.env));
  assert.equal(c.ISSUED.category, "already_documented");
  // Lazada invoice No 1: finance never makes it a candidate.
  await post(w.env, [row({ marketplace: "lazada", order_id: "530124445322445" })]);
  const locked = await (await post(w.env, [row({ marketplace: "lazada", order_id: "530124445322445", seller_discount: 1 })])).json();
  assert.equal(locked.outcomes[0].reason, "never_reissue_lock");
  assert.equal(byId(await bridge.candidateReport(w.env))["530124445322445"].category, "already_documented");
});

test("an update before issue replaces the row; GET reads it back by order id", async () => {
  const w = world();
  await post(w.env, [row({})]);
  const upd = await (await post(w.env, [row({ seller_discount: 9000 })])).json();
  assert.equal(upd.outcomes[0].status, "updated");
  const got = await (await bridge.bridgeRoutes(
    new Request("https://x/bridge/marketplace/finance?order_id=SHOPV", { headers: { authorization: "Bearer s" } }),
    w.env,
  )).json();
  assert.equal(got.rows.length, 1);
  assert.equal(got.rows[0].seller_discount, 9000);
  assert.equal(got.rows[0].items[0].unit_price_original, 99000);
  assert.equal(byId(await bridge.candidateReport(w.env)).SHOPV.order.total_gross, 90000);
});

test("stored order items changing after the finance row holds the order", async () => {
  const w = world();
  await post(w.env, [row({})]);
  w.sql.exec(`UPDATE vn_marketplace_orders SET items_json='[{"name":"T","sku":"DE203","quantity":2}]' WHERE order_id='SHOPV'`);
  const c = byId(await bridge.candidateReport(w.env)).SHOPV;
  assert.equal(c.category, "held");
  assert.deepEqual(c.reasons, ["finance_items_mismatch"]);
});
