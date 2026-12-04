import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "vn-bridge-"));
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
let fetchCalls = 0;
globalThis.fetch = async () => {
  fetchCalls++;
  throw new Error("network forbidden in bridge tests");
};
test.after(() => {
  globalThis.fetch = originalFetch;
  rmSync(dir, { recursive: true, force: true });
});

const migration = (n) =>
  readFileSync(new URL(`../../../db/migrations/${n}`, import.meta.url), "utf8");

function d1() {
  const sql = new DatabaseSync(":memory:");
  for (const m of [
    "0095_vn_einvoice.sql",
    "0142_vn_einvoice_manual.sql",
    "0168_vn_marketplace_orders.sql",
    "0170_vn_marketplace_order_finance.sql",
  ])
    sql.exec(migration(m));
  let writes = 0;
  const DB = {
    prepare(q) {
      let args = [];
      const st = {
        bind(...a) {
          args = a;
          return st;
        },
        async all() {
          return { results: sql.prepare(q).all(...args) };
        },
        async first() {
          return sql.prepare(q).get(...args) ?? null;
        },
        async run() {
          writes++;
          return sql.prepare(q).run(...args);
        },
      };
      return st;
    },
  };
  return { sql, DB, writes: () => writes };
}

function seed(sql) {
  sql.exec(`INSERT INTO vn_marketplace_shops VALUES
    ('shopee','s1','shop','ref'),('lazada','l1','shop','ref')`);
  const ins = sql.prepare(`INSERT INTO vn_marketplace_orders
    (marketplace, shop_id, order_id, created_at, status, total_amount, items_json, source_ref)
    VALUES (?,?,?,?,?,?,?,?)`);
  const one = (sku) => JSON.stringify([{ name: "Toothpaste", sku, quantity: 1 }]);
  const two = JSON.stringify([
    { name: "A", sku: "DE210", quantity: 1 },
    { name: "B", sku: "DE203", quantity: 1 },
  ]);
  ins.run("lazada", "l1", "530124445322445", 1761400000, "Confirmed", 298000, two, "lazada src");
  ins.run("lazada", "l1", "530422462733377", 1762400000, "Confirmed", 116700, one("DE202"), "lazada src");
  ins.run("shopee", "s1", "2611028BH5GRDG", 1762000000, "Completed", 99000, one("DE203"), "shopee src");
  ins.run("shopee", "s1", "261105FTSSRFJH", 1762300000, "Completed", 69301, one("DE203"), "shopee src");
  ins.run("shopee", "s1", "261129JB8S57FU", 1764400000, "Shipped", 326700, two, "shopee src");
  ins.run("shopee", "s1", "261128MULTIOK", 1764300000, "Delivered", 200000, two, "shopee src");
  ins.run("shopee", "s1", "261028S4DQE2HC", 1761600000, "Cancelled", 99000, one("DE203"), "shopee src");
  ins.run("shopee", "s1", "261201PUYHVMX7", 1764600000, "To Ship", 73421, one("DE202"), "shopee src");
  // The tax-accepted October invoice, stored exactly as production stores it.
  sql.prepare(`INSERT INTO vn_einvoice_documents
    (id, source, source_event_id, source_order_id, action, ikey, state, invoice_no,
     request_r2_key, created_at, updated_at, workflow, normalized_order_json)
    VALUES ('doc1','manual_lazada','manual:lazada:530124445322445','530124445322445',
     'issue','swh-530124445322445','issued','1','k',1,1,'manual',?)`).run(
    JSON.stringify({ channel: "lazada", source_order_id: "530124445322445" }),
  );
}

const byId = (r) => Object.fromEntries(r.candidates.map((c) => [c.order_id, c]));

test("held reasons are explicit and nothing is invented without facts", async () => {
  const { sql, DB } = d1();
  seed(sql);
  const r = await bridge.candidateReport({ DB, VN_BRIDGE_UNIT: "Tuýp" });
  const c = byId(r);
  assert.equal(r.summary.ready.count, 0);
  assert.deepEqual(c["530422462733377"].reasons, [
    "voucher_shipping_evidence",
    "buyer_identity",
    "payment_method",
    "vat_rate_unconfirmed",
  ]);
  assert.ok(c["261128MULTIOK"].reasons.includes("per_item_gross_multi_item"));
  assert.equal(c["261129JB8S57FU"].category, "not_eligible");
  assert.equal(c["261028S4DQE2HC"].category, "not_eligible");
  assert.equal(c["261201PUYHVMX7"].category, "not_eligible");
  assert.equal(c["261105FTSSRFJH"].category, "held");
  assert.equal(c["2611028BH5GRDG"].order, undefined);
  assert.equal(r.summary.held.count, 4);
  assert.equal(r.summary.held.total_vnd, 116700 + 99000 + 69301 + 200000);
  assert.equal(r.summary.held.by_missing_fact.buyer_identity.count, 4);
  assert.equal(r.summary.submit_enabled, false);
});

test("rate without evidence is not a confirmed rate", () => {
  assert.equal(bridge.bridgeConfig({ VN_BRIDGE_VAT_RATE: "8" }).vatRate, null);
  assert.equal(
    bridge.bridgeConfig({ VN_BRIDGE_VAT_RATE: "8", VN_BRIDGE_VAT_EVIDENCE_REF: "finance" }).vatRate,
    8,
  );
});

test("530124445322445 is never a candidate again: document link and lock", async () => {
  const { sql, DB } = d1();
  seed(sql);
  const r = await bridge.candidateReport({ DB });
  const c = byId(r)["530124445322445"];
  assert.equal(c.category, "already_documented");
  assert.equal(c.document.invoice_no, "1");
  assert.equal(r.summary.already_documented.count, 1);
  assert.equal(r.summary.already_documented.total_vnd, 298000);
  // Even if the document row were unreadable, the hard lock still holds.
  sql.exec("DELETE FROM vn_einvoice_documents");
  const again = byId(await bridge.candidateReport({ DB }))["530124445322445"];
  assert.equal(again.category, "already_documented");
  assert.deepEqual(again.reasons, ["never_reissue_lock"]);
  assert.equal(again.order, undefined);
});

test("a document on another channel with the same order id does not link", () => {
  const cfg = bridge.bridgeConfig({});
  const row = {
    marketplace: "shopee", shop_id: "s1", order_id: "X1", created_at: 1762000000,
    status: "Completed", total_amount: 1000, items_json: "[]", source_ref: "s",
  };
  const doc = { id: "d", source: "manual_lazada", source_order_id: "X1", channel: "lazada", state: "issued", invoice_no: "9" };
  assert.equal(bridge.classify(row, [doc], cfg).category, "held");
  assert.equal(bridge.classify(row, [{ ...doc, channel: null }], cfg).category, "already_documented");
});

const verified = {
  VN_BRIDGE_UNIT: "Tuýp",
  VN_BRIDGE_VAT_RATE: "8",
  VN_BRIDGE_VAT_EVIDENCE_REF: "finance confirmation",
  VN_BRIDGE_VOUCHER_FREE: JSON.stringify({ "shopee:2611028BH5GRDG": "checkout evidence" }),
  VN_BRIDGE_FACTS_JSON: JSON.stringify({
    "shopee:2611028BH5GRDG": {
      buyer: { kind: "consumer", name: "Verified Buyer", address: "Verified address" },
      payment_method: "Shopee",
    },
  }),
};

test("fully sourced single-item voucher-free order becomes ready; replay is identical and read-only", async () => {
  const { sql, DB, writes } = d1();
  seed(sql);
  const env = { DB, ...verified };
  const first = await bridge.candidateReport(env);
  const second = await bridge.candidateReport(env);
  assert.deepEqual(first, second);
  const c = byId(first)["2611028BH5GRDG"];
  assert.equal(c.category, "ready");
  assert.equal(c.order.total_gross, 99000);
  assert.equal(c.order.items[0].gross_amount, 99000);
  assert.equal(c.order.items[0].vat_rate, 8);
  assert.equal(first.summary.ready.count, 1);
  assert.equal(writes(), 0);
  assert.equal(fetchCalls, 0);
  // A document for the order (any state) removes it from ready on the next pass.
  sql.prepare(`INSERT INTO vn_einvoice_documents
    (id, source, source_event_id, source_order_id, action, ikey, state,
     request_r2_key, created_at, updated_at, workflow, normalized_order_json)
    VALUES ('doc2','manual_shopee','manual:shopee:2611028BH5GRDG','2611028BH5GRDG',
     'issue','swh-shopee-2611028BH5GRDG','received','k',1,1,'manual',?)`).run(
    JSON.stringify({ channel: "shopee" }),
  );
  const third = byId(await bridge.candidateReport(env))["2611028BH5GRDG"];
  assert.equal(third.category, "already_documented");
  assert.deepEqual(third.reasons, ["document_received"]);
});

test("submit gate is off by default and never reaches the provider", async () => {
  const { sql, DB, writes } = d1();
  seed(sql);
  const req = (path, method = "GET", auth = "Bearer s") =>
    new Request(`https://x${path}`, { method, headers: { authorization: auth } });
  const env = { DB, ERP_RUN_SECRET: "s", ...verified };
  assert.equal((await bridge.bridgeRoutes(req("/bridge/marketplace/candidates", "GET", "Bearer no"), env)).status, 401);
  const off = await bridge.bridgeRoutes(req("/bridge/marketplace/submit", "POST"), env);
  assert.equal(off.status, 409);
  assert.equal((await off.json()).error, "bridge_submit_disabled");
  const report = await bridge.bridgeRoutes(req("/bridge/marketplace/candidates"), env);
  assert.equal(report.status, 200);
  assert.equal(writes(), 0);
  assert.equal(fetchCalls, 0);
});

test("an invoiced order returned or cancelled later needs a correction until an adjustment exists", () => {
  const cfg = bridge.bridgeConfig({});
  const row = (status) => ({
    marketplace: "shopee", shop_id: "s1", order_id: "R1", created_at: 1762000000,
    status, total_amount: 99000, items_json: "[]", source_ref: "s",
  });
  const issued = { id: "d", source: "manual_shopee", source_order_id: "R1", channel: "shopee", state: "issued", invoice_no: "20", action: "issue" };
  for (const status of ["Completed", "Order Received", "Delivered", "Confirmed"]) {
    const c = bridge.classify(row(status), [issued], cfg);
    assert.equal(c.correction_needed, undefined, status);
    assert.deepEqual(c.reasons, ["invoice_issued"]);
  }
  for (const status of ["Return/Refund", "Package Returned", "Cancelled", "Canceled", "Trả hàng/Hoàn tiền"]) {
    const c = bridge.classify(row(status), [issued], cfg);
    assert.equal(c.category, "already_documented", status);
    assert.equal(c.correction_needed, true, status);
    assert.deepEqual(c.reasons, ["returned_after_invoice"]);
  }
  // An adjustment for the same order clears it; another channel's order does not count.
  const adjusted = { ...issued, id: "a", action: "adjust", invoice_no: null };
  assert.equal(bridge.classify(row("Return/Refund"), [issued, adjusted], cfg).correction_needed, undefined);
  assert.equal(bridge.classify(row("Return/Refund"), [issued, { ...adjusted, channel: "lazada" }], cfg).correction_needed, true);
  // A document never issued (no invoice number) is not a correction case.
  assert.equal(bridge.classify(row("Cancelled"), [{ ...issued, invoice_no: null, state: "received" }], cfg).correction_needed, undefined);
  const sum = bridge.summarize([bridge.classify(row("Cancelled"), [issued], cfg)], cfg);
  assert.equal(sum.returned_after_invoice.count, 1);
  assert.equal(sum.returned_after_invoice.total_vnd, 99000);
  assert.deepEqual(sum.returned_after_invoice.orders, [{ key: "shopee:R1", status: "Cancelled", invoice_no: "20" }]);
});
