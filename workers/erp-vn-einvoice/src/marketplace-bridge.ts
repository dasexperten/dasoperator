// Vietnam marketplace orders (vn_marketplace_orders) -> ManualOrder -> issued
// e-invoice. The candidate report is read-only. A fact the table or config does
// not hold is never invented: the candidate is HELD and names the missing fact.
// Issuance (Owner 2026-11-20 / 2026-12-02: unattended, no release button) runs
// only behind VN_BRIDGE_SUBMIT=1, at most VN_BRIDGE_SUBMIT_LIMIT orders per run,
// through the same create/process/release path as POST /manual/orders.
import { normalizeOrder, type ManualOrder } from "./manual-order";
import {
  allocateLines,
  fromDbRow,
  itemsMatchOrder,
  MAX_FINANCE_ROWS,
  sameFinance,
  toDbRow,
  validateFinanceRow,
  type FinanceDbRow,
  type FinanceRow,
} from "./marketplace-finance";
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
  action?: string | null;
}

// A marketplace status after which an issued invoice no longer matches the
// sale: the goods came back or the order was undone. The invoice then needs an
// adjustment or replacement (reason code 5 returned goods / 13 issued in
// error); nothing is sent by itself, the finance seat confirms each one.
export const RETURN_AFTER_INVOICE = /return|refund|cancel|trả hàng|hoàn tiền|hủy|huỷ|lost|fail/i;
const CORRECTION_ACTIONS = new Set(["adjust", "replace", "cancel"]);

export function correctionNeeded(
  docs: DocumentLink[],
  channel: string,
  orderId: string,
  status: string | null,
): boolean {
  if (!status || !RETURN_AFTER_INVOICE.test(status)) return false;
  const own = docs.filter(
    (d) => d.source_order_id === orderId && (d.channel === null || d.channel === channel),
  );
  const issued = own.some((d) => (d.action ?? "issue") === "issue" && Boolean(d.invoice_no));
  const corrected = own.some((d) => CORRECTION_ACTIONS.has(d.action ?? ""));
  return issued && !corrected;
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
  tiktok: ["DELIVERED", "COMPLETED"],
};
export const PROMO_SAMPLE_VAT_EVIDENCE_REF =
  "Khoản 2 Điều 6 Nghị định 181/2025/NĐ-CP; Điều 8 Nghị định 81/2018/NĐ-CP; khoản 3 Điều 1 Nghị định 128/2024/NĐ-CP (Owner 16.12.2026, Variant A)";
export interface TikTokOrderRow {
  shop_code: string;
  order_id: string;
  status: string;
  created_at: number;
  updated_at: number;
  currency: string | null;
  total_amount: string | null;
  line_items: string;
  payment_json: string | null;
}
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
  // Where the invoice amount comes from: the per-order finance breakdown, or
  // the buyer payment of an order evidenced voucher- and shipping-free.
  amount_source?: "finance" | "voucher_free";
  order?: ManualOrder;
  // The order was returned or undone after its invoice was issued.
  correction_needed?: boolean;
}

export function linkedDocument(
  docs: DocumentLink[],
  channel: string,
  orderId: string,
): DocumentLink | undefined {
  // Link: same order id, and same channel or a document without a channel.
  return docs.find(
    (d) =>
      d.source_order_id === orderId &&
      (d.channel === null || d.channel === channel),
  );
}

export function classify(
  row: MarketplaceRow,
  docs: DocumentLink[],
  cfg: BridgeConfig,
  finance?: FinanceRow,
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
  const doc = linkedDocument(docs, channel, row.order_id);
  if (doc) {
    const correction = correctionNeeded(docs, channel, row.order_id, row.status);
    return {
      ...base,
      category: "already_documented",
      reasons: correction
        ? ["returned_after_invoice"]
        : [doc.invoice_no ? "invoice_issued" : `document_${doc.state}`],
      document: { id: doc.id, state: doc.state, invoice_no: doc.invoice_no },
      ...(correction ? { correction_needed: true } : {}),
    };
  }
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
  // With a finance row the amount is merchandise minus seller-funded discount;
  // the buyer payment is used only for an order evidenced voucher-free.
  if (!finance && (!row.total_amount || row.total_amount <= 0)) missing.push("total_amount");
  if (!row.created_at) missing.push("created_at");
  if (finance) {
    if (items.length && !itemsMatchOrder(finance.items, items))
      missing.push("finance_items_mismatch");
    else if (finance.merchandise_gross - finance.seller_discount <= 0)
      missing.push("finance_invoice_total_zero");
  } else if (items.length > 1) missing.push("per_item_gross_multi_item");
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

  const lineOf = (sku: string | undefined, name: string | undefined, quantity: number | undefined, gross: number | null) => ({
    sku,
    name,
    unit: cfg.unit,
    quantity,
    gross_amount: gross,
    vat_rate: cfg.vatRate,
    vat_evidence_ref: cfg.vatEvidenceRef,
  });
  const lines = finance
    ? allocateLines(finance.items, finance.seller_discount).map((x) =>
        lineOf(x.sku, x.name, x.quantity, x.gross_amount),
      )
    : [lineOf(items[0]!.sku, items[0]!.name, items[0]!.quantity, row.total_amount)];
  const amountEvidence = finance
    ? `finance ${finance.source_ref}; merchandise ${finance.merchandise_gross} - seller-funded ${finance.seller_discount} VND` +
      (finance.seller_funded_evidence ? ` (${finance.seller_funded_evidence})` : "")
    : cfg.voucherFree[key];
  const candidate = {
    source_order_id: row.order_id,
    channel,
    source_evidence_ref:
      `${BRIDGE_EVIDENCE_PREFIX}${row.source_ref}; order ${row.order_id}; ${amountEvidence}` +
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
    items: lines,
    // Shipping is never on the invoice (finance rule 2026-12-02).
    shipping_gross: 0,
    shipping_discount: 0,
    total_gross: finance
      ? finance.merchandise_gross - finance.seller_discount
      : row.total_amount,
  };
  const amount_source = finance ? ("finance" as const) : ("voucher_free" as const);
  try {
    return { ...base, category: "ready", reasons: [], amount_source, order: normalizeOrder(candidate) };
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
    returned_after_invoice: (() => {
      const list = candidates.filter((x) => x.correction_needed);
      return {
        count: list.length,
        total_vnd: list.reduce((s, x) => s + (x.total_amount ?? 0), 0),
        orders: list.map((x) => ({
          key: x.key,
          status: x.status,
          invoice_no: x.document?.invoice_no ?? null,
        })),
      };
    })(),
  };
}

async function loadDocuments(DB: D1Database): Promise<DocumentLink[]> {
  const docs = await DB.prepare(
    `SELECT id, source, source_order_id, state, invoice_no, action,
            COALESCE(json_extract(normalized_order_json,'$.channel'),
                     CASE WHEN source LIKE 'manual_%' THEN substr(source, 8) END) AS channel
       FROM vn_einvoice_documents`,
  ).all<DocumentLink>();
  return docs.results ?? [];
}

export async function loadFinance(DB: D1Database): Promise<Map<string, FinanceRow>> {
  const rows = await DB.prepare(
    "SELECT * FROM vn_marketplace_order_finance",
  ).all<FinanceDbRow>();
  const map = new Map<string, FinanceRow>();
  for (const r of rows.results ?? []) {
    try {
      map.set(`${r.marketplace}:${r.order_id}`, fromDbRow(r));
    } catch {
      // An unreadable stored row is no evidence: the order stays held.
    }
  }
  return map;
}

const parseVndInt = (v: unknown): number | null => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && Math.round(n) === n && n >= 0 ? n : null;
};

export function classifyTikTok(
  row: TikTokOrderRow,
  docs: DocumentLink[],
  cfg: BridgeConfig,
): Candidate {
  const channel = "tiktok";
  const key = `${channel}:${row.order_id}`;
  const buyerPaid = parseVndInt(row.total_amount);
  const base = {
    key,
    channel,
    order_id: row.order_id,
    status: row.status,
    total_amount: buyerPaid,
  };
  const doc = linkedDocument(docs, channel, row.order_id);
  if (doc) {
    const correction = correctionNeeded(docs, channel, row.order_id, row.status);
    return {
      ...base,
      category: "already_documented",
      reasons: correction
        ? ["returned_after_invoice"]
        : [doc.invoice_no ? "invoice_issued" : `document_${doc.state}`],
      document: { id: doc.id, state: doc.state, invoice_no: doc.invoice_no },
      ...(correction ? { correction_needed: true } : {}),
    };
  }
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
  const rawItems = parseJson<
    Array<{
      seller_sku?: string;
      product_name?: string;
      quantity?: number;
      original_price?: string | number | null;
      seller_discount?: string | number | null;
      platform_discount?: string | number | null;
      sale_price?: string | number | null;
    }>
  >(row.line_items, []);
  if (!rawItems.length) missing.push("items");
  if (!row.created_at) missing.push("created_at");
  const payment = parseJson<Record<string, unknown> | null>(row.payment_json ?? undefined, null);
  if (!payment) missing.push("tiktok_payment_missing");

  const facts = cfg.facts[key] ?? {};
  const buyer = facts.buyer?.name ? facts.buyer : cfg.defaultBuyer;
  if (!buyer?.name) missing.push("buyer_identity");
  else if (!buyer.address && !(buyer === cfg.defaultBuyer && cfg.defaultBuyer?.address_waiver_ref))
    missing.push(buyer === cfg.defaultBuyer ? "buyer_address_unconfirmed" : "buyer_identity");
  const paymentMethod = facts.payment_method || cfg.paymentMethod;
  if (!paymentMethod) missing.push("payment_method");
  if (!cfg.unit) missing.push("unit");
  if (missing.length) return { ...base, category: "held", reasons: missing };

  const payTotal = parseVndInt(payment!.total_amount);
  const paySub = parseVndInt(payment!.sub_total ?? 0);
  const isPromoSample = payTotal === 0 && paySub === 0;

  // Group TikTok line_items by SKU (API v202309 emits 1 line_item per unit).
  const grouped = new Map<
    string,
    { sku: string; name: string; quantity: number; unit_price_original: number }
  >();
  for (const it of rawItems) {
    const sku = String(it.seller_sku ?? "").trim();
    const name = String(it.product_name ?? "").trim();
    const qty = Number(it.quantity ?? 1);
    const orig = isPromoSample ? 0 : parseVndInt(it.original_price);
    if (!sku || !name || !Number.isSafeInteger(qty) || qty < 1 || (!isPromoSample && orig === null)) {
      return { ...base, category: "held", reasons: ["tiktok_item_fields_missing"] };
    }
    const gKey = `${sku}|${orig ?? 0}`;
    const cur = grouped.get(gKey);
    if (cur) cur.quantity += qty;
    else grouped.set(gKey, { sku, name, quantity: qty, unit_price_original: orig ?? 0 });
  }
  const financeItems = [...grouped.values()];

  const buyerObj = {
    kind: buyer!.kind,
    name: buyer!.name,
    address: buyer!.address,
    ...("tax_code" in buyer! && buyer.tax_code ? { tax_code: buyer.tax_code } : {}),
    ...(buyer === cfg.defaultBuyer && cfg.defaultBuyer!.address_waiver_ref
      ? { address_waiver_ref: cfg.defaultBuyer!.address_waiver_ref }
      : {}),
  };

  let candidate: Record<string, unknown>;
  if (isPromoSample) {
    candidate = {
      source_order_id: row.order_id,
      channel,
      source_evidence_ref:
        `${BRIDGE_EVIDENCE_PREFIX}tiktok_shop_orders:${row.shop_code}; order ${row.order_id}; promo_sample 0 VND (Owner 16.12.2026 Variant A)` +
        (buyer === cfg.defaultBuyer ? `; buyer rule: ${cfg.defaultBuyer!.evidence_ref}` : ""),
      captured_at: new Date(row.created_at * 1000).toISOString(),
      currency: "VND",
      buyer: buyerObj,
      payment_method: paymentMethod,
      items: financeItems.map((x) => ({
        sku: x.sku,
        name: `${x.name} (Hàng mẫu không thu tiền)`,
        unit: cfg.unit,
        quantity: x.quantity,
        gross_amount: 0,
        vat_rate: 0,
        vat_evidence_ref: PROMO_SAMPLE_VAT_EVIDENCE_REF,
      })),
      shipping_gross: 0,
      shipping_discount: 0,
      total_gross: 0,
      promo_sample: true,
    };
  } else {
    if (cfg.vatRate === null) return { ...base, category: "held", reasons: ["vat_rate_unconfirmed"] };
    const merchGross = parseVndInt(payment!.original_total_product_price);
    const sellerDisc = parseVndInt(payment!.seller_discount ?? 0);
    const platDisc = parseVndInt(payment!.platform_discount ?? 0);
    if (merchGross === null || sellerDisc === null || platDisc === null) {
      return { ...base, category: "held", reasons: ["tiktok_payment_fields_invalid"] };
    }
    const itemsSum = financeItems.reduce((s, x) => s + x.unit_price_original * x.quantity, 0);
    if (itemsSum !== merchGross) {
      return { ...base, category: "held", reasons: ["tiktok_items_gross_mismatch"] };
    }
    const invoiceGross = merchGross - sellerDisc;
    if (invoiceGross <= 0) {
      return { ...base, category: "held", reasons: ["finance_invoice_total_zero"] };
    }
    const lines = allocateLines(financeItems, sellerDisc).map((x) => ({
      sku: x.sku,
      name: x.name,
      unit: cfg.unit,
      quantity: x.quantity,
      gross_amount: x.gross_amount,
      vat_rate: cfg.vatRate,
      vat_evidence_ref: cfg.vatEvidenceRef,
    }));
    candidate = {
      source_order_id: row.order_id,
      channel,
      source_evidence_ref:
        `${BRIDGE_EVIDENCE_PREFIX}tiktok_shop_orders:${row.shop_code}; order ${row.order_id}; ` +
        `finance TikTok API payment_json; merchandise ${merchGross} - seller-funded ${sellerDisc} VND (platform_discount ${platDisc} VND not deducted)` +
        (buyer === cfg.defaultBuyer ? `; buyer rule: ${cfg.defaultBuyer!.evidence_ref}` : ""),
      captured_at: new Date(row.created_at * 1000).toISOString(),
      currency: "VND",
      buyer: buyerObj,
      payment_method: paymentMethod,
      items: lines,
      shipping_gross: 0,
      shipping_discount: 0,
      total_gross: invoiceGross,
    };
  }

  try {
    return {
      ...base,
      category: "ready",
      reasons: [],
      amount_source: "finance",
      order: normalizeOrder(candidate),
    };
  } catch (e) {
    return {
      ...base,
      category: "held",
      reasons: [`validation:${e instanceof Error ? e.message : "invalid"}`],
    };
  }
}

export async function candidateReport(env: BridgeEnv) {
  const cfg = bridgeConfig(env);
  const loadTikTok = async (): Promise<TikTokOrderRow[]> => {
    try {
      const r = await env.DB.prepare(
        `SELECT shop_code, order_id, status, created_at, updated_at, currency, total_amount, line_items, payment_json
           FROM tiktok_shop_orders ORDER BY created_at, order_id`,
      ).all<TikTokOrderRow>();
      return r.results ?? [];
    } catch {
      return [];
    }
  };
  const [orders, tiktokOrders, docs, finance] = await Promise.all([
    env.DB.prepare(
      `SELECT marketplace, shop_id, order_id, created_at, status, total_amount, items_json, source_ref
         FROM vn_marketplace_orders ORDER BY marketplace, created_at, order_id`,
    ).all<MarketplaceRow>(),
    loadTikTok(),
    loadDocuments(env.DB),
    loadFinance(env.DB),
  ]);
  const candidates = [
    ...(orders.results ?? []).map((r) =>
      classify(r, docs, cfg, finance.get(`${norm(r.marketplace)}:${r.order_id}`)),
    ),
    ...tiktokOrders.map((r) => classifyTikTok(r, docs, cfg)),
  ];
  return { ok: true, summary: summarize(candidates, cfg), candidates };
}

export interface FinanceOutcome {
  index: number;
  key?: string;
  accepted: boolean;
  status?: "inserted" | "updated" | "unchanged";
  reason?: string;
}

// POST /bridge/marketplace/finance: one outcome per row, accepted or rejected
// with its reason. A row whose order already has a fiscal document (or the
// never-reissue lock) is never changed: the issued invoice stays the truth.
export async function financeUpsert(env: BridgeEnv, body: unknown) {
  const rows = (body as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows) || !rows.length) return { ok: false, error: "rows_required" };
  if (rows.length > MAX_FINANCE_ROWS) return { ok: false, error: "too_many_rows", max: MAX_FINANCE_ROWS };
  const docs = await loadDocuments(env.DB);
  const now = new Date().toISOString();
  const outcomes: FinanceOutcome[] = [];
  for (const [index, raw] of rows.entries()) {
    let r: FinanceRow;
    try {
      r = validateFinanceRow(raw);
    } catch (e) {
      outcomes.push({ index, accepted: false, reason: e instanceof Error ? e.message : "invalid" });
      continue;
    }
    const key = `${r.marketplace}:${r.order_id}`;
    const reject = (reason: string) => outcomes.push({ index, key, accepted: false, reason });
    const orders = await env.DB.prepare(
      "SELECT items_json FROM vn_marketplace_orders WHERE marketplace=? AND order_id=?",
    )
      .bind(r.marketplace, r.order_id)
      .all<{ items_json: string | null }>();
    const found = orders.results ?? [];
    if (!found.length) { reject("order_not_found"); continue; }
    if (found.length > 1) { reject("order_ambiguous"); continue; }
    let orderItems: Array<{ sku?: unknown; quantity?: unknown }> = [];
    try {
      orderItems = JSON.parse(found[0]!.items_json ?? "[]");
    } catch {
      orderItems = [];
    }
    if (!Array.isArray(orderItems) || !orderItems.length) { reject("order_items_missing"); continue; }
    if (!itemsMatchOrder(r.items, orderItems)) { reject("items_mismatch_order"); continue; }
    const existing = await env.DB.prepare(
      "SELECT * FROM vn_marketplace_order_finance WHERE marketplace=? AND order_id=?",
    )
      .bind(r.marketplace, r.order_id)
      .first<FinanceDbRow>();
    const same = existing ? sameFinance(fromDbRow(existing), r) : false;
    const doc = linkedDocument(docs, r.marketplace, r.order_id);
    const locked = NEVER_REISSUE.has(key);
    if (existing && (doc || locked)) {
      if (same) outcomes.push({ index, key, accepted: true, status: "unchanged" });
      else reject(locked ? "never_reissue_lock" : doc!.invoice_no ? "invoice_already_issued" : `document_exists:${doc!.state}`);
      continue;
    }
    const d = toDbRow(r, now);
    await env.DB.prepare(
      `INSERT INTO vn_marketplace_order_finance
         (marketplace, order_id, merchandise_gross, seller_discount, platform_discount,
          buyer_shipping, shipping_rebate, fees, payout, items_json, seller_funded_evidence,
          source_ref, read_by, read_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (marketplace, order_id) DO UPDATE SET
         merchandise_gross=excluded.merchandise_gross, seller_discount=excluded.seller_discount,
         platform_discount=excluded.platform_discount, buyer_shipping=excluded.buyer_shipping,
         shipping_rebate=excluded.shipping_rebate, fees=excluded.fees, payout=excluded.payout,
         items_json=excluded.items_json, seller_funded_evidence=excluded.seller_funded_evidence,
         source_ref=excluded.source_ref, read_by=excluded.read_by, read_at=excluded.read_at,
         updated_at=excluded.updated_at`,
    )
      .bind(
        d.marketplace, d.order_id, d.merchandise_gross, d.seller_discount, d.platform_discount,
        d.buyer_shipping, d.shipping_rebate, d.fees, d.payout, d.items_json, d.seller_funded_evidence,
        d.source_ref, d.read_by, d.read_at, d.updated_at,
      )
      .run();
    outcomes.push({ index, key, accepted: true, status: !existing ? "inserted" : same ? "unchanged" : "updated" });
  }
  return {
    ok: true,
    accepted: outcomes.filter((x) => x.accepted).length,
    rejected: outcomes.filter((x) => !x.accepted).length,
    outcomes,
  };
}

async function financeRead(env: BridgeEnv, url: URL) {
  const orderId = url.searchParams.get("order_id")?.trim();
  const marketplace = url.searchParams.get("marketplace")?.trim().toLowerCase();
  const rows = orderId
    ? await env.DB.prepare(
        `SELECT * FROM vn_marketplace_order_finance
          WHERE order_id=? AND (? IS NULL OR marketplace=?)`,
      )
        .bind(orderId, marketplace || null, marketplace || null)
        .all<FinanceDbRow>()
    : await env.DB.prepare(
        "SELECT * FROM vn_marketplace_order_finance ORDER BY updated_at DESC LIMIT 100",
      ).all<FinanceDbRow>();
  return { ok: true, rows: (rows.results ?? []).map(fromDbRow) };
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
  if (url.pathname === "/bridge/marketplace/finance") {
    if (request.method === "GET") return json(await financeRead(env, url));
    if (request.method === "POST") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json({ ok: false, error: "invalid_json" }, 400);
      }
      const result = await financeUpsert(env, body);
      return json(result, result.ok ? 200 : 400);
    }
  }
  if (request.method === "POST" && url.pathname === "/bridge/marketplace/submit-load") {
    if (!bridgeConfig(env).submitEnabled)
      return json({ ok: false, error: "bridge_submit_disabled" }, 409);
    let body: any;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "invalid_json" }, 400);
    }
    const result = await submitForLoad(env as BridgeEnv & ManualEnv, body?.load, Number(body?.limit ?? OWNER_BATCH));
    return json(result, result.ok ? 200 : "status" in result ? (result.status as number) : 409);
  }
  if (request.method === "POST" && url.pathname === "/bridge/marketplace/submit") {
    // Owner gate first: with VN_BRIDGE_SUBMIT != 1 nothing is read or sent.
    if (!bridgeConfig(env).submitEnabled)
      return json({ ok: false, error: "bridge_submit_disabled" }, 409);
    const asked = url.searchParams.get("limit");
    const channel = url.searchParams.get("channel")?.trim().toLowerCase() || undefined;
    const kind = url.searchParams.get("kind")?.trim().toLowerCase() || undefined;
    return json(
      await submitRun(
        env as BridgeEnv & ManualEnv,
        asked ? Number(asked) : undefined,
        { channel, kind: kind === "paid" || kind === "sample" ? kind : undefined },
      ),
    );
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
  filter?: { channel?: string; kind?: "paid" | "sample" },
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
      if (filter?.channel && c.channel !== filter.channel) continue;
      if (filter?.kind === "paid" && c.order.promo_sample) continue;
      if (filter?.kind === "sample" && !c.order.promo_sample) continue;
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

// Independent TikTok Shop hourly auto-issuance (Owner 2026-12-18):
// TikTok orders + payment_json sync via erp-tiktok-shop API (not erp-order-vn),
// so ready TikTok orders are issued directly on each hourly tick (capped at 3
// per tick to stay well inside Worker wall-clock limits).
export const TIKTOK_CRON_BATCH = 3;
export async function scheduledTikTokBridgeRun(env: BridgeEnv & ManualEnv) {
  if (!bridgeConfig(env).submitEnabled) return { ran: false, reason: "gate_off" };
  try {
    const res = await submitRun(env, TIKTOK_CRON_BATCH, { channel: "tiktok" });
    if (!res.ok) return { ran: false, error: res.error };
    return { ran: res.processed > 0, processed: res.processed };
  } catch (e) {
    return { ran: false, error: e instanceof Error ? e.message.slice(0, 300) : "tiktok_submit_failed" };
  }
}

// Owner button (2 Dec 2026): right after a completed owner-pressed load the
// Mac transport issues that load's invoices now, in small batches so no HTTP
// call is cut off (one call issuing ~15 was cut at ~8). It takes the same
// per-load mark as scheduledBridgeRun, so one load is issued by one path only:
// the hourly tick skips a load this route has started, and this route waits
// for a load the tick has started. A batch with no successful issue ends the
// load, so an order that keeps failing is never retried in a loop.
export const OWNER_BATCH = 3;
export const OWNER_ACTOR_MARK = "owner-button";

export async function submitForLoad(
  env: BridgeEnv & ManualEnv,
  load: unknown,
  askedLimit: number,
): Promise<
  | { ok: true; done: boolean; load: string; processed: number; outcomes: SubmitOutcome[] }
  | { ok: false; error: string; status?: number }
> {
  if (!bridgeConfig(env).submitEnabled) return { ok: false, error: "bridge_submit_disabled" };
  if (typeof load !== "string" || !/^erp-order-vn:\d{4}-\d{2}-\d{2}(:owner-\d{13})?$/.test(load))
    return { ok: false, error: "load_key_required", status: 422 };
  const row = await env.DB.prepare("SELECT value FROM crm_sync_state WHERE key=?")
    .bind(load)
    .first<{ value: string }>();
  if (!row) return { ok: false, error: "load_not_found", status: 404 };
  if (JSON.parse(row.value).state !== "completed")
    return { ok: false, error: "load_not_completed", status: 409 };
  const limit = Math.min(
    Number.isSafeInteger(askedLimit) && askedLimit >= 1 ? askedLimit : OWNER_BATCH,
    OWNER_BATCH,
  );
  const mark = DAILY_MARK_PREFIX + load.slice(ORDER_LOAD_PREFIX.length);
  const now = () => Math.floor(Date.now() / 1000);
  await env.DB.prepare("INSERT OR IGNORE INTO crm_sync_state (key,value,updated_at) VALUES (?,?,?)")
    .bind(mark, JSON.stringify({ state: "running", by: OWNER_ACTOR_MARK, load, started_at: new Date().toISOString(), outcomes: [] }), now())
    .run();
  const markRow = await env.DB.prepare("SELECT value FROM crm_sync_state WHERE key=?")
    .bind(mark)
    .first<{ value: string }>();
  const state = JSON.parse(markRow!.value);
  if (state.state !== "running" || state.by !== OWNER_ACTOR_MARK) {
    if (state.state === "running") return { ok: false, error: "load_issuing_elsewhere", status: 409 };
    const outcomes: SubmitOutcome[] = state.outcomes ?? state.result?.outcomes ?? [];
    return { ok: true, done: true, load, processed: 0, outcomes };
  }
  let batch: Awaited<ReturnType<typeof submitRun>> | { ok: false; error: string };
  try {
    batch = await submitRun(env, limit);
  } catch (e) {
    batch = { ok: false, error: e instanceof Error ? e.message.slice(0, 300) : "submit_failed" };
  }
  const fresh: SubmitOutcome[] = batch.ok ? (batch.outcomes ?? []) : [{ key: load, error: (batch as { error?: string }).error ?? "submit_failed" }];
  const outcomes = [...(state.outcomes ?? []), ...fresh];
  const done = !batch.ok || fresh.length === 0 || fresh.every((o) => o.error);
  const next = done
    ? { state: "done", by: OWNER_ACTOR_MARK, load, started_at: state.started_at, finished_at: new Date().toISOString(), outcomes }
    : { ...state, outcomes };
  await env.DB.prepare("UPDATE crm_sync_state SET value=?, updated_at=? WHERE key=? AND value=?")
    .bind(JSON.stringify(next), now(), mark, markRow!.value)
    .run();
  return { ok: true, done, load, processed: fresh.length, outcomes };
}
