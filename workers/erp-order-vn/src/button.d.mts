export interface ButtonView {
  lit: boolean;
  busy: boolean;
  phase: 'idle' | 'waiting' | 'working' | 'issuing' | 'login' | 'problem';
  label: string;
  status: string;
  reasons: string[];
  last: string | null;
}
export function buttonState(input: {
  summary?: any;
  candidates?: any[];
  lastLoadAt?: string | null;
  run?: any;
  mail?: { count: number; shopee: number; lazada: number } | null;
  now?: Date;
}): ButtonView;
export function openOrders(candidates?: any[]): number;
export function lastRunLine(run: any): string | null;
export function plural(n: number, one: string, few: string, many: string): string;
export function yerevanTime(iso: string | null | undefined): string | null;
export function newOrdersText(mail: any): string | null;
