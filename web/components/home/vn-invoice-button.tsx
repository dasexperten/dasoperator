'use client';

// ERP Home, header of "Recent operations": "Выпустить счета Вьетнам"
// (Owner 2 Dec 2026). Lit when there is something to issue or the orders have
// not been read for too long. Pressing asks the Mac with the Jev browser to read
// Shopee and Lazada now and issue the invoices at once. State and the last
// result are shown under the button while the run goes.

import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { apiGet, apiPost } from '@/lib/api';

const PATH = '/api/integrations/vn-einvoice/marketplace-run';

type View = {
  lit: boolean;
  busy: boolean;
  phase: 'idle' | 'waiting' | 'working' | 'issuing' | 'login' | 'problem';
  label: string;
  status: string;
  last: string | null;
};

export default function VnInvoiceButton() {
  const [view, setView] = useState<View | null>(null);
  const [hidden, setHidden] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const r = await apiGet<View>(PATH);
    if (r.success && r.result) {
      setView(r.result);
      setError('');
    } else if ((r.errors?.[0]?.code ?? '') === 'forbidden' || (r.errors?.[0]?.code ?? '') === 'unauthorized') {
      setHidden(true);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    const timer = setInterval(load, view?.busy ? 5000 : 30000);
    return () => clearInterval(timer);
  }, [load, view?.busy]);

  async function press() {
    setSending(true);
    setError('');
    const r = await apiPost<View>(PATH, {});
    if (r.success && r.result) setView(r.result);
    else setError('Не удалось отправить запрос. Попробуйте ещё раз.');
    setSending(false);
  }

  if (hidden) return null;
  const busy = sending || Boolean(view?.busy);
  const lit = Boolean(view?.lit) && !busy;
  const attention = view?.phase === 'login' || view?.phase === 'problem';

  return (
    <div className="flex flex-col items-end" style={{ gap: 4, maxWidth: 340 }}>
      <button
        type="button"
        onClick={press}
        disabled={busy || !view}
        aria-live="polite"
        className="inline-flex items-center gap-1.5"
        style={{
          padding: '6px 12px',
          borderRadius: 'var(--radius-md)',
          fontSize: 'var(--fs-body-sm)',
          fontWeight: 700,
          cursor: busy || !view ? 'default' : 'pointer',
          border: `1px solid ${lit ? 'var(--brand-rot)' : 'var(--border-hairline)'}`,
          background: lit ? 'var(--brand-rot)' : 'var(--paper)',
          color: lit ? 'var(--fg-on-brand)' : 'var(--fg-2)',
          boxShadow: lit ? '0 0 0 3px rgba(199, 25, 38, 0.18)' : 'none',
          whiteSpace: 'nowrap',
        }}
      >
        {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {view ? (sending ? 'Запрос отправлен' : view.label) : 'Выпустить счета Вьетнам'}
      </button>
      {view && (
        <p
          role="status"
          style={{
            fontSize: 12,
            lineHeight: 1.35,
            textAlign: 'right',
            color: attention ? 'var(--brand-rot)' : lit ? 'var(--fg-1)' : 'var(--fg-3)',
          }}
        >
          {view.status}
        </p>
      )}
      {view?.last && (
        <p style={{ fontSize: 12, lineHeight: 1.35, textAlign: 'right', color: 'var(--fg-3)' }}>{view.last}</p>
      )}
      {error && (
        <p role="alert" style={{ fontSize: 12, textAlign: 'right', color: 'var(--brand-rot)' }}>
          {error}
        </p>
      )}
    </div>
  );
}
