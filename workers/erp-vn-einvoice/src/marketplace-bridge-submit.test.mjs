// Bridge issuance against a fake EasyInvoice: no real network in any test.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "vn-bridge-submit-"));
for (const name of ["marketplace-bridge", "manual-order", "manual-workflow"]) {
  const out = await build({
    entryPoints: [new URL(`./${name}.ts`, import.meta.url).pathname],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  writeFileSync(join(dir, `${name}.mjs`), out.outputFiles[0].text);
}
const bridge = await import(join(dir, "marketplace-bridge.mjs"));
const model = await import(join(dir, "manual-order.mjs"));
const workflow = await import(join(dir, "manual-workflow.mjs"));
const vnToday = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
const originalFetch = globalThis.fetch;
test.after(() => {
  globalThis.fetch = originalFetch;
  rmSync(dir, { recursive: true, force: true });
});

const migration = (n) =>
  readFileSync(new URL(`../../../db/migrations/${n}`, import.meta.url), "utf8");
const tag = (xml, t) => new RegExp(`<${t}>(.*?)</${t}>`).exec(xml)?.[1] ?? "";

// What production config looks like once Justina's values are in (test values).
const RULE = "EasyInvoice Hung Nguyen, Zalo API SUPPORT, 2 Dec 2026";
const filled = {
  VN_BRIDGE_UNIT: "Tuýp",
  VN_BRIDGE_VAT_RATE: "8",
  VN_BRIDGE_VAT_EVIDENCE_REF: "test finance ref",
  VN_BRIDGE_PAYMENT_METHOD: "TEST-PAYMENT",
  VN_BRIDGE_VOUCHER_FREE: JSON.stringify({
    "shopee:2611028BH5GRDG": "checkout evidence A",
    "shopee:261105FTSSRFJH": "checkout evidence B",
    "lazada:530124445322445": "must never matter",
  }),
  VN_BRIDGE_DEFAULT_BUYER: JSON.stringify({
    kind: "consumer",
    name: "Bán cho người tiêu dùng",
    address: "",
    evidence_ref: RULE,
    address_waiver_ref: "test waiver ref",
  }),
};

function world({ existingProviderIkeys = [], rejectReleasePayload = false } = {}) {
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
  const one = (sku) => JSON.stringify([{ name: "Toothpaste", sku, quantity: 1 }]);
  ins.run("shopee", "s1", "2611028BH5GRDG", 1762000000, "Completed", 99000, one("DE203"), "shopee src");
  ins.run("shopee", "s1", "261105FTSSRFJH", 1762300000, "Completed", 69301, one("DE203"), "shopee src");
  // Invoice No 1: single-item here on purpose, so only the lock can stop it.
  ins.run("lazada", "l1", "530124445322445", 1761400000, "Confirmed", 298000, one("DE210"), "lazada src");
  let dbCalls = 0;
  const DB = {
    prepare(q) {
      dbCalls++;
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
  const objects = new Map();
  const DOCS = {
    async put(k, v) { objects.set(k, v); },
    async get(k) { return objects.has(k) ? { text: async () => objects.get(k) } : null; },
  };
  const provider = new Map();
  for (const ikey of existingProviderIkeys)
    provider.set(ikey, {
      Ikey: ikey, Pattern: "1C26MAA", Serial: "", InvoiceStatus: 1, No: "7",
      Total: 1, TaxAmount: 0, Amount: 1, CustomerName: "Other", CustomerAddress: "",
      CustomerTaxCode: "", ArisingDate: "01/11/2026", TCTCheckStatus: 1, TaxAuthorityCode: "X",
    });
  const calls = [];
  let issued = 0;
  globalThis.fetch = async (url, init) => {
    const endpoint = new URL(url).pathname.split("/").at(-1);
    const body = JSON.parse(init.body);
    calls.push({ endpoint, body });
    if (endpoint === "getInvoicesByIkeys")
      return Response.json({
        Status: 2,
        Data: { Invoices: body.Ikeys.map((k) => provider.get(k)).filter(Boolean) },
      });
    if (endpoint === "importInvoice") {
      const x = body.XmlData, ikey = tag(x, "Ikey");
      const prev = provider.get(ikey);
      if (prev && rejectReleasePayload) return Response.json({ Status: 3, ErrorCode: "X" });
      provider.set(ikey, {
        Ikey: ikey, Pattern: body.Pattern, Serial: body.Serial,
        InvoiceStatus: prev?.InvoiceStatus ?? 0, No: prev?.No ?? "0",
        Total: Number(/<\/Products><Total>(\d+)</.exec(x)[1]),
        TaxAmount: Number(/<\/Products><Total>\d+<\/Total><VATRate>\d+<\/VATRate><VATAmount>(\d+)</.exec(x)[1]),
        Amount: Number(/<VATAmount>\d+<\/VATAmount><Amount>(\d+)<\/Amount><GrossValue/.exec(x)[1]),
        CustomerName: tag(x, "CusName"), CustomerAddress: tag(x, "CusAddress"),
        CustomerTaxCode: tag(x, "CusTaxCode"), ArisingDate: tag(x, "ArisingDate"),
        TCTCheckStatus: "Chưa gửi thuế",
      });
      return Response.json({ Status: 2 });
    }
    if (endpoint === "issueInvoices") {
      for (const k of body.Ikeys)
        provider.set(k, { ...provider.get(k), InvoiceStatus: 1, No: String(++issued + 1), TCTCheckStatus: 1, TaxAuthorityCode: "AUTH" });
      return Response.json({ Status: 2 });
    }
    if (endpoint === "getInvoicePdf")
      return new Response(body.Option === 0 ? "%PDF-1.4 test" : "<Invoice><No>2</No></Invoice>");
    throw new Error("unexpected " + endpoint);
  };
  const env = {
    DB, DOCS,
    ERP_RUN_SECRET: "s",
    EASYINVOICE_ENABLED: "1",
    EASYINVOICE_BASE_URL: "https://provider.test",
    EASYINVOICE_USERNAME: "u", EASYINVOICE_PASSWORD: "p", EASYINVOICE_TAX_CODE: "t",
    EASYINVOICE_PATTERN: "1C26MAA", EASYINVOICE_SERIAL: "",
    ...filled,
  };
  return { sql, env, calls, provider, dbCalls: () => dbCalls };
}
const submit = (env, q = "") =>
  bridge.bridgeRoutes(
    new Request(`https://x/bridge/marketplace/submit${q}`, { method: "POST", headers: { authorization: "Bearer s" } }),
    env,
  );
const count = (calls, e) => calls.filter((c) => c.endpoint === e).length;

test("gate 0 (production default): submit makes zero network calls and zero DB reads", async () => {
  const w = world();
  for (const gate of [undefined, "0", "", "true"]) {
    const r = await submit({ ...w.env, VN_BRIDGE_SUBMIT: gate });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, "bridge_submit_disabled");
  }
  assert.equal(w.calls.length, 0);
  assert.equal(w.dbCalls(), 0);
});

test("wrangler.toml ships the gate on, limit 20, finance VAT 8 + payment TM/CK, buyer rule from EasyInvoice", () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const v = (k) => new RegExp(`^${k} = (.*)$`, "m").exec(toml)?.[1];
  assert.equal(v("VN_BRIDGE_SUBMIT"), '"1"');
  assert.equal(v("VN_BRIDGE_SUBMIT_LIMIT"), '"20"');
  assert.equal(v("VN_BRIDGE_VAT_RATE"), '"8"');
  assert.match(v("VN_BRIDGE_VAT_EVIDENCE_REF"), /^"Nghị định 174\/2025\/NĐ-CP, Điều 1 khoản 2 điểm a; hiệu lực 01\.07\.2025–31\.12\.2026"$/);
  assert.equal(v("VN_BRIDGE_PAYMENT_METHOD"), '"TM/CK"');
  const buyer = JSON.parse(v("VN_BRIDGE_DEFAULT_BUYER").slice(1, -1));
  assert.equal(buyer.name, "Bán cho người tiêu dùng");
  assert.equal(buyer.kind, "consumer");
  assert.equal(buyer.tax_code, undefined);
  assert.equal(buyer.address, "");
  assert.match(buyer.address_waiver_ref, /21:23 Yerevan/);
  assert.match(buyer.evidence_ref, /Hung Nguyen/);
});

test("with shipped config the verified voucher-free order is ready (address waiver confirmed)", async () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const v = (k) => new RegExp(`^${k} = (.*)$`, "m").exec(toml)[1].slice(1, -1);
  const w = world();
  const env = {
    ...w.env,
    VN_BRIDGE_SUBMIT: "1",
    VN_BRIDGE_VAT_RATE: v("VN_BRIDGE_VAT_RATE"),
    VN_BRIDGE_VAT_EVIDENCE_REF: v("VN_BRIDGE_VAT_EVIDENCE_REF"),
    VN_BRIDGE_PAYMENT_METHOD: v("VN_BRIDGE_PAYMENT_METHOD"),
    VN_BRIDGE_DEFAULT_BUYER: v("VN_BRIDGE_DEFAULT_BUYER"),
    VN_BRIDGE_VOUCHER_FREE: v("VN_BRIDGE_VOUCHER_FREE"),
  };
  const report = await bridge.candidateReport(env);
  const c = report.candidates.find((x) => x.order_id === "2611028BH5GRDG");
  assert.equal(c.category, "ready", JSON.stringify(c));
  assert.equal(bridge.bridgeConfig(env).vatRate, 8);
  assert.equal(bridge.bridgeConfig(env).paymentMethod, "TM/CK");
});

test("VAT or payment method alone missing keeps the order held, never issued", async () => {
  for (const missing of ["VN_BRIDGE_VAT_RATE", "VN_BRIDGE_PAYMENT_METHOD"]) {
    const w = world();
    const r = await (await submit({ ...w.env, VN_BRIDGE_SUBMIT: "1", [missing]: "" })).json();
    assert.equal(r.processed, 0);
    assert.equal(w.calls.length, 0);
  }
});

test("limit 1: one run issues exactly one order end to end as bridge-auto; next runs continue, never repeat", async () => {
  const w = world();
  const env = { ...w.env, VN_BRIDGE_SUBMIT: "1" };
  const first = await (await submit(env)).json();
  assert.equal(first.limit, 1);
  assert.equal(first.processed, 1);
  assert.equal(first.outcomes[0].key, "shopee:2611028BH5GRDG");
  assert.equal(first.outcomes[0].state, "issued");
  assert.equal(first.outcomes[0].invoice_no, "2");
  // Preflight readback precedes the first import; one issue call in total.
  assert.equal(w.calls[0].endpoint, "getInvoicesByIkeys");
  assert.equal(w.calls[1].endpoint, "importInvoice");
  assert.equal(count(w.calls, "issueInvoices"), 1);
  // Draft PDF at creation, then final PDF + XML after issue.
  assert.equal(count(w.calls, "getInvoicePdf"), 3);
  const row = w.sql.prepare("SELECT * FROM vn_einvoice_documents").get();
  assert.equal(row.state, "issued");
  assert.ok(row.provider_pdf_r2_key && row.provider_xml_r2_key);
  const order = JSON.parse(row.normalized_order_json);
  assert.equal(order.buyer.name, "Bán cho người tiêu dùng");
  assert.equal(order.buyer.address, "");
  assert.equal(order.payment_method, "TEST-PAYMENT");
  assert.match(order.source_evidence_ref, /^marketplace-bridge; .*buyer rule: EasyInvoice Hung Nguyen/);
  const audit = JSON.parse(
    w.sql.prepare("SELECT detail FROM vn_einvoice_attempts WHERE outcome='explicit_release_requested'").get().detail,
  );
  assert.equal(audit.requested_by, "bridge-auto");
  // Dated the day of issue, not the 2025 order date: never backdated.
  assert.equal(audit.date_source, "issue_day");
  assert.equal(audit.invoice_date, vnToday());
  const issuedInv = w.provider.get("swh-shopee-2611028BH5GRDG");
  assert.equal(issuedInv.ArisingDate, model.vietnamDate(vnToday()));

  const second = await (await submit(env)).json();
  assert.equal(second.processed, 1);
  assert.equal(second.outcomes[0].key, "shopee:261105FTSSRFJH");
  assert.equal(count(w.calls, "issueInvoices"), 2);

  const before = w.calls.length;
  const third = await (await submit(env, "?limit=5")).json();
  assert.equal(third.processed, 0);
  assert.equal(w.calls.length, before);
  // Lazada invoice No 1 never reached the provider in any run.
  assert.ok(!w.calls.some((c) => JSON.stringify(c.body).includes("530124445322445")));
});

test("a query limit can only lower the configured limit", async () => {
  const w = world();
  const r = await (await submit({ ...w.env, VN_BRIDGE_SUBMIT: "1", VN_BRIDGE_SUBMIT_LIMIT: "1" }, "?limit=9")).json();
  assert.equal(r.limit, 1);
  assert.equal(bridge.submitLimit("0"), 1);
  assert.equal(bridge.submitLimit("abc"), 1);
  assert.equal(bridge.submitLimit("500"), 20);
});

test("provider duplicate check: an Ikey that already exists at EasyInvoice is held, never imported or issued", async () => {
  const w = world({ existingProviderIkeys: ["swh-shopee-2611028BH5GRDG"] });
  const r = await (await submit({ ...w.env, VN_BRIDGE_SUBMIT: "1" })).json();
  assert.equal(r.outcomes[0].error, "verified_draft_required");
  assert.equal(count(w.calls, "importInvoice"), 0);
  assert.equal(count(w.calls, "issueInvoices"), 0);
  const row = w.sql.prepare("SELECT state, provider_message FROM vn_einvoice_documents").get();
  assert.equal(row.state, "manual_review");
  assert.equal(row.provider_message, "existing_provider_invoice_requires_source_adoption");
});

test("an interrupted run's own draft is released next run before any new order", async () => {
  const w = world();
  const env = { ...w.env, VN_BRIDGE_SUBMIT: "1" };
  const report = await bridge.candidateReport(env);
  const c = report.candidates.find((x) => x.category === "ready");
  const draftRun = await bridge.submitRun(env, 1);
  assert.equal(draftRun.outcomes[0].key, c.key);
  // Force the issued row back to an unreleased bridge draft to simulate the interruption.
  w.sql.exec("UPDATE vn_einvoice_documents SET state='received', provider_invoice_status=0, provider_phase='draft', invoice_no=NULL, issued_at=NULL");
  for (const [k, inv] of w.provider) w.provider.set(k, { ...inv, InvoiceStatus: 0, No: "0", TCTCheckStatus: "Chưa gửi thuế", TaxAuthorityCode: undefined });
  const imports = count(w.calls, "importInvoice");
  const r = await bridge.submitRun(env, 1);
  assert.equal(r.processed, 1);
  assert.equal(r.outcomes[0].key, c.key);
  assert.equal(r.outcomes[0].state, "issued");
  // Released, not rebuilt: only the release payload refresh, no second document.
  assert.equal(count(w.calls, "importInvoice"), imports + 1);
  assert.equal(w.sql.prepare("SELECT COUNT(*) n FROM vn_einvoice_documents").get().n, 1);
});

test("empty buyer address is accepted only for the provider's anonymous consumer with a waiver ref", () => {
  const base = {
    source_order_id: "A1", channel: "shopee", source_evidence_ref: "e",
    captured_at: "2026-11-01T00:00:00Z", currency: "VND",
    payment_method: "P",
    items: [{ sku: "S", name: "N", unit: "U", quantity: 1, gross_amount: 1000, vat_rate: 8, vat_evidence_ref: "v" }],
    shipping_gross: 0, shipping_discount: 0, total_gross: 1000,
  };
  const anon = { kind: "consumer", name: model.ANONYMOUS_CONSUMER_NAME, address: "", address_waiver_ref: "ref" };
  assert.equal(model.normalizeOrder({ ...base, buyer: anon }).buyer.address, "");
  assert.throws(() => model.normalizeOrder({ ...base, buyer: { ...anon, address_waiver_ref: "" } }), /buyer_address_required/);
  assert.throws(() => model.normalizeOrder({ ...base, buyer: { ...anon, name: "Someone" } }), /buyer_address_required/);
  assert.throws(() => model.normalizeOrder({ ...base, buyer: { ...anon, kind: "business", tax_code: "0100" } }), /buyer_address_required/);
  // A real address is kept as-is and the waiver is not recorded.
  const named = model.normalizeOrder({ ...base, buyer: { ...anon, address: "HCMC" } });
  assert.equal(named.buyer.address, "HCMC");
  assert.equal(named.buyer.address_waiver_ref, undefined);
});

test("an issue-day release that slips past its day is held, never issued with the old date", async () => {
  const w = world({ rejectReleasePayload: true });
  const env = { ...w.env, VN_BRIDGE_SUBMIT: "1" };
  const realNow = Date.now;
  Date.now = () => realNow() - 86400_000; // the run happens "yesterday"
  try {
    const r = await bridge.submitRun(env, 1);
    assert.equal(r.outcomes[0].state, "verify_pending");
  } finally {
    Date.now = realNow;
  }
  const row = w.sql.prepare("SELECT id FROM vn_einvoice_documents").get();
  const done = await workflow.processManual(env, row.id);
  assert.equal(done.state, "manual_review");
  assert.equal(done.provider_message, "issue_day_passed_before_issue");
  assert.equal(count(w.calls, "issueInvoices"), 0);
});

// Daily unattended run: erp-order-vn alarm rows live in the shared crm_sync_state.
const withState = (w) => {
  w.sql.exec("CREATE TABLE IF NOT EXISTS crm_sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)");
  return (day, state) =>
    w.sql.prepare("INSERT OR REPLACE INTO crm_sync_state VALUES (?,?,0)").run(`erp-order-vn:${day}`, JSON.stringify({ state }));
};

test("scheduled run, gate 0: nothing read, nothing sent, even with a completed load", async () => {
  const w = world();
  withState(w)("2026-12-01", "completed");
  const before = w.dbCalls();
  for (const gate of [undefined, "0", ""]) {
    const r = await bridge.scheduledBridgeRun({ ...w.env, VN_BRIDGE_SUBMIT: gate });
    assert.deepEqual(r, { ran: false, reason: "gate_off" });
  }
  assert.equal(w.dbCalls(), before);
  assert.equal(w.calls.length, 0);
});

test("scheduled run waits for the daily order load, then submits once per completed load within the limit", async () => {
  const w = world();
  const alarm = withState(w);
  const env = { ...w.env, VN_BRIDGE_SUBMIT: "1" };
  assert.equal((await bridge.scheduledBridgeRun(env)).reason, "no_completed_order_load");
  alarm("2026-12-01", "working");
  assert.equal((await bridge.scheduledBridgeRun(env)).reason, "order_load_in_progress");
  alarm("2026-12-01", "blocked");
  assert.equal((await bridge.scheduledBridgeRun(env)).reason, "no_completed_order_load");
  assert.equal(w.calls.length, 0);

  alarm("2026-12-01", "completed");
  const first = await bridge.scheduledBridgeRun(env);
  assert.equal(first.ran, true);
  assert.equal(first.load, "erp-order-vn:2026-12-01");
  assert.equal(first.processed, 1); // limit 1
  assert.equal(first.outcomes[0].state, "issued");
  assert.equal(w.calls[0].endpoint, "getInvoicesByIkeys"); // Ikey preflight first
  const mark = JSON.parse(w.sql.prepare("SELECT value FROM crm_sync_state WHERE key='vn-bridge-submit:2026-12-01'").get().value);
  assert.equal(mark.state, "done");
  assert.equal(mark.result.processed, 1);

  // Hourly ticks the same day do nothing more.
  const n = w.calls.length;
  assert.equal((await bridge.scheduledBridgeRun(env)).reason, "already_ran_for_load");
  assert.equal(w.calls.length, n);

  // Next completed load: next order; Lazada invoice No 1 is never sent.
  alarm("2026-12-02", "completed");
  const second = await bridge.scheduledBridgeRun(env);
  assert.equal(second.processed, 1);
  assert.equal(second.outcomes[0].key, "shopee:261105FTSSRFJH");
  alarm("2026-12-03", "completed");
  const third = await bridge.scheduledBridgeRun(env);
  assert.equal(third.processed, 0);
  assert.equal(count(w.calls, "issueInvoices"), 2);
  assert.ok(!w.calls.some((c) => JSON.stringify(c.body).includes("530124445322445")));
});

test("scheduled run: an existing provider Ikey is held, never imported or issued", async () => {
  const w = world({ existingProviderIkeys: ["swh-shopee-2611028BH5GRDG"] });
  withState(w)("2026-12-01", "completed");
  const r = await bridge.scheduledBridgeRun({ ...w.env, VN_BRIDGE_SUBMIT: "1" });
  assert.equal(r.outcomes[0].error, "verified_draft_required");
  assert.equal(count(w.calls, "importInvoice"), 0);
  assert.equal(count(w.calls, "issueInvoices"), 0);
});

test("finance row: a multi-item order with a shop voucher is issued end to end at merchandise minus seller discount, limit 20", async () => {
  const w = world();
  w.sql.prepare(`INSERT INTO vn_marketplace_orders
    (marketplace, shop_id, order_id, created_at, status, total_amount, items_json, source_ref)
    VALUES ('shopee','s1','261130MULTIFIN',1764400000,'Completed',150000,?,'shopee src')`).run(
    JSON.stringify([{ name: "A", sku: "DE201", quantity: 2 }, { name: "B", sku: "DE203", quantity: 1 }]),
  );
  const env = { ...w.env, VN_BRIDGE_SUBMIT: "1", VN_BRIDGE_SUBMIT_LIMIT: "20" };
  const fin = await (await bridge.bridgeRoutes(
    new Request("https://x/bridge/marketplace/finance", {
      method: "POST",
      headers: { authorization: "Bearer s" },
      body: JSON.stringify({ rows: [{
        marketplace: "shopee", order_id: "261130MULTIFIN",
        merchandise_gross: 200000, seller_discount: 20000, platform_discount: 30000,
        buyer_shipping: 15000, shipping_rebate: 15000, fees: 18000, payout: 162000,
        items: [
          { sku: "DE201", name: "A", quantity: 2, unit_price_original: 50000 },
          { sku: "DE203", name: "B", quantity: 1, unit_price_original: 100000 },
        ],
        seller_funded_evidence: "Shop voucher 20K", source_ref: "Shopee Order Details + My Income",
      }] }),
    }),
    env,
  )).json();
  assert.equal(fin.accepted, 1, JSON.stringify(fin));
  const r = await (await submit(env)).json();
  assert.equal(r.limit, 20);
  assert.deepEqual(r.outcomes.map((x) => [x.key, x.state]), [
    ["shopee:2611028BH5GRDG", "issued"],
    ["shopee:261105FTSSRFJH", "issued"],
    ["shopee:261130MULTIFIN", "issued"],
  ]);
  const inv = w.provider.get("swh-shopee-261130MULTIFIN");
  assert.equal(inv.Total + inv.TaxAmount, 180000);
  const order = JSON.parse(
    w.sql.prepare("SELECT normalized_order_json j FROM vn_einvoice_documents WHERE source_order_id='261130MULTIFIN'").get().j,
  );
  assert.deepEqual(order.items.map((x) => x.gross_amount), [90000, 90000]);
  assert.ok(!w.calls.some((c) => JSON.stringify(c.body).includes("530124445322445")));
});

const submitLoad = (env, body) =>
  bridge.bridgeRoutes(
    new Request("https://x/bridge/marketplace/submit-load", {
      method: "POST", headers: { authorization: "Bearer s" }, body: JSON.stringify(body),
    }),
    env,
  );
const OWNER_LOAD = "erp-order-vn:2026-12-02:owner-1764670000000";

test("owner button: a completed owner load is issued now in batches of at most 3, then marked done; the hourly tick skips it", async () => {
  const w = world();
  w.sql.exec("CREATE TABLE IF NOT EXISTS crm_sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)");
  const env = { ...w.env, VN_BRIDGE_SUBMIT: "1", VN_BRIDGE_SUBMIT_LIMIT: "20" };
  const put = (state) => w.sql.prepare("INSERT OR REPLACE INTO crm_sync_state VALUES (?,?,0)").run(OWNER_LOAD, JSON.stringify({ state, source: "owner" }));

  assert.equal((await submitLoad(env, { load: "erp-order-vn:bad" })).status, 422);
  assert.equal((await submitLoad(env, { load: OWNER_LOAD })).status, 404);
  put("working");
  const early = await submitLoad(env, { load: OWNER_LOAD });
  assert.equal(early.status, 409);
  assert.equal((await early.json()).error, "load_not_completed");
  assert.equal(w.calls.length, 0);

  put("completed");
  const first = await (await submitLoad(env, { load: OWNER_LOAD, limit: 50 })).json();
  assert.equal(first.ok, true);
  assert.equal(first.processed, 2); // both ready orders, cap 3 per call
  assert.ok(first.outcomes.every((o) => o.state === "issued"));
  assert.equal(first.done, false);
  const last = await (await submitLoad(env, { load: OWNER_LOAD })).json();
  assert.equal(last.done, true);
  assert.equal(last.processed, 0);
  assert.equal(last.outcomes.length, 2); // cumulative for the run summary
  const mark = JSON.parse(w.sql.prepare("SELECT value FROM crm_sync_state WHERE key=?").get("vn-bridge-submit:2026-12-02:owner-1764670000000").value);
  assert.equal(mark.state, "done");
  assert.equal(mark.by, "owner-button");

  // The hourly tick finds the same load already handled; nothing more is sent.
  const n = w.calls.length;
  assert.equal((await bridge.scheduledBridgeRun(env)).reason, "already_ran_for_load");
  // Pressing again on a finished load returns its result and sends nothing.
  assert.equal((await (await submitLoad(env, { load: OWNER_LOAD })).json()).done, true);
  assert.equal(w.calls.length, n);
  assert.equal(count(w.calls, "issueInvoices"), 2);
  assert.ok(!w.calls.some((c) => JSON.stringify(c.body).includes("530124445322445")));
});

test("owner button: a load the hourly tick is issuing is not issued twice; gate 0 sends nothing", async () => {
  const w = world();
  w.sql.exec("CREATE TABLE IF NOT EXISTS crm_sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)");
  w.sql.prepare("INSERT INTO crm_sync_state VALUES (?,?,0)").run(OWNER_LOAD, JSON.stringify({ state: "completed" }));
  w.sql.prepare("INSERT INTO crm_sync_state VALUES (?,?,0)").run("vn-bridge-submit:2026-12-02:owner-1764670000000", JSON.stringify({ state: "running", load: OWNER_LOAD }));
  const busy = await submitLoad({ ...w.env, VN_BRIDGE_SUBMIT: "1" }, { load: OWNER_LOAD });
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).error, "load_issuing_elsewhere");
  const off = await submitLoad({ ...w.env, VN_BRIDGE_SUBMIT: "0" }, { load: OWNER_LOAD });
  assert.equal(off.status, 409);
  assert.equal(w.calls.length, 0);
});
