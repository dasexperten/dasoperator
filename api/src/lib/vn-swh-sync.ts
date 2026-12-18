// Daily auto-deduction of issued Vietnam e-invoice sales from SWH (SwiftHub).
// Idempotent: skips any operation that already has a shipment_out row on 'swh'.

import type { Env } from '../types';

export async function syncVnEinvoiceSwhDeductions(env: Env): Promise<{
  operations_deducted: number;
  units_deducted: number;
}> {
  const rows = await env.DB.prepare(`
    SELECT o.id AS op_id, o.reference, o.operation_date, li.product_id, li.qty, ve.invoice_no
    FROM operations o
    JOIN line_items li ON li.operation_id = o.id
    JOIN vn_einvoice_documents ve ON ve.operation_id = o.id AND ve.invoice_no IS NOT NULL
    WHERE o.deleted_at IS NULL
      AND o.our_company_id = 'dasean'
      AND o.operation_type = 'sale'
      AND o.status != 'cancelled'
      AND NOT EXISTS (
        SELECT 1 FROM stock_movements sm
        WHERE sm.source_ref_id = o.id AND sm.warehouse_id = 'swh' AND sm.movement_type = 'shipment_out'
      )
    ORDER BY o.operation_date ASC, o.id ASC
    LIMIT 200
  `).all<{
    op_id: string;
    reference: string | null;
    operation_date: number | null;
    product_id: string;
    qty: number;
    invoice_no: string | null;
  }>();

  const items = rows.results ?? [];
  if (items.length === 0) {
    return { operations_deducted: 0, units_deducted: 0 };
  }

  const stockRows = await env.DB.prepare(
    "SELECT product_id, on_hand FROM stocks WHERE warehouse_id = 'swh' AND stock_state = 'on_hand'"
  ).all<{ product_id: string; on_hand: number }>();
  const bal = new Map<string, number>();
  for (const s of stockRows.results ?? []) {
    bal.set(s.product_id, Number(s.on_hand ?? 0));
  }

  const now = Math.floor(Date.now() / 1000);
  const stmts: D1PreparedStatement[] = [];
  const opIds = new Set<string>();
  const touchedSkus = new Set<string>();
  let unitsDeducted = 0;

  for (const r of items) {
    const qty = Number(r.qty || 0);
    if (qty <= 0) continue;
    const pid = r.product_id;
    const avail = bal.get(pid) ?? 0;
    if (avail < qty) continue; // never drive SWH negative
    const nextBal = avail - qty;
    bal.set(pid, nextBal);
    touchedSkus.add(pid);
    opIds.add(r.op_id);
    unitsDeducted += qty;

    const perfAt = Number(r.operation_date || now);
    const note = `VN e-invoice ${r.invoice_no ?? ''} (${r.reference ?? r.op_id})`.trim();
    stmts.push(env.DB.prepare(`
      INSERT INTO stock_movements
        (id, warehouse_id, product_id, movement_type, quantity, source,
         source_ref_type, source_ref_id, reason, notes, performed_by,
         performed_at, balance_after, stock_state, created_at)
      VALUES (?, 'swh', ?, 'shipment_out', ?, 'operation',
         'operation', ?, 'vn_einvoice_sale', ?, 'vn-swh-sync',
         ?, ?, 'on_hand', ?)
    `).bind(`mov_${crypto.randomUUID()}`, pid, -qty, r.op_id, note, perfAt, nextBal, now));
  }

  for (const pid of touchedSkus) {
    stmts.push(env.DB.prepare(
      "UPDATE stocks SET on_hand = ?, last_movement_at = ?, updated_at = ? WHERE warehouse_id = 'swh' AND product_id = ? AND stock_state = 'on_hand'"
    ).bind(bal.get(pid) ?? 0, now, now, pid));
  }
  for (const opId of opIds) {
    stmts.push(env.DB.prepare(
      "UPDATE operations SET warehouse_from_id = 'swh', updated_at = ? WHERE id = ? AND (warehouse_from_id IS NULL OR warehouse_from_id = '')"
    ).bind(now, opId));
  }

  if (stmts.length > 0) {
    await env.DB.batch(stmts);
  }
  return { operations_deducted: opIds.size, units_deducted: unitsDeducted };
}
