// Vietnam marketplace orders (vn_marketplace_orders) -> ManualOrder -> issued
// e-invoice. The candidate report is read-only. A fact the table or config does
// not hold is never invented: the candidate is HELD and names the missing fact.
// Issuance (Owner 2026-11-20 / 2026-12-02: unattended, no release button) runs
// only behind VN_BRIDGE_SUBMIT=1, at most VN_BRIDGE_SUBMIT_LIMIT orders per run,
// through the same create/process/release path as POST /manual/orders.
import { normalizeOrder, type ManualOrder } from "./manual-order";
import {
  createManualOrder,
  processManual,
  publicManual,
  type ManualEnv,
  type ManualRow,
} from "./manual-workflow";

export const BRIDGE_ACTOR = "bridge-auto";
// Every order the bridge builds carries this prefix in source_evidence_ref, so
// a draft left by an interrupted run is recognised and finished, never rebuilt.
export const BRIDGE_EVIDENCE_PREFIX = "marketplace-bridge; ";
export const MAX_SUBMIT_LIMIT = 20;

export interface BridgeEnv extends Partial<Omit<ManualEnv, "DB">> {
  DB: D1Database;
  VN_BRIDGE_SUBMIT?: string;
  VN_BRIDGE_SUBMIT_LIMIT?: string; // orders per run, default 1
  VN_BRIDGE_PAYMENT_METHOD?: string; // PaymentMethod text, set by finance
  VN_BRIDGE_DEFAULT_BUYER?: string; // JSON, provider's anonymous-consumer rule
  VN_BRIDGE_ELIGIBLE_STATUSES?: string; // JSON {"shopee":[...],"lazada":[...]}
  VN_BRIDGE_VAT_RATE?: string; // set only after finance (Justina) confirms
  VN_BRIDGE_VAT_EVIDENCE_REF?: string;
  VN_BRIDGE_UNIT?: string;
  VN_BRIDGE_VOUCHER_FREE?: string; // JSON {"shopee:ID":"evidence ref"}
  VN_BRIDGE_FACTS_JSON?: string; // secret: {"shopee:ID":{buyer,payment_method}}
}

export interface MarketplaceRow {
  marketplace: string;
  shop_id: string;
  order_id: string;
  created_at: number | null;
  status: string | null;
  total_amount: number | null;
  items_json: string | null;
  source_ref: string;
}

export interface DocumentLink {
  id: string;
  source: string;
  source_order_id: string;
  channel: string | null;
  state: string;
  invoice_no: string | null;
}

export interface OrderFacts {
  buyer?: ManualOrder["buyer"] & { evidence_ref?: string };
  payment_method?: string;
}
// Rule for a buyer the marketplace does not identify (no tax code, no data).
// address "" is accepted only with address_waiver_ref (normalizeOrder).
export interface DefaultBuyer {
  kind: "consumer";
  name: string;
  address: string;
  evidence_ref: string;
  address_waiver_ref?: string;
}

export interface BridgeConfig {
  submitEnabled: boolean;
  eligible: Record<string, string[]>;
  vatRate: number | null;
  vatEvidenceRef: string | null;
  unit: string | null;
  voucherFree: Record<string, string>;
  facts: Record<string, OrderFacts>;
  paymentMethod: string | null;
  defaultBuyer: DefaultBuyer | null;
  submitLimit: number;
}

export const DEFAULT_ELIGIBLE: Record<string, string[]> = {
  shopee: ["Completed", "Order Received", "Delivered"],
  lazada: ["Confirmed", "Delivered"],
};
export const EXCLUDED_STATUSES = [
  "Cancelled",
  "Canceled",
  "Package Returned",
  "To Ship",
  "Shipped",
];
// Orders whose fiscal document exists must never be issued again.
export const NEVER_REISSUE = new Set(["lazada:530124445322445"]);

function parseJson<T>(value: string | undefined, fallback: T): T {
  if (!value || !value.trim()) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function bridgeConfig(env: Partial<BridgeEnv>): BridgeConfig {
  const rate = env.VN_BRIDGE_VAT_RATE?.trim();
  const rateNum = rate ? Number(rate) : NaN;
  const evidence = env.VN_BRIDGE_VAT_EVIDENCE_REF?.trim() || null;
  return {
    submitEnabled: env.VN_BRIDGE_SUBMIT === "1",
    eligible: parseJson(env.VN_BRIDGE_ELIGIBLE_STATUSES, DEFAULT_ELIGIBLE),
    // A rate without its evidence is not a confirmed rate.
    vatRate:
      [0, 5, 8, 10].includes(rateNum) && evidence ? rateNum : null,
    vatEvidenceRef: evidence,
    unit: env.VN_BRIDGE_UNIT?.trim() || null,
    voucherFree: parseJson(env.VN_BRIDGE_VOUCHER_FREE, {}),
    facts: parseJson(env.VN_BRIDGE_FACTS_JSON, {}),
    paymentMethod: env.VN_BRIDGE_PAYMENT_METHOD?.trim() || null,
    defaultBuyer: defaultBuyer(env.VN_BRIDGE_DEFAULT_BUYER),
    submitLimit: submitLimit(env.VN_BRIDGE_SUBMIT_LIMIT),
  };
}

function defaultBuyer(value: string | undefined): DefaultBuyer | null {
  const b = parseJson<Partial<DefaultBuyer> | null>(value, null);
  // A rule without its written source is not a rule.
  if (
    !b ||
    b.kind !== "consumer" ||
    typeof b.name !== "string" ||
    !b.name.trim() ||
    typeof b.evidence_ref !== "string" ||
    !b.evidence_ref.trim()
  )
    return null;
  return {
    kind: "consumer",
    name: b.name.trim(),
    address: typeof b.address === "string" ? b.address.trim() : "",
    evidence_ref: b.evidence_ref.trim(),
    ...(typeof b.address_waiver_ref === "string" && b.address_waiver_ref.trim()
      ? { address_waiver_ref: b.address_waiver_ref.trim() }
      : {}),
  };
}

export function submitLimit(value: string | undefined): number {
  const n = Number(value?.trim() || "1");
  return Number.isSafeInteger(n) && n >= 1 ? Math.min(n, MAX_SUBMIT_LIMIT) : 1;
}

const norm = (s: string | null | undefined) =>
  (s ?? "").trim().toLowerCase();

export type Category = "ready" | "held" | "already_documented" | "not_eligible";

export interface Candidate {
  key: string;
  channel: string;
  order_id: string;
  status: string | null;
  total_amount: number | null;
  category: Category;
  reasons: string[];
  document?: { id: string; state: string; invoice_no: string | null };
  order?: ManualOrder;
}

export function classify(
  row: MarketplaceRow,
  docs: DocumentLink[],
  cfg: BridgeConfig,
): Candidate {
  const channel = norm(row.marketplace);
  const key = `${channel}:${row.order_id}`;
  const base = {
    key,
    channel,
    order_id: row.order_id,
    status: row.status,
    total_amount: row.total_amount,
  };
  // Link: same order id, and same channel or a document without a channel.
  const doc = docs.find(
    (d) =>
      d.source_order_id === row.order_id &&
      (d.channel === null || d.channel === channel),
  );
  if (doc)
    return {
      ...base,
      category: "already_documented",
      reasons: [doc.invoice_no ? "invoice_issued" : `document_${doc.state}`],
      document: { id: doc.id, state: doc.state, invoice_no: doc.invoice_no },
    };
  if (NEVER_REISSUE.has(key))
    return { ...base, category: "already_documented", reasons: ["never_reissue_lock"] };
  const status = norm(row.status);
  if (EXCLUDED_STATUSES.some((s) => norm(s) === status))
    return { ...base, category: "not_eligible", reasons: [`status_excluded:${row.status}`] };
  const eligible = (cfg.eligible[channel] ?? []).map(norm);
  if (!eligible.includes(status))
    return {
      ...base,
      category: "not_eligible",
      reasons: [`status_not_in_eligible_list:${row.status ?? "null"}`],
    };

  const missing: string[] = [];
  const items = parseJson<Array<{ name?: string; sku?: string; quantity?: number }>>(
    row.items_json ?? undefined,
    [],
  );
  if (!items.length) missing.push("items");
  if (!row.total_amount || row.total_amount <= 0) missing.push("total_amount");
  if (!row.created_at) missing.push("created_at");
  if (items.length > 1) missing.push("per_item_gross_multi_item");
  else if (items.length === 1 && !cfg.voucherFree[key])
    missing.push("voucher_shipping_evidence");
  const facts = cfg.facts[key] ?? {};
  // Per-order verified buyer first; otherwise the provider's default rule.
  const buyer = facts.buyer?.name ? facts.buyer : cfg.defaultBuyer;
  if (!buyer?.name) missing.push("buyer_identity");
  else if (!buyer.address && !(buyer === cfg.defaultBuyer && cfg.defaultBuyer?.address_waiver_ref))
    missing.push(buyer === cfg.defaultBuyer ? "buyer_address_unconfirmed" : "buyer_identity");
  const paymentMethod = facts.payment_method || cfg.paymentMethod;
  if (!paymentMethod) missing.push("payment_method");
  if (cfg.vatRate === null) missing.push("vat_rate_unconfirmed");
  if (!cfg.unit) missing.push("unit");
  if (missing.length) return { ...base, category: "held", reasons: missing };

  const item = items[0]!;
  const candidate = {
    source_order_id: row.order_id,
    channel,
    source_evidence_ref:
      `${BRIDGE_EVIDENCE_PREFIX}${row.source_ref}; order ${row.order_id}; ${cfg.voucherFree[key]}` +
      (buyer === cfg.defaultBuyer ? `; buyer rule: ${cfg.defaultBuyer!.evidence_ref}` : ""),
    captured_at: new Date(row.created_at! * 1000).toISOString(),
    currency: "VND",
    buyer: {
      kind: buyer!.kind,
      name: buyer!.name,
      address: buyer!.address,
      ...("tax_code" in buyer! && buyer.tax_code ? { tax_code: buyer.tax_code } : {}),
      ...(buyer === cfg.defaultBuyer && cfg.defaultBuyer!.address_waiver_ref
        ? { address_waiver_ref: cfg.defaultBuyer!.address_waiver_ref }
        : {}),
    },
    payment_method: paymentMethod,
    items: [
      {
        sku: item.sku,
        name: item.name,
        unit: cfg.unit,
        quantity: item.quantity,
        gross_amount: row.total_amount,
        vat_rate: cfg.vatRate,
        vat_evidence_ref: cfg.vatEvidenceRef,
      },
    ],
    shipping_gross: 0,
    shipping_discount: 0,
    total_gross: row.total_amount,
  };
  try {
    return { ...base, category: "ready", reasons: [], order: normalizeOrder(candidate) };
  } catch (e) {
    return {
      ...base,
      category: "held",
      reasons: [`validation:${e instanceof Error ? e.message : "invalid"}`],
    };
  }
}

export function summarize(candidates: Candidate[], cfg: BridgeConfig) {
  const bucket = (c: Category) => {
    const list = candidates.filter((x) => x.category === c);
    return {
      count: list.length,
      total_vnd: list.reduce((s, x) => s + (x.total_amount ?? 0), 0),
    };
  };
  const heldByReason: Record<string, { count: number; total_vnd: number }> = {};
  for (const c of candidates.filter((x) => x.category === "held"))
    for (const r of c.reasons) {
      const g = (heldByReason[r] ??= { count: 0, total_vnd: 0 });
      g.count++;
      g.total_vnd += c.total_amount ?? 0;
    }
  return {
    submit_enabled: cfg.submitEnabled,
    submit_limit: cfg.submitLimit,
    orders: candidates.length,
    ready: bucket("ready"),
    held: { ...bucket("held"), by_missing_fact: heldByReason },
    already_documented: bucket("already_documented"),
    not_eligible: bucket("not_eligible"),
  };
}

export async function candidateReport(env: BridgeEnv) {
  const cfg = bridgeConfig(env);
  const [orders, docs] = await Promise.all([
    env.DB.prepare(
      `SELECT marketplace, shop_id, order_id, created_at, status, total_amount, items_json, source_ref
         FROM vn_marketplace_orders ORDER BY marketplace, created_at, order_id`,
    ).all<MarketplaceRow>(),
    env.DB.prepare(
      `SELECT id, source, source_order_id, state, invoice_no,
              COALESCE(json_extract(normalized_order_json,'$.channel'),
                       CASE WHEN source LIKE 'manual_%' THEN substr(source, 8) END) AS channel
         FROM vn_einvoice_documents`,
    ).all<DocumentLink>(),
  ]);
  const candidates = (orders.results ?? []).map((r) =>
    classify(r, docs.results ?? [], cfg),
  );
  return { ok: true, summary: summarize(candidates, cfg), candidates };
}

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

export async function bridgeRoutes(
  request: Request,
  env: BridgeEnv & { ERP_RUN_SECRET?: string },
): Promise<Response> {
  if (
    !env.ERP_RUN_SECRET ||
    request.headers.get("authorization") !== `Bearer ${env.ERP_RUN_SECRET}`
  )
    return json({ ok: false, error: "unauthorized" }, 401);
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/bridge/marketplace/candidates")
    return json(await candidateReport(env));
  if (request.method === "POST" && url.pathname === "/bridge/marketplace/submit") {
    // Owner gate first: with VN_BRIDGE_SUBMIT != 1 nothing is read or sent.
    if (!bridgeConfig(env).submitEnabled)
      return json({ ok: false, error: "bridge_submit_disabled" }, 409);
    const asked = url.searchParams.get("limit");
    return json(await submitRun(env as BridgeEnv & ManualEnv, asked ? Number(asked) : undefined));
  }
  return json({ ok: false, error: "not_found" }, 404);
}

export interface SubmitOutcome {
  key: string;
  document_id?: string;
  display_status?: string;
  invoice_no?: string | null;
  state?: string;
  error?: string;
}

// One unattended run: finish this bridge's own unreleased drafts first, then
// take new READY candidates, never more than the limit in total. Each order is
// created exactly as POST /manual/orders creates it (Ikey preflight readback
// before any import), then released by BRIDGE_ACTOR through processManual
// (draft refresh, issueInvoices, readback verify, PDF/XML archive).
export async function submitRun(
  env: BridgeEnv & ManualEnv,
  askedLimit?: number,
) {
  const cfg = bridgeConfig(env);
  if (!cfg.submitEnabled) return { ok: false, error: "bridge_submit_disabled" };
  const limit =
    askedLimit !== undefined && Number.isSafeInteger(askedLimit) && askedLimit >= 1
      ? Math.min(askedLimit, cfg.submitLimit)
      : cfg.submitLimit;
  const outcomes: SubmitOutcome[] = [];

  const pending = await env.DB.prepare(
    `SELECT * FROM vn_einvoice_documents
      WHERE workflow='manual' AND state='received' AND provider_invoice_status=0
        AND provider_phase='draft' AND transfer_at IS NULL
        AND json_extract(normalized_order_json,'$.source_evidence_ref') LIKE ?
      ORDER BY created_at LIMIT ?`,
  )
    .bind(`${BRIDGE_EVIDENCE_PREFIX}%`, limit)
    .all<ManualRow>();
  for (const row of pending.results ?? []) {
    const order = JSON.parse(row.normalized_order_json) as ManualOrder;
    outcomes.push(await release(env, `${order.channel}:${order.source_order_id}`, row.id));
  }

  if (outcomes.length < limit) {
    const report = await candidateReport(env);
    for (const c of report.candidates) {
      if (outcomes.length >= limit) break;
      if (c.category !== "ready" || !c.order) continue;
      if (NEVER_REISSUE.has(c.key)) continue; // classify already excludes it
      try {
        const created = await createManualOrder(env, c.order, BRIDGE_ACTOR);
        const doc = created.body.document as ReturnType<typeof publicManual> | null;
        if (created.status >= 300 || !doc || created.body.idempotent) {
          outcomes.push({
            key: c.key,
            document_id: doc?.id,
            error: String(created.body.error ?? (created.body.idempotent ? "existing_document" : "create_failed")),
          });
          continue;
        }
        outcomes.push(await release(env, c.key, doc.id));
      } catch (e) {
        outcomes.push({ key: c.key, error: e instanceof Error ? e.message.slice(0, 300) : "create_failed" });
      }
    }
  }
  return { ok: true, limit, processed: outcomes.length, outcomes };
}

async function release(
  env: BridgeEnv & ManualEnv,
  key: string,
  id: string,
): Promise<SubmitOutcome> {
  const row = await env.DB.prepare(
    "SELECT * FROM vn_einvoice_documents WHERE id=? AND workflow='manual'",
  )
    .bind(id)
    .first<ManualRow>();
  if (!row) return { key, document_id: id, error: "document_missing" };
  const order = JSON.parse(row.normalized_order_json) as ManualOrder;
  // Lock re-checked at the last step before issue, against the stored order.
  if (NEVER_REISSUE.has(`${order.channel}:${order.source_order_id}`))
    return { key, document_id: id, error: "never_reissue_lock" };
  // Only a verified, unreleased provider draft is released.
  if (row.state !== "received" || row.provider_invoice_status !== 0 || row.provider_phase !== "draft")
    return { key, document_id: id, state: row.state, display_status: publicManual(row).display_status, error: "verified_draft_required" };
  // Dated the day of issue (never backdated): finance rule 2026-12-02.
  const done = await processManual(env, id, BRIDGE_ACTOR, "issue_day");
  if (!done) return { key, document_id: id, error: "document_missing" };
  const view = publicManual(done);
  return {
    key,
    document_id: id,
    state: done.state,
    display_status: view.display_status,
    invoice_no: (done.invoice_no as string | null) ?? null,
  };
}

// Daily unattended run (Owner 2026-11-20). erp-order-vn queues the day's alarm
// at 22:00 Vietnam time; Tet loads vn_marketplace_orders and closes the alarm
// "completed" (shared D1 crm_sync_state). The next scheduled tick of this
// worker runs submitRun exactly once for that completed load. Gate first: with
// VN_BRIDGE_SUBMIT other than "1" nothing is read or sent. A load still in
// progress, or no completed load, means no run. submitRun keeps its limit,
// Ikey preflight readback and the never-reissue lock.
export const ORDER_LOAD_PREFIX = "erp-order-vn:";
export const DAILY_MARK_PREFIX = "vn-bridge-submit:";

export async function scheduledBridgeRun(env: BridgeEnv & ManualEnv) {
  if (!bridgeConfig(env).submitEnabled) return { ran: false, reason: "gate_off" };
  const working = await env.DB.prepare(
    `SELECT key FROM crm_sync_state
      WHERE key LIKE ? AND json_extract(value,'$.state')='working' LIMIT 1`,
  )
    .bind(`${ORDER_LOAD_PREFIX}%`)
    .first<{ key: string }>();
  if (working) return { ran: false, reason: "order_load_in_progress", load: working.key };
  const load = await env.DB.prepare(
    `SELECT key FROM crm_sync_state
      WHERE key LIKE ? AND json_extract(value,'$.state')='completed'
      ORDER BY key DESC LIMIT 1`,
  )
    .bind(`${ORDER_LOAD_PREFIX}%`)
    .first<{ key: string }>();
  if (!load) return { ran: false, reason: "no_completed_order_load" };
  const mark = DAILY_MARK_PREFIX + load.key.slice(ORDER_LOAD_PREFIX.length);
  const started = new Date().toISOString();
  // Claim before any provider call: one run per completed load, even if two
  // ticks overlap.
  const claimed = await env.DB.prepare(
    "INSERT OR IGNORE INTO crm_sync_state (key,value,updated_at) VALUES (?,?,?)",
  )
    .bind(mark, JSON.stringify({ state: "running", load: load.key, started_at: started }), Math.floor(Date.now() / 1000))
    .run();
  if (!claimed.meta.changes) return { ran: false, reason: "already_ran_for_load", load: load.key };
  let result: Awaited<ReturnType<typeof submitRun>> | { ok: false; error: string };
  try {
    result = await submitRun(env);
  } catch (e) {
    result = { ok: false, error: e instanceof Error ? e.message.slice(0, 300) : "submit_failed" };
  }
  await env.DB.prepare("UPDATE crm_sync_state SET value=?, updated_at=? WHERE key=?")
    .bind(
      JSON.stringify({
        state: result.ok ? "done" : "failed",
        load: load.key,
        started_at: started,
        finished_at: new Date().toISOString(),
        result,
      }),
      Math.floor(Date.now() / 1000),
      mark,
    )
    .run();
  return { ran: true, load: load.key, ...result };
}
