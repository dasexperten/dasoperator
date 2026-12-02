export const STATE_KEY: string;
export const QUERY: string;
export const KEEP_DAYS: number;
export const MAIL_STALE_MS: number;
export function parseNotice(m?: { subject?: string; body?: string }): { marketplace: string; order_id: string; kind: 'new' | 'cancelled' } | null;
export function mergeNotices(state: any, read: Record<string, any>, now?: Date): { checked_at: string; notices: Record<string, any> };
export function unloadedOrders(state: any, loaded: Set<string>): { count: number; shopee: number; lazada: number; keys: string[] };
