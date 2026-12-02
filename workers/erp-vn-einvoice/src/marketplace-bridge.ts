// Vietnam marketplace orders (vn_marketplace_orders) -> candidate ManualOrder.
// Read-only: this module never calls EasyInvoice and never writes to D1.
// A fact the table does not hold is never invented: the candidate is HELD and
// names the missing fact. Provider drafts stay off behind VN_BRIDGE_SUBMIT.
import { normalizeOrder, type ManualOrder } from "./manual-order";

export interface BridgeEnv {
  DB: D1Database;
  VN_BRIDGE_SUBMIT?: string;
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

export interface BridgeConfig {
  submitEnabled: boolean;
  eligible: Record<string, string[]>;
  vatRate: number | null;
  vatEvidenceRef: string | null;
  unit: string | null;
  voucherFree: Record<string, string>;
  facts: Record<string, OrderFacts>;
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
  };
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
  if (!facts.buyer?.name || !facts.buyer?.address)
    missing.push("buyer_identity");
  if (!facts.payment_method) missing.push("payment_method");
  if (cfg.vatRate === null) missing.push("vat_rate_unconfirmed");
  if (!cfg.unit) missing.push("unit");
  if (missing.length) return { ...base, category: "held", reasons: missing };

  const item = items[0]!;
  const candidate = {
    source_order_id: row.order_id,
    channel,
    source_evidence_ref: `${row.source_ref}; order ${row.order_id}; ${cfg.voucherFree[key]}`,
    captured_at: new Date(row.created_at! * 1000).toISOString(),
    currency: "VND",
    buyer: facts.buyer,
    payment_method: facts.payment_method,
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
    // Owner gate: no provider draft from marketplace orders until approved.
    if (!bridgeConfig(env).submitEnabled)
      return json({ ok: false, error: "bridge_submit_disabled" }, 409);
    // Even with the gate open, submission is not built yet: drafts go through
    // POST /manual/orders with a named actor, one verified order at a time.
    return json({ ok: false, error: "bridge_submit_not_built" }, 501);
  }
  return json({ ok: false, error: "not_found" }, 404);
}
