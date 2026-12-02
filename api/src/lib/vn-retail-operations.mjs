// Owner 2 Dec 2026: the per-order Shopee/Lazada retail operations the
// e-invoice bridge creates (buyer "Bán cho người tiêu dùng") are not shown in
// Home → Recent operations nor in the default Operations list; there will be
// many of them. Nothing is deleted: the operations, documents and invoices stay,
// open by link, on the Marketplaces Shopee/Lazada tabs, and in the Operations
// list when a filter is chosen explicitly (partner, contract or vn_marketplace).
export const BRIDGE_EVIDENCE_PREFIX = 'marketplace-bridge; ';

// SQL condition on operations alias `o`: true for a bridge-created retail operation.
export const BRIDGE_RETAIL_OPERATION = `EXISTS (SELECT 1 FROM vn_einvoice_documents vr
  WHERE vr.operation_id = o.id
    AND json_extract(vr.normalized_order_json,'$.source_evidence_ref') LIKE '${BRIDGE_EVIDENCE_PREFIX}%')`;

const CHANNELS = ['shopee', 'lazada'];

/**
 * Filter for GET /api/operations.
 * @param {{partner_id?: string, contract_id?: string, vn_marketplace?: string}} q
 * @returns {{sql: string, binds: unknown[]}}
 */
export function vnRetailFilter(q = {}) {
  const channel = String(q.vn_marketplace ?? '').trim().toLowerCase();
  if (CHANNELS.includes(channel))
    return {
      sql: ` AND EXISTS (SELECT 1 FROM vn_einvoice_documents vm WHERE vm.operation_id = o.id
        AND json_extract(vm.normalized_order_json,'$.channel') = ?)`,
      binds: [channel],
    };
  if (channel === 'all' || q.partner_id || q.contract_id) return { sql: '', binds: [] };
  return { sql: ` AND NOT ${BRIDGE_RETAIL_OPERATION}`, binds: [] };
}
