'use client';

import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Loader2, FilePen, FileText, ClipboardList, Factory, Package, Truck, CircleCheck, CircleX, ArrowDownLeft, ArrowUpRight as ArrowOut } from 'lucide-react';
import { getUser } from '@/lib/auth';
import {
  getOperations,
  getPayments,
  type Operation,
  type Payment,
} from '@/lib/api';
import MarketplacePulse from './marketplace-pulse';
import AiVisibilityOverview from './ai-visibility-overview';
import VnInvoiceButton from './vn-invoice-button';

// =============================================================================
// Helpers
// =============================================================================
function formatDateShort(unixSec?: number | null): string {
  if (!unixSec) return '—';
  const d = new Date(unixSec * 1000);
  const month = d.toLocaleString('en-US', { month: 'short' });
  return `${d.getDate()} ${month}`;
}

function formatMoney(amount: number, currency: string): string {
  const isZeroDecimal = ['VND', 'JPY', 'KRW'].includes(currency);
  const fractionDigits = isZeroDecimal ? 0 : 2;
  return amount.toLocaleString('en-US', {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  });
}

// =============================================================================
// Status chip
// =============================================================================
const STATUS_TONES: Record<string, { bg: string; fg: string }> = {
  draft:             { bg: 'rgba(199,122,0,0.10)',  fg: 'var(--status-warning)' },
  issued:            { bg: 'rgba(31,73,125,0.10)',  fg: 'var(--status-info)' },
  order_fulfilment:  { bg: 'rgba(31,73,125,0.10)',  fg: 'var(--status-info)' },
  production:        { bg: 'rgba(31,73,125,0.10)',  fg: 'var(--status-info)' },
  stocked:           { bg: 'rgba(31,73,125,0.10)',  fg: 'var(--status-info)' },
  shipped:           { bg: 'rgba(31,73,125,0.10)',  fg: 'var(--status-info)' },
  delivered:         { bg: 'rgba(46,125,79,0.10)',  fg: 'var(--status-success)' },
  cancelled:         { bg: 'rgba(229,32,44,0.10)',  fg: 'var(--brand-rot)' },
};

// Owner 2026-10-19: on the phone every item is two lines — partner and sum on top,
// a small date and the status as an icon underneath.
const STATUS_ICONS: Record<string, typeof FileText> = {
  draft: FilePen, issued: FileText, order_fulfilment: ClipboardList, production: Factory,
  stocked: Package, shipped: Truck, delivered: CircleCheck, cancelled: CircleX,
};

function StatusIcon({ status }: { status: string }) {
  const tone = STATUS_TONES[status] ?? STATUS_TONES.draft!;
  const Icon = STATUS_ICONS[status] ?? FileText;
  const label = status.replace('_', ' ');
  return (
    <span className="pulse-status-icon" role="img" aria-label={label} title={label}
      style={{ backgroundColor: tone.bg, color: tone.fg }}>
      <Icon className="h-4 w-4" aria-hidden="true" />
    </span>
  );
}

function CompactRow({ href, title, amount, date, mark }: { href: string; title: string; amount: string; date: string; mark: ReactNode }) {
  return (
    <Link href={href} className="pulse-row">
      <span className="pulse-row-title">{title}</span>
      <span className="pulse-row-amount">{amount}</span>
      <span className="pulse-row-date">{date}</span>
      <span className="pulse-row-mark">{mark}</span>
    </Link>
  );
}

function StatusChip({ status }: { status: string }) {
  const tone = STATUS_TONES[status] ?? STATUS_TONES.draft!;
  return (
    <span
      className="inline-flex items-center px-2.5 py-1"
      style={{
        backgroundColor: tone.bg,
        color: tone.fg,
        borderRadius: '999px',
        fontSize: '14px',
        fontWeight: 600,
      }}
    >
      {status.replace('_', ' ')}
    </span>
  );
}

// =============================================================================
// Main component
// =============================================================================
export default function HomeDashboard() {
  const [operations, setOperations] = useState<Operation[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [loading, setLoading] = useState(true);
  const [greetName, setGreetName] = useState('');
  const [greetWord, setGreetWord] = useState('Guten Tag');
  const [greetDate, setGreetDate] = useState('');

  useEffect(() => {
    const u: any = getUser();
    setGreetName(u && u.name ? String(u.name).split(' ')[0] : '');
    const h = new Date().getHours();
    setGreetWord(h < 12 ? 'Guten Morgen' : h < 18 ? 'Guten Tag' : 'Guten Abend');
    setGreetDate(new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }));
  }, []);

  useEffect(() => {
    const fetchAll = async () => {
      try {
        const [opsRes, paysRes] = await Promise.all([
          getOperations({ compact: true }),
          getPayments(),
        ]);
        if (opsRes.success && opsRes.result) setOperations(opsRes.result.operations);
        if (paysRes.success && paysRes.result) setPayments(paysRes.result.payments);
      } finally {
        setLoading(false);
      }
    };
    fetchAll();
  }, []);

  // ---------------------------------------------------------------------------
  // Tables use ops/payments; headline Search & AI Pulse sits above.
  // ---------------------------------------------------------------------------
  const activeOps = operations.filter((o) => o.status !== 'cancelled');

  const recentOps = [...activeOps]
    .sort((a, b) => b.operation_date - a.operation_date)
    .slice(0, 5);

  const recentPayments = [...payments]
    .sort((a, b) => b.payment_date - a.payment_date)
    .slice(0, 3);

  // ---------------------------------------------------------------------------
  return (
    <div className="space-y-10 max-w-6xl">

      {/* HEADER ===================================================== */}
      <div>
        <div
          className="dx-eyebrow-rot mb-3"
          style={{ fontSize: 'var(--fs-body-sm)' }}
        >
          {greetDate || 'Pulse'}
        </div>
        <h1
          style={{
            fontFamily: 'var(--font-display)',
            fontSize: 'var(--fs-display-xl)',
            fontWeight: 900,
            lineHeight: 1.02,
            color: 'var(--fg-1)',
          }}
        className="dx-home-greeting"
        >
          {greetWord}{greetName ? <>{', '}<span style={{ color: 'var(--brand-rot)' }}>{greetName}</span></> : ''}
        </h1>
      </div>

      {/* Owner 2026-12-30: slow Ubersuggest SEO cards moved out of Home (still
          available in Analytics -> AI & Search). Search & AI Pulse leads. */}
      <AiVisibilityOverview />

      <div className="dx-eyebrow-rot">Остальные показатели</div>

      {/* MARKETPLACE PULSE ========================================== */}
      <MarketplacePulse />

      {/* RECENT OPERATIONS ========================================== */}
      <section>
        <SectionHeader
          title="Recent operations"
          subtitle={`${activeOps.length} active total`}
          link="/operations"
          action={<VnInvoiceButton />}
        />
        <div
          className="overflow-hidden"
          style={{
            backgroundColor: 'var(--paper)',
            border: '1px solid var(--border-hairline)',
            borderRadius: 'var(--radius-md)',
          }}
        >
          {loading ? (
            <LoadingRow colSpan={5} />
          ) : recentOps.length === 0 ? (
            <EmptyRow colSpan={5} message="No operations yet — create one from a partner page" />
          ) : (
            <>
            <div className="pulse-list" aria-label="Recent operations">
              {recentOps.map((op) => (
                <CompactRow key={op.id} href={`/operations/${op.id}`}
                  title={op.partner_trade_name ?? op.reference ?? op.id.slice(0, 12)}
                  amount={`${formatMoney(op.total_amount, op.currency)} ${op.currency}`}
                  date={`${formatDateShort(op.operation_date)} · ${op.reference ?? op.id.slice(0, 12)}`}
                  mark={<StatusIcon status={op.status} />} />
              ))}
            </div>
            <table className="pulse-table w-full" style={{ fontSize: 'var(--fs-body-sm)' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--border-hairline)', backgroundColor: 'var(--paper-sunk)' }}>
                  <Th>Reference</Th>
                  <Th>Date</Th>
                  <Th>Partner</Th>
                  <Th align="right">Total</Th>
                  <Th>Status</Th>
                </tr>
              </thead>
              <tbody>
                {recentOps.map((op, idx) => (
                  <tr
                    key={op.id}
                    style={{
                      borderBottom: idx === recentOps.length - 1 ? 'none' : '1px solid var(--border-hairline)',
                    }}
                  >
                    <td className="px-4 py-3" style={{ fontWeight: 700 }}>
                      <Link
                        href={`/operations/${op.id}`}
                        style={{
                          color: 'var(--fg-1)',
                          textDecoration: 'underline',
                          textDecorationColor: 'var(--border-hairline)',
                          textUnderlineOffset: '3px',
                        }}
                      >
                        {op.reference ?? op.id.slice(0, 12)}
                      </Link>
                    </td>
                    <td className="px-4 py-3" style={{ color: 'var(--fg-3)' }}>
                      {formatDateShort(op.operation_date)}
                    </td>
                    <td className="px-4 py-3" style={{ fontWeight: 700 }}>
                      <Link
                        href={`/partners/${op.partner_id}`}
                        style={{ color: 'var(--fg-1)' }}
                      >
                        {op.partner_trade_name ?? op.partner_id}
                      </Link>
                    </td>
                    <td className="px-4 py-3 text-right" style={{ color: 'var(--fg-1)', fontWeight: 700 }}>
                      {formatMoney(op.total_amount, op.currency)} {op.currency}
                    </td>
                    <td className="px-4 py-3">
                      <StatusChip status={op.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </>
          )}
        </div>
      </section>

      {/* RECENT PAYMENTS ============================================ */}
      <section>
        <SectionHeader
          title="Recent payments"
          subtitle={`${payments.length} total recorded`}
        />
        <div
          className="overflow-hidden"
          style={{
            backgroundColor: 'var(--paper)',
            border: '1px solid var(--border-hairline)',
            borderRadius: 'var(--radius-md)',
          }}
        >
          {loading ? (
            <LoadingRow colSpan={4} />
          ) : recentPayments.length === 0 ? (
            <EmptyRow colSpan={4} message="No payments recorded yet" />
          ) : (
            <>
            <div className="pulse-list" aria-label="Recent payments">
              {recentPayments.map((p) => (
                <CompactRow key={p.id} href={`/partners/${p.partner_id}`}
                  title={p.partner_trade_name ?? p.partner_id}
                  amount={`${p.direction === 'outgoing' ? '−' : '+'}${formatMoney(p.amount, p.currency)} ${p.currency}`}
                  date={formatDateShort(p.payment_date)}
                  mark={<span className="pulse-status-icon" role="img" aria-label={p.direction} title={p.direction === 'incoming' ? 'incoming' : 'outgoing'}
                    style={p.direction === 'incoming' ? { backgroundColor: 'rgba(46,125,79,0.10)', color: 'var(--status-success)' } : { backgroundColor: 'rgba(229,32,44,0.10)', color: 'var(--brand-rot)' }}>
                    {p.direction === 'incoming' ? <ArrowDownLeft className="h-4 w-4" aria-hidden="true" /> : <ArrowOut className="h-4 w-4" aria-hidden="true" />}</span>} />
              ))}
            </div>
            <table className="pulse-table w-full" style={{ fontSize: 'var(--fs-body-sm)' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--border-hairline)', backgroundColor: 'var(--paper-sunk)' }}>
                  <Th>Date</Th>
                  <Th>Partner</Th>
                  <Th>Direction</Th>
                  <Th align="right">Amount</Th>
                </tr>
              </thead>
              <tbody>
                {recentPayments.map((p, idx) => (
                  <tr
                    key={p.id}
                    style={{
                      borderBottom: idx === recentPayments.length - 1 ? 'none' : '1px solid var(--border-hairline)',
                    }}
                  >
                    <td className="px-4 py-3" style={{ color: 'var(--fg-3)' }}>
                      {formatDateShort(p.payment_date)}
                    </td>
                    <td className="px-4 py-3" style={{ fontWeight: 700 }}>
                      <Link
                        href={`/partners/${p.partner_id}`}
                        style={{ color: 'var(--fg-1)' }}
                      >
                        {p.partner_trade_name ?? p.partner_id}
                      </Link>
                    </td>
                    <td className="px-4 py-3">
                      <DirectionChip direction={p.direction} />
                    </td>
                    <td className="px-4 py-3 text-right" style={{ color: 'var(--fg-1)', fontWeight: 700 }}>
                      {formatMoney(p.amount, p.currency)} {p.currency}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </>
          )}
        </div>
      </section>
    </div>
  );
}

// =============================================================================
// Sub-components
// =============================================================================
function SectionHeader({
  title,
  subtitle,
  link,
  action,
}: {
  title: string;
  subtitle: string;
  link?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
      <div>
        <h2
          style={{
            fontFamily: 'var(--font-display)',
            fontSize: '22px',
            fontWeight: 800,
            color: 'var(--fg-1)',
          }}
        >
          {title}
        </h2>
        <p
          className="mt-1"
          style={{ fontSize: 'var(--fs-body-sm)', color: 'var(--fg-3)' }}
        >
          {subtitle}
        </p>
      </div>
      <div className="flex items-start gap-4 ml-auto">
      {action}
      {link && (
        <Link
          href={link}
          className="inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
          style={{
            color: 'var(--brand-rot)',
            fontSize: 'var(--fs-body-sm)',
            fontWeight: 600,
            paddingTop: 6,
          }}
        >
          View all
          <ArrowUpRight className="h-4 w-4" />
        </Link>
      )}
      </div>
    </div>
  );
}

function Th({ children, align }: { children: React.ReactNode; align?: 'left' | 'right' }) {
  return (
    <th
     
      style={{
        textAlign: align ?? 'left',
        padding: '12px 16px',
        color: 'var(--fg-3)',
      }}
    >
      {children}
    </th>
  );
}

function LoadingRow({ colSpan }: { colSpan: number }) {
  return (
    <table className="w-full">
      <tbody>
        <tr>
          <td colSpan={colSpan} className="text-center" style={{ padding: '40px' }}>
            <Loader2 className="h-5 w-5 animate-spin inline-block" style={{ color: 'var(--fg-3)' }} />
          </td>
        </tr>
      </tbody>
    </table>
  );
}

function EmptyRow({ colSpan, message }: { colSpan: number; message: string }) {
  return (
    <table className="w-full">
      <tbody>
        <tr>
          <td colSpan={colSpan} className="text-center" style={{ padding: '32px', color: 'var(--fg-3)' }}>
            {message}
          </td>
        </tr>
      </tbody>
    </table>
  );
}

function DirectionChip({ direction }: { direction: 'incoming' | 'outgoing' }) {
  const incoming = direction === 'incoming';
  return (
    <span
      className="inline-flex items-center gap-1.5"
      style={{
        color: incoming ? 'var(--status-success)' : 'var(--brand-rot)',
        fontWeight: 600,
        fontSize: 'var(--fs-body-sm)',
      }}
    >
      <span
        style={{
          display: 'inline-block',
          width: '6px',
          height: '6px',
          borderRadius: '50%',
          backgroundColor: incoming ? 'var(--status-success)' : 'var(--brand-rot)',
        }}
      />
      {incoming ? 'Incoming' : 'Outgoing'}
    </span>
  );
}

