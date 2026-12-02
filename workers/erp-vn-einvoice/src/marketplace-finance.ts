// Per-order money breakdown (vn_marketplace_order_finance), written by the
// daily erp-order-vn pass through POST /bridge/marketplace/finance.
// Finance rule (Justina, 2026-12-02, binding): invoice amount = merchandise
// price minus SHOP-funded discounts (seller discount + shop voucher). Platform
// vouchers, coins, shipping and fees are recorded here but never deducted and
// never on the invoice.

export interface FinanceItem {
  sku: string;
  name: string;
  quantity: number;
  unit_price_original: number;
}

export interface FinanceRow {
  marketplace: "shopee" | "lazada";
  order_id: string;
  merchandise_gross: number;
  seller_discount: number;
  platform_discount: number;
  buyer_shipping: number;
  shipping_rebate: number;
  fees: number;
  payout: number | null;
  items: FinanceItem[];
  seller_funded_evidence: string | null;
  source_ref: string;
  read_by: string | null;
  read_at: string | null;
}

export interface FinanceDbRow extends Omit<FinanceRow, "items"> {
  items_json: string;
  updated_at: string;
}

export const MAX_FINANCE_ROWS = 500;
const MONEY = [
  "merchandise_gross",
  "seller_discount",
  "platform_discount",
  "buyer_shipping",
  "shipping_rebate",
  "fees",
] as const;

const isInt = (v: unknown, min = 0): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min;

function text(v: unknown, name: string, max: number, required = true): string | null {
  if (v === undefined || v === null || v === "") {
    if (required) throw new Error(`${name}_required`);
    return null;
  }
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new Error(`${name}_invalid`);
  return v.trim();
}

// Shape and arithmetic only; the order and document checks need D1.
export function validateFinanceRow(input: unknown): FinanceRow {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("row_required");
  const v = input as Record<string, unknown>;
  const marketplace = String(v.marketplace ?? "").trim().toLowerCase();
  if (marketplace !== "shopee" && marketplace !== "lazada") throw new Error("marketplace_unsupported");
  const order_id = text(v.order_id, "order_id", 100)!;
  for (const k of MONEY) if (!isInt(v[k])) throw new Error(`${k}_invalid`);
  if (v.payout !== undefined && v.payout !== null && !isInt(v.payout)) throw new Error("payout_invalid");
  if (!Array.isArray(v.items) || !v.items.length || v.items.length > 100) throw new Error("items_required");
  const items = v.items.map((x: any) => {
    if (!x || typeof x !== "object") throw new Error("item_invalid");
    if (!isInt(x.quantity, 1)) throw new Error("item_quantity_invalid");
    if (!isInt(x.unit_price_original)) throw new Error("item_unit_price_original_invalid");
    return {
      sku: text(x.sku, "item_sku", 80)!,
      name: text(x.name, "item_name", 500)!,
      quantity: x.quantity as number,
      unit_price_original: x.unit_price_original as number,
    };
  });
  const gross = items.reduce((s, x) => s + x.unit_price_original * x.quantity, 0);
  if (gross !== v.merchandise_gross) throw new Error("merchandise_gross_mismatch");
  if ((v.seller_discount as number) > (v.merchandise_gross as number))
    throw new Error("seller_discount_exceeds_merchandise");
  return {
    marketplace,
    order_id,
    merchandise_gross: v.merchandise_gross as number,
    seller_discount: v.seller_discount as number,
    platform_discount: v.platform_discount as number,
    buyer_shipping: v.buyer_shipping as number,
    shipping_rebate: v.shipping_rebate as number,
    fees: v.fees as number,
    payout: (v.payout as number | undefined | null) ?? null,
    items,
    seller_funded_evidence: text(v.seller_funded_evidence, "seller_funded_evidence", 2000, false),
    source_ref: text(v.source_ref, "source_ref", 2000)!,
    read_by: text(v.read_by, "read_by", 120, false),
    read_at: text(v.read_at, "read_at", 60, false),
  };
}

function qtyBySku(items: Array<{ sku?: unknown; quantity?: unknown }>) {
  const m = new Map<string, number>();
  for (const x of items) {
    const sku = typeof x.sku === "string" ? x.sku.trim() : "";
    const q = typeof x.quantity === "number" ? x.quantity : NaN;
    m.set(sku, (m.get(sku) ?? 0) + q);
  }
  return m;
}

// Same SKUs with the same quantities as the stored marketplace order.
export function itemsMatchOrder(
  finance: Array<{ sku: string; quantity: number }>,
  orderItems: Array<{ sku?: unknown; quantity?: unknown }>,
): boolean {
  const a = qtyBySku(finance);
  const b = qtyBySku(orderItems);
  if (a.size !== b.size || b.has("")) return false;
  for (const [sku, q] of a) if (!(b.get(sku) === q && Number.isSafeInteger(q))) return false;
  return true;
}

// Line gross = unit_price_original * quantity minus the line's share of the
// seller discount, proportional to line gross; the rounding remainder goes on
// the last line. Integer VND throughout.
export function allocateLines(items: FinanceItem[], sellerDiscount: number) {
  const gross = items.map((x) => x.unit_price_original * x.quantity);
  const total = gross.reduce((s, x) => s + x, 0);
  let given = 0;
  return items.map((x, i) => {
    const share =
      i === items.length - 1
        ? sellerDiscount - given
        : total > 0
          ? Number((BigInt(sellerDiscount) * BigInt(gross[i]!)) / BigInt(total))
          : 0;
    given += share;
    return { ...x, line_gross: gross[i]!, discount: share, gross_amount: gross[i]! - share };
  });
}

export function toDbRow(r: FinanceRow, now: string): FinanceDbRow {
  const { items, ...rest } = r;
  return { ...rest, items_json: JSON.stringify(items), updated_at: now };
}

export function fromDbRow(r: FinanceDbRow): FinanceRow {
  const { items_json, updated_at: _u, ...rest } = r;
  return { ...rest, items: JSON.parse(items_json) as FinanceItem[] };
}

// The money and item values; references and reader stamps may differ per pass.
export function sameFinance(a: FinanceRow, b: FinanceRow): boolean {
  const pick = (r: FinanceRow) =>
    JSON.stringify([
      ...MONEY.map((k) => r[k]),
      r.payout,
      r.items.map((x) => [x.sku, x.quantity, x.unit_price_original]),
    ]);
  return pick(a) === pick(b);
}
