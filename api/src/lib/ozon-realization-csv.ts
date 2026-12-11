/**
 * RFC 4180 CSV parser and normalizer for Ozon's `finance_realization_number`
 * CSV report (`/v1/report/finance/realization/number/create` -> `/v1/report/info`).
 *
 * Maps the 30-column CSV into the exact row shape used by `tickOzonRealization`
 * (matching legacy `/v2/finance/realization` JSON rows).
 */

export interface OzonRealizationRow {
  rowNumber: number;
  commission_ratio: number;
  seller_price_per_instance: number;
  item: {
    sku: number;
    barcode: string;
    name: string;
    offer_id: string;
    article: string;
  };
  delivery_commission: {
    amount: number;
    bank_coinvestment: number;
    bonus: number;
    commission: number;
    compensation: number;
    pick_up_point_coinvestment: number;
    price_per_instance: number;
    quantity: number;
    standard_fee: number;
    stars: number;
    total: number;
  };
  return_commission: {
    amount: number;
    bank_coinvestment: number;
    bonus: number;
    commission: number;
    compensation: number;
    pick_up_point_coinvestment: number;
    price_per_instance: number;
    quantity: number;
    standard_fee: number;
    stars: number;
    total: number;
  };
}

function parseCsvRecords(text: string): string[][] {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i] ?? '';
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i++;
      row.push(field);
      records.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      records.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }
  return records;
}

function num(val: string | undefined): number {
  if (!val) return 0;
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

export function parseOzonRealizationCsv(csvText: string): OzonRealizationRow[] {
  const records = parseCsvRecords(csvText);
  if (records.length < 2) return [];

  const headerRow = records[0] ?? [];
  const header = headerRow.map((h) => h.trim());
  const idx = new Map<string, number>();
  for (let i = 0; i < header.length; i++) {
    const colName = header[i];
    if (colName !== undefined) idx.set(colName, i);
  }

  const get = (rec: string[], col: string): string => {
    const pos = idx.get(col);
    return pos !== undefined && pos < rec.length ? (rec[pos] ?? '') : '';
  };

  const rows: OzonRealizationRow[] = [];
  for (let i = 1; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    // Skip blank trailing lines
    if (rec.length === 1 && (rec[0] ?? '').trim() === '') continue;

    rows.push({
      rowNumber: num(get(rec, 'row_number')) || i,
      commission_ratio: num(get(rec, 'commission_ratio')),
      seller_price_per_instance: num(get(rec, 'seller_price_per_instance')),
      item: {
        sku: num(get(rec, 'item_sku')),
        barcode: get(rec, 'item_barcode'),
        name: get(rec, 'item_name'),
        offer_id: get(rec, 'item_offer_id'),
        article: get(rec, 'item_article'),
      },
      delivery_commission: {
        amount: num(get(rec, 'delivery_commission_amount')),
        bank_coinvestment: num(get(rec, 'delivery_commission_bank_coinvestment')),
        bonus: num(get(rec, 'delivery_commission_bonus')),
        commission: num(get(rec, 'delivery_commission_commission')),
        compensation: num(get(rec, 'delivery_commission_compensation')),
        pick_up_point_coinvestment: num(get(rec, 'delivery_commission_pick_up_point_coinvestment')),
        price_per_instance: num(get(rec, 'delivery_commission_price_per_instance')),
        quantity: num(get(rec, 'delivery_commission_quantity')),
        standard_fee: num(get(rec, 'delivery_commission_standard_fee')),
        stars: num(get(rec, 'delivery_commission_stars')),
        total: num(get(rec, 'delivery_commission_total')),
      },
      return_commission: {
        amount: num(get(rec, 'return_commission_amount')),
        bank_coinvestment: num(get(rec, 'return_commission_bank_coinvestment')),
        bonus: num(get(rec, 'return_commission_bonus')),
        commission: num(get(rec, 'return_commission_commission')),
        compensation: num(get(rec, 'return_commission_compensation')),
        pick_up_point_coinvestment: num(get(rec, 'return_commission_pick_up_point_coinvestment')),
        price_per_instance: num(get(rec, 'return_commission_price_per_instance')),
        quantity: num(get(rec, 'return_commission_quantity')),
        standard_fee: num(get(rec, 'return_commission_standard_fee')),
        stars: num(get(rec, 'return_commission_stars')),
        total: num(get(rec, 'return_commission_total')),
      },
    });
  }

  return rows;
}
