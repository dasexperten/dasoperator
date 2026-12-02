export const BRIDGE_EVIDENCE_PREFIX: string;
export const BRIDGE_RETAIL_OPERATION: string;
export function vnRetailFilter(q?: { partner_id?: string | undefined; contract_id?: string | undefined; vn_marketplace?: string | undefined }): { sql: string; binds: unknown[] };
