'use client';

import MobilePageActions from '@/components/ui/page-actions';

export const runtime = 'edge';



import { Fragment, useEffect, useState, useMemo } from 'react';
import Link from 'next/link';
import { Search, Loader2, Plus, X, Trash2, Upload, CheckCircle2, Mail, Building2, AlertCircle, Send } from 'lucide-react';
import {
  apiGet, getOperations, deleteOperation, updateOperationStatus, getPayments,
  uploadOperationDocument,
  createOperationFromDocument,
  getPartners, getManufacturers, getCompanies, getWarehouses,
  getOperationDocumentSources, createOperationDocumentSource, deleteOperationDocumentSource,
  type Operation, type Payment, type UploadDocResult, type OperationCandidate,
  type UploadDocPrefill, type CreateFromDocBody,
  type Partner, type Manufacturer, type Company, type Warehouse,
  type OperationDocumentSource,
} from '@/lib/api';
import { ContractRef } from '@/components/ui/contract-ref';
import StatusStages from '@/components/operations/status-stages';

const TYPE_COLORS: Record<string, { bg: string; fg: string }> = {
  sale:     { bg: 'rgba(46,125,79,0.08)',  fg: 'var(--status-success)' },
  purchase: { bg: 'rgba(13,25,158,0.08)',  fg: 'var(--line-innoweiss)' },
  transfer: { bg: 'var(--paper-sunk)',     fg: 'var(--fg-2)' },
  service:  { bg: 'rgba(255,159,64,0.12)', fg: '#8A4A0C' },
  tax:      { bg: 'rgba(122,31,31,0.10)',  fg: '#7A1F1F' },
};

// Phase 4.3b — Payment overlay applied on top of status (red/brown/green at 95% tolerance)
const PAYMENT_OVERLAY: Record<string, { bg: string; fg: string; dot: string; label: string }> = {
  unpaid:  { bg: 'rgba(229,32,44,0.10)', fg: '#A82029', dot: '#E5202C', label: 'Unpaid' },
  partial: { bg: 'rgba(125,72,28,0.10)', fg: '#7D481C', dot: '#A06A2C', label: 'Partial' },
  paid:    { bg: 'rgba(46,125,79,0.10)', fg: '#2E7D4F', dot: '#3E9E63', label: 'Paid' },
  neutral: { bg: 'var(--paper-sunk)',    fg: 'var(--fg-3)', dot: 'var(--fg-muted)', label: '' },
};

// Phase 5.x — Status display labels (DB enum → human-readable)
const STATUS_LABELS: Record<string, string> = {
  draft:            'Draft',
  issued:           'Issued',
  order_fulfilment: 'Boxing',
  production:       'Production',
  stocked:          'Stocked',
  shipped:          'Shipped',
  delivered:        'Delivered',
  cancelled:        'Cancelled',
};

// Mobile status colour — a single dot/chip colour per status, no text label.
// Sale and Purchase have different state flows but the same colour code is
// applied based on "how far along is this in its own pipeline":
//   grey     — draft, cancelled (inert)
//   orange   — issued (kicked off but nothing physical happened)
//   amber    — order_fulfilment, production, stocked (in flight)
//   blue     — shipped (moving)
//   green    — delivered (closed for delivery)
const STATUS_DOT: Record<string, { bg: string; fg: string; border: string }> = {
  draft:            { bg: 'var(--paper-sunk)',     fg: 'var(--fg-3)',      border: 'var(--border-hairline)' },
  cancelled:        { bg: 'var(--paper-sunk)',     fg: 'var(--fg-3)',      border: 'var(--border-hairline)' },
  issued:           { bg: 'rgba(199,122,0,0.10)',  fg: '#8A5300',          border: 'rgba(199,122,0,0.5)' },
  order_fulfilment: { bg: 'rgba(212,160,23,0.12)', fg: '#7A5C00',          border: 'rgba(212,160,23,0.5)' },
  production:       { bg: 'rgba(212,160,23,0.12)', fg: '#7A5C00',          border: 'rgba(212,160,23,0.5)' },
  stocked:          { bg: 'rgba(212,160,23,0.12)', fg: '#7A5C00',          border: 'rgba(212,160,23,0.5)' },
  shipped:          { bg: 'rgba(13,25,158,0.08)',  fg: '#0D199E',          border: 'rgba(13,25,158,0.45)' },
  delivered:        { bg: 'rgba(46,125,79,0.10)',  fg: '#2E7D4F',          border: 'rgba(46,125,79,0.45)' },
};

function statusDot(status: string) {
  return STATUS_DOT[status] ?? STATUS_DOT['draft']!;
}

// Marketplace fallback — when partner_id is null but destination is a marketplace warehouse,
// show the marketplace name in the partner column. Belt-and-suspenders with backend enrichment.
function marketplacePartnerFromWarehouse(warehouseId: string | null | undefined): { id: string; name: string } | null {
  if (!warehouseId) return null;
  const w = warehouseId.toLowerCase();
  if (w === 'ozon') return { id: 'ozon', name: 'Ozon' };
  if (w === 'wb' || w === 'wildberries') return { id: 'wb', name: 'Wildberries' };
  return null;
}

function resolvePartnerLabel(op: { partner_id?: string | null; partner_trade_name?: string | null; manufacturer_name?: string | null; warehouse_to_id?: string | null }): { label: string; partnerId: string | null } {
  if (op.partner_trade_name) return { label: op.partner_trade_name, partnerId: op.partner_id ?? null };
  const mp = marketplacePartnerFromWarehouse(op.warehouse_to_id);
  if (mp) return { label: mp.name, partnerId: mp.id };
  if (op.partner_id) return { label: op.partner_id, partnerId: op.partner_id };
  if (op.manufacturer_name) return { label: op.manufacturer_name, partnerId: null };
  return { label: '—', partnerId: null };
}

// Thread grouping — one counterparty, one thread (Gmail style).
interface OpThread { key: string; head: Operation; rest: Operation[] }

function threadKey(op: Operation): string {
  // Every Vietnam marketplace invoice is visible as its own ordinary operation.
  if (op.vn_einvoice_document_id) return `vn:${op.id}`;
  // Purchases are never folded by supplier — each is its own line (Owner 2026-12-18).
  if (op.operation_type === 'purchase') return `op:${op.id}`;
  if ((op as { is_batch?: boolean }).is_batch === true) {
    const mp = (op as { marketplace?: 'OZN' | 'WB' }).marketplace;
    return mp === 'WB' ? 'mp:wb' : mp === 'OZN' ? 'mp:ozon' : 'mp:batch';
  }
  if (isMonthlyRollup(op)) return `m:${op.id}`; // every month is its own line
  const { label, partnerId } = resolvePartnerLabel(op);
  return partnerId ? `p:${partnerId}` : `l:${label}`;
}

// Amount colour for mobile cards — driven by payment_state, not status.
const AMOUNT_PAYMENT_COLOR: Record<string, string> = {
  paid:    '#2E7D4F',         // green — fully paid
  partial: '#A06A2C',         // brown — partially paid
  unpaid:  '#A82029',         // red — nothing paid
  neutral: 'var(--fg-1)',     // black — no payment overlay (draft / cancelled)
};

// statusLabel — show 'issued' from the perspective of who owes whom.
// For service/purchase (our expenses, money out): "To pay".
// For sale (our revenue, money in): "Awaiting payment".
// Other statuses are direction-neutral, mapped via STATUS_LABELS as before.
function statusLabel(status: string, opType?: string): string {
  if (status === 'issued') {
    if (opType === 'service' || opType === 'purchase') return 'To pay';
    if (opType === 'sale') return 'Awaiting payment';
  }
  return STATUS_LABELS[status] ?? status;
}

function operationReference(op: Operation): string {
  if (op.vn_einvoice_document_id && op.vn_marketplace && op.vn_source_order_id) {
    const channel = ({ lazada: 'Lazada', shopee: 'Shopee', tiktok: 'TikTok', tiktok_shop: 'TikTok' } as Record<string, string>)[op.vn_marketplace.toLowerCase()] ?? op.vn_marketplace;
    return `${channel} · ${op.vn_source_order_id}`;
  }
  return op.reference ?? op.id;
}

function formatDate(unix: number): string {
  return new Date(unix * 1000).toISOString().split('T')[0]!;
}

function formatMoney(amount: number | null | undefined, currency: string | null | undefined): string {
  // Internal ops (bundling/transfer) carry no money — render a dash, never crash.
  if (amount === null || amount === undefined) return '—';
  const isZeroDecimal = ['VND', 'JPY', 'KRW'].includes(currency ?? '');
  const fractionDigits = isZeroDecimal ? 0 : 2;
  return amount.toLocaleString('en-US', {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  });
}

// =============================================================================
// MODAL: Add Source — Telegram/Email contact for auto-ingest of documents
// (mirrors the /finance AddSourceModal pattern)
// =============================================================================
function AddSourceModal({
  open, onClose, onCreated,
}: {
  open: boolean; onClose: () => void; onCreated: () => void;
}) {
  const [sourceType, setSourceType] = useState<'email_inbox' | 'telegram_contact'>('telegram_contact');
  const [address, setAddress] = useState('');
  const [companyId, setCompanyId] = useState<'dee' | 'dei' | 'dasean' | 'dec'>('dee');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const placeholder = sourceType === 'email_inbox'
    ? 'docs@dasexperten.ru'
    : '@username, +phone, or paste t.me link';

  const description = sourceType === 'email_inbox'
    ? 'Email inbox where suppliers send invoices, packing lists, contracts. Linked to entity for auto-classification.'
    : 'Telegram contact who forwards supplier documents as attachments. Linked to entity for auto-classification.';

  const submit = async () => {
    const a = address.trim();
    if (!a) {
      setError(sourceType === 'email_inbox' ? 'Email is required' : 'Telegram handle is required');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await createOperationDocumentSource({
        source_type: sourceType,
        address: a,
        company_id: companyId,
      });
      if (res.success) {
        setAddress('');
        setSourceType('telegram_contact');
        setCompanyId('dee');
        onCreated();
        onClose();
      } else {
        setError(res.errors?.[0]?.message ?? 'Failed to create source');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, backgroundColor: 'rgba(15,15,15,0.50)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50,
      }}
    >
      <div
        className="dx-modal-panel" onClick={(e) => e.stopPropagation()}
        style={{
          backgroundColor: 'var(--paper)', borderRadius: 'var(--radius-md)',
          padding: '24px', width: '480px', maxWidth: '90vw',
          border: '1px solid var(--line-1)',
          boxShadow: '0 8px 24px rgba(15,15,15,0.12)',
        }}
      >
        <div className="flex items-start justify-between mb-4">
          <div>
            <h2 style={{
              fontFamily: 'Plus Jakarta Sans, sans-serif',
              fontSize: '18px', fontWeight: 700, color: 'var(--fg-1)',
              textTransform: 'uppercase', letterSpacing: 0, marginBottom: '4px',
            }}>Add Source</h2>
            <p style={{ fontSize: '14px', color: 'var(--fg-2)' }}>{description}</p>
          </div>
          <button onClick={onClose} style={{ color: 'var(--fg-3)' }}>
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-4">
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button"
              onClick={() => { setSourceType('email_inbox'); setError(null); }}
              style={{
                flex: 1, padding: '8px 12px', fontSize: '14px', fontWeight: 700,
                border: '1px solid ' + (sourceType === 'email_inbox' ? 'var(--fg-1)' : 'var(--line-1)'),
                background: sourceType === 'email_inbox' ? 'var(--fg-1)' : 'var(--paper)',
                color: sourceType === 'email_inbox' ? 'var(--paper)' : 'var(--fg-2)',
                borderRadius: 'var(--radius-sm)', cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              }}>
              <Mail className="h-4 w-4" />Email inbox
            </button>
            <button type="button"
              onClick={() => { setSourceType('telegram_contact'); setError(null); }}
              style={{
                flex: 1, padding: '8px 12px', fontSize: '14px', fontWeight: 700,
                border: '1px solid ' + (sourceType === 'telegram_contact' ? 'var(--fg-1)' : 'var(--line-1)'),
                background: sourceType === 'telegram_contact' ? 'var(--fg-1)' : 'var(--paper)',
                color: sourceType === 'telegram_contact' ? 'var(--paper)' : 'var(--fg-2)',
                borderRadius: 'var(--radius-sm)', cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              }}>
              <Send className="h-4 w-4" />Telegram
            </button>
          </div>

          <div>
            <label style={{
              display: 'block', fontSize: '14px', fontWeight: 700,
              color: 'var(--fg-2)', marginBottom: '6px',
            }}>
              {sourceType === 'email_inbox' ? 'Email' : 'Contact (Telegram @username or +phone)'}
            </label>
            <input
              type={sourceType === 'email_inbox' ? 'email' : 'text'}
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder={placeholder}
              style={{
                width: '100%', border: '1px solid var(--line-1)',
                borderRadius: 'var(--radius-sm)', backgroundColor: 'var(--paper)',
                padding: '8px 12px', fontSize: '14px', fontWeight: 700,
                color: 'var(--fg-1)',
              }}
            />
            {sourceType === 'telegram_contact' && (
              <div style={{ fontSize: '14px', color: 'var(--fg-3)', marginTop: 4 }}>
                Accepts: @username · +phone · t.me link · -100GROUP_ID · -100GROUP#TOPIC. Auto-classifies .pdf/.jpg/.xlsx/.docx.
              </div>
            )}
          </div>

          <div>
            <label style={{
              display: 'block', fontSize: '14px', fontWeight: 700,
              color: 'var(--fg-2)', marginBottom: '6px',
            }}>
              <Building2 className="h-4 w-4 inline mr-1" />Entity
            </label>
            <select
              value={companyId}
              onChange={(e) => setCompanyId(e.target.value as 'dee' | 'dei' | 'dasean' | 'dec')}
              style={{
                width: '100%', border: '1px solid var(--line-1)',
                borderRadius: 'var(--radius-sm)', backgroundColor: 'var(--paper)',
                padding: '8px 12px', fontSize: '14px', fontWeight: 700,
                color: 'var(--fg-1)',
              }}>
              <option value="dee">DEE — Das Experten Eurasia LLC</option>
              <option value="dei">DEI — Das Experten International LLC</option>
              <option value="dasean">DASEAN — Das Experten ASEAN</option>
              <option value="dec">DEC — Das Experten Crypto</option>
            </select>
          </div>

          {error && (
            <div style={{ color: 'var(--status-danger)', fontSize: '14px', fontWeight: 700 }}>
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={onClose} disabled={submitting}
              style={{
                padding: '8px 16px', fontSize: '14px', fontWeight: 700,
                color: 'var(--fg-2)', background: 'transparent',
                border: '1px solid var(--line-1)', borderRadius: 'var(--radius-sm)',
                cursor: 'pointer',
              }}>Cancel</button>
            <button type="button" onClick={submit} disabled={submitting}
              style={{
                padding: '8px 16px', fontSize: '14px', fontWeight: 700,
                color: 'var(--paper)', background: 'var(--fg-1)',
                border: 'none', borderRadius: 'var(--radius-sm)',
                cursor: submitting ? 'wait' : 'pointer',
                opacity: submitting ? 0.6 : 1,
              }}>{submitting ? 'Saving…' : 'Save'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

// =============================================================================
// MODAL: Sources list — view + delete existing sources
// =============================================================================
function SourcesListModal({
  open, onClose, sources, onRefresh,
}: {
  open: boolean; onClose: () => void;
  sources: OperationDocumentSource[]; onRefresh: () => void;
}) {
  const [deleting, setDeleting] = useState<string | null>(null);
  if (!open) return null;

  const removeOne = async (id: string) => {
    if (!confirm('Delete this source? Documents already classified are kept.')) return;
    setDeleting(id);
    try {
      await deleteOperationDocumentSource(id);
      onRefresh();
    } finally {
      setDeleting(null);
    }
  };

  return (
    <div onClick={onClose}
      style={{
        position: 'fixed', inset: 0, backgroundColor: 'rgba(15,15,15,0.50)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50,
      }}>
      <div className="dx-modal-panel" onClick={(e) => e.stopPropagation()}
        style={{
          backgroundColor: 'var(--paper)', borderRadius: 'var(--radius-md)',
          padding: '24px', width: '640px', maxWidth: '95vw',
          maxHeight: '80vh', overflowY: 'auto',
          border: '1px solid var(--line-1)',
        }}>
        <div className="flex items-start justify-between mb-4">
          <h2 style={{
            fontFamily: 'Plus Jakarta Sans, sans-serif',
            fontSize: '18px', fontWeight: 700, color: 'var(--fg-1)',
            textTransform: 'uppercase', letterSpacing: 0,
          }}>Document Sources</h2>
          <button onClick={onClose} style={{ color: 'var(--fg-3)' }}><X className="h-5 w-5" /></button>
        </div>
        {sources.length === 0 ? (
          <p style={{ fontSize: '14px', color: 'var(--fg-3)' }}>No sources yet. Click <b>Add Source</b> to wire up the first one.</p>
        ) : (
          <div className="space-y-2">
            {sources.map((s) => (
              <div key={s.id} style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                padding: '12px', border: '1px solid var(--line-1)',
                borderRadius: 'var(--radius-sm)',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  {s.source_type === 'email_inbox' ? <Mail className="h-4 w-4" /> : <Send className="h-4 w-4" />}
                  <div>
                    <div style={{ fontSize: '14px', fontWeight: 700, color: 'var(--fg-1)' }}>{s.address}</div>
                    <div style={{ fontSize: '14px', color: 'var(--fg-3)' }}>{s.company_id.toUpperCase()} · {s.is_active ? 'active' : 'paused'}</div>
                  </div>
                </div>
                <button onClick={() => removeOne(s.id)} disabled={deleting === s.id}
                  style={{
                    color: 'var(--status-danger)', background: 'transparent',
                    border: '1px solid var(--line-1)', borderRadius: 'var(--radius-sm)',
                    padding: '6px 10px', fontSize: '14px', fontWeight: 700, cursor: 'pointer',
                  }}>
                  <Trash2 className="h-4 w-4 inline" /> {deleting === s.id ? '…' : 'Delete'}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default function OperationsPage() {
  const [operations, setOperations] = useState<Operation[]>([]);

  // Upload document modal state
  const [uploadOpen, setUploadOpen] = useState(false);
  // Document Sources (auto-ingest from Telegram/Email)
  const [sources, setSources] = useState<OperationDocumentSource[]>([]);
  const [addSourceOpen, setAddSourceOpen] = useState(false);
  const [sourcesListOpen, setSourcesListOpen] = useState(false);
  const refreshSources = async () => {
    try {
      const r = await getOperationDocumentSources();
      if (r.success && r.result) setSources(r.result.sources);
    } catch (e) {
      console.error('[ops:sources] load failed', e);
    }
  };
  useEffect(() => { refreshSources(); }, []);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadDrag, setUploadDrag] = useState(false);
  const [uploadResult, setUploadResult] = useState<UploadDocResult | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [manualPickOpId, setManualPickOpId] = useState<string>('');

  // Upload modal — second action ("Attach to existing" vs "Create new")
  // After upload-document returns no_match/low_confidence, Aram can either
  // pick an existing operation OR create a stub from the document.
  const [uploadAction, setUploadAction] = useState<'attach' | 'create'>('attach');

  // Create form state — fields editable, prefilled from backend `prefill`
  const [cfdType, setCfdType] = useState<'sale' | 'purchase' | 'transfer' | 'service' | 'tax'>('purchase');
  const [cfdPartnerId, setCfdPartnerId] = useState<string>('');
  const [cfdManufacturerId, setCfdManufacturerId] = useState<string>('');
  const [cfdCompanyId, setCfdCompanyId] = useState<string>('');
  const [cfdReceivingCompanyId, setCfdReceivingCompanyId] = useState<string>('');
  const [cfdCurrency, setCfdCurrency] = useState<string>('RUB');
  const [cfdAmount, setCfdAmount] = useState<string>('');
  const [cfdDate, setCfdDate] = useState<string>('');

  // Lookup lists for create form
  const [partnersList, setPartnersList] = useState<Partner[]>([]);
  const [manufacturersList, setManufacturersList] = useState<Manufacturer[]>([]);
  const [companiesList, setCompaniesList] = useState<Company[]>([]);
  const [warehousesList, setWarehousesList] = useState<Warehouse[]>([]);
  const [lookupsLoaded, setLookupsLoaded] = useState(false);

  const ensureLookups = async () => {
    if (lookupsLoaded) return;
    try {
      const [p, m, comp, wh] = await Promise.all([
        getPartners(),
        getManufacturers(),
        getCompanies(),
        getWarehouses(),
      ]);
      if (p.success && p.result) setPartnersList(p.result.partners ?? []);
      if (m.success && m.result) setManufacturersList(m.result.manufacturers ?? []);
      if (comp.success && comp.result) setCompaniesList(comp.result.companies ?? []);
      if (wh.success && wh.result) setWarehousesList(wh.result.warehouses ?? []);
      setLookupsLoaded(true);
    } catch (e) {
      console.error('[upload-modal] lookups load failed', e);
    }
  };

  // When a prefill comes back, hydrate the form
  const hydrateFromPrefill = (pf: UploadDocPrefill) => {
    setCfdType(pf.operation_type ?? 'purchase');
    setCfdPartnerId(pf.partner_id ?? '');
    setCfdManufacturerId(pf.manufacturer_id ?? '');
    setCfdCompanyId(pf.our_company_id ?? '');
    setCfdReceivingCompanyId('');
    setCfdCurrency(pf.currency ?? 'RUB');
    setCfdAmount(pf.amount != null ? String(pf.amount) : '');
    setCfdDate(pf.doc_date ?? new Date().toISOString().slice(0, 10));
  };

  const resetUpload = () => {
    setUploadOpen(false);
    setUploadFile(null);
    setUploadResult(null);
    setUploadError(null);
    setUploading(false);
    setManualPickOpId('');
    setUploadAction('attach');
    setCfdType('purchase');
    setCfdPartnerId('');
    setCfdManufacturerId('');
    setCfdCompanyId('');
    setCfdReceivingCompanyId('');
    setCfdCurrency('RUB');
    setCfdAmount('');
    setCfdDate('');
  };

  const handleUploadSubmit = async (forcedOpId?: string) => {
    if (!uploadFile) return;
    setUploading(true);
    setUploadError(null);

    // STRICT MODE: from global Operations page, always route through verification pipeline.
    // forcedOpId mode (attaching to specific op) bypasses pipeline as before.
    if (!forcedOpId) {
      try {
        const formData = new FormData();
        formData.append('file', uploadFile);
        const r = await fetch(`${process.env.NEXT_PUBLIC_API_BASE || 'https://dasoperator-api.dasexperten.workers.dev'}/api/operations/upload-to-pipeline`, {
          method: 'POST',
          body: formData,
        });
        const data = await r.json();
        if (data.success && data.result) {
          // Document went into the verification queue — redirect to review page
          window.location.href = `/inbox/documents/${data.result.extraction_id}`;
        } else {
          setUploadError(data.errors?.[0]?.message ?? 'Upload failed');
        }
      } catch (e) {
        setUploadError(e instanceof Error ? e.message : 'Network error');
      } finally {
        setUploading(false);
      }
      return;
    }

    // LEGACY MODE: attaching to a specific operation (from operation detail page)
    try {
      const res = await uploadOperationDocument(uploadFile, forcedOpId);
      if (res.success && res.result) {
        setUploadResult(res.result);
        if (res.result.mode === 'auto_attached' || res.result.mode === 'manual_attached') {
          const list = await getOperations();
          if (list.success && list.result) setOperations(list.result.operations);
        } else if (res.result.mode === 'low_confidence' || res.result.mode === 'no_match') {
          if (res.result.prefill) hydrateFromPrefill(res.result.prefill);
          ensureLookups();
        }
      } else {
        setUploadError(res.errors?.[0]?.message ?? 'Upload failed');
      }
    } catch (e) {
      setUploadError(e instanceof Error ? e.message : 'Network error');
    } finally {
      setUploading(false);
    }
  };

  // Submit Create-from-document form → POST /api/operations/create-from-document
  const handleCreateFromDoc = async () => {
    if (!uploadResult || uploadResult.mode === 'auto_attached' || uploadResult.mode === 'manual_attached') return;
    const pf = uploadResult.prefill;
    if (!pf) {
      setUploadError('No prefill data — cannot create operation');
      return;
    }
    if (!cfdCompanyId) { setUploadError('Pick our company'); return; }
    if (!cfdCurrency || cfdCurrency.length !== 3) { setUploadError('Currency must be 3-letter ISO'); return; }
    if (!cfdDate) { setUploadError('Pick operation date'); return; }
    if (cfdType === 'sale' && !cfdPartnerId) { setUploadError('Pick partner for sale'); return; }
    if (cfdType === 'purchase' && !cfdManufacturerId && !cfdPartnerId) {
      setUploadError('Pick manufacturer or partner for purchase'); return;
    }
    if (cfdType === 'transfer' && !cfdReceivingCompanyId) {
      setUploadError('Pick receiving company for transfer'); return;
    }

    setUploading(true);
    setUploadError(null);
    try {
      const body: CreateFromDocBody = {
        operation_type: cfdType,
        operation_date: Math.floor(new Date(cfdDate + 'T12:00:00Z').getTime() / 1000),
        our_company_id: cfdCompanyId,
        currency: cfdCurrency.toUpperCase(),
        total_amount: cfdAmount ? Number(cfdAmount) : null,
        r2_key: pf.r2_key,
        filename: pf.filename,
        file_mime: pf.file_mime,
        doc_type: uploadResult.extracted?.doc_type,
        doc_number: uploadResult.extracted?.doc_number ?? null,
        doc_date: uploadResult.extracted?.doc_date ?? null,
        issuer: uploadResult.extracted?.issuer ?? null,
        direction: uploadResult.extracted?.direction,
        line_items: uploadResult.extracted?.line_items ?? [],
      };
      if (cfdType === 'sale') body.partner_id = cfdPartnerId;
      if (cfdType === 'purchase') {
        if (cfdManufacturerId) body.manufacturer_id = cfdManufacturerId;
        if (cfdPartnerId) body.partner_id = cfdPartnerId;
      }
      if (cfdType === 'transfer') body.receiving_company_id = cfdReceivingCompanyId;

      const res = await createOperationFromDocument(body);
      if (res.success && res.result) {
        const reference = res.result.operation.reference;
        const r = res.result.line_items_report;
        // Refresh ops list and close modal
        const list = await getOperations();
        if (list.success && list.result) setOperations(list.result.operations);
        let msg = `Operation ${reference} created`;
        if (r && r.total > 0) {
          msg += `, ${r.matched} of ${r.total} positions parsed from document`;
          if (r.unmatched > 0) msg += ` (${r.unmatched} could not be matched to SKUs — add manually)`;
        } else {
          msg += ', no positions found in document — add manually';
        }
        setActionMsg(msg);
        resetUpload();
      } else {
        setUploadError(res.errors?.[0]?.message ?? 'Failed to create operation');
      }
    } catch (e) {
      setUploadError(e instanceof Error ? e.message : 'Network error');
    } finally {
      setUploading(false);
    }
  };

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [paymentFilter, setPaymentFilter] = useState<string>('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [showCancelled, setShowCancelled] = useState<boolean>(false);

  async function handleCancel(op: Operation) {
    const label = op.reference ?? op.id;
    if (!confirm(`Cancel operation ${label}?\n\nThis will move it to status 'cancelled'. If stock has already moved, a return movement will be written. This action cannot be undone.`)) return;
    setBusyId(op.id);
    setActionMsg(null);
    try {
      const res = await updateOperationStatus(op.id, 'cancelled');
      if (res.success) {
        setOperations((prev) => prev.map((o) => o.id === op.id ? { ...o, status: 'cancelled', payment_state: 'neutral' } : o));
        setActionMsg(`${label} cancelled`);
      } else {
        setActionMsg(`Failed to cancel ${label}: ${res.errors?.[0]?.message ?? 'unknown error'}`);
      }
    } catch (e) {
      setActionMsg(`Network error cancelling ${label}`);
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(op: Operation) {
    const label = op.reference ?? op.id;
    if (!confirm(`Permanently DELETE draft operation ${label}?\n\nThis removes it entirely. Only possible for drafts with no documents, payments, or stock movements. This cannot be undone.`)) return;
    setBusyId(op.id);
    setActionMsg(null);
    try {
      const res = await deleteOperation(op.id);
      if (res.success) {
        setOperations((prev) => prev.filter((o) => o.id !== op.id));
        setActionMsg(`${label} deleted`);
      } else {
        setActionMsg(`Failed to delete ${label}: ${res.errors?.[0]?.message ?? 'unknown error'}`);
      }
    } catch (e) {
      setActionMsg(`Network error deleting ${label}`);
    } finally {
      setBusyId(null);
    }
  }

  useEffect(() => {
    const fetchOps = async () => {
      setLoading(true);
      try {
        const res = await getOperations({ include_cancelled: showCancelled, compact: true });
        if (res.success && res.result) {
          setOperations(res.result.operations);
          setError(null);
        } else {
          setError(res.errors?.[0]?.message ?? 'Failed to load');
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Network error');
      } finally {
        setLoading(false);
      }
    };
    fetchOps();
  }, [showCancelled]);

  const filtered = useMemo(() => {
    return operations.filter((op) => {
      if (search) {
        const q = search.toLowerCase();
        const m = operationReference(op).toLowerCase().includes(q) ||
                  op.vn_invoice_no?.toLowerCase().includes(q) ||
                  op.reference?.toLowerCase().includes(q) ||
                  op.partner_trade_name?.toLowerCase().includes(q) ||
                  op.manufacturer_name?.toLowerCase().includes(q) ||
                  op.contract_no?.toLowerCase().includes(q);
        if (!m) return false;
      }
      if (typeFilter !== 'all') {
        if (op.operation_type !== typeFilter) return false;
      }
      if (statusFilter !== 'all' && op.status !== statusFilter) return false;
      if (paymentFilter !== 'all' && (op.payment_state ?? 'neutral') !== paymentFilter) return false;
      return true;
    });
  }, [operations, search, typeFilter, statusFilter, paymentFilter]);

  // Gmail-style threads — one row per counterparty. The list arrives newest
  // first, so the first op of each group is its head and groups keep the
  // order of their newest operation. Filters run first, grouping second.
  const threads = useMemo(() => {
    const byKey = new Map<string, OpThread>();
    const order: OpThread[] = [];
    // Purchases tab: flat list by operation date, newest first (Owner 2026-12-18).
    // The API orders by created_at, which is not the document date.
    const list = typeFilter === 'purchase'
      ? [...filtered].sort((a, b) =>
          (b.operation_date ?? 0) - (a.operation_date ?? 0) ||
          (b.created_at ?? 0) - (a.created_at ?? 0))
      : filtered;
    for (const op of list) {
      const key = threadKey(op);
      const t = byKey.get(key);
      if (t) {
        t.rest.push(op);
      } else {
        const nt: OpThread = { key, head: op, rest: [] };
        byKey.set(key, nt);
        order.push(nt);
      }
    }
    return order;
  }, [filtered, typeFilter]);

  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  // Monthly roll-ups (TBANK-YYYYMM, STRIPE-YYYYMM): each month is its own line with
  // the month name; one triangle on it lists the month's orders, newest first —
  // T-Bank order numbers, Stripe buyer and country from the .com shop (Owner 2026-10-07).
  const [ordersOpen, setOrdersOpen] = useState<Set<string>>(new Set());
  const [ordersOf, setOrdersOf] = useState<Record<string, Payment[] | 'loading' | 'error'>>({});
  // T-Bank buyers: first name, initial, city (Owner 2026-10-07). Missing → order numbers.
  const [buyersOf, setBuyersOf] = useState<Record<string, TbankOrder[]>>({});
  function toggleOrders(opId: string, stripe = false) {
    setOrdersOpen((prev) => {
      const next = new Set(prev);
      if (next.has(opId)) next.delete(opId); else next.add(opId);
      return next;
    });
    if (stripe) { loadSiteOrders(); return; }
    if (ordersOf[opId] && ordersOf[opId] !== 'error') return;
    setOrdersOf((prev) => ({ ...prev, [opId]: 'loading' }));
    apiGet<{ orders: TbankOrder[] }>(`/api/operations/${opId}/tbank-orders`)
      .then((r) => { if (r.success && r.result) setBuyersOf((prev) => ({ ...prev, [opId]: r.result!.orders })); })
      .catch(() => { /* the order numbers stay */ });
    getPayments({ operation_id: opId })
      .then((r) => setOrdersOf((prev) => ({
        ...prev,
        [opId]: r.success && r.result
          ? [...r.result.payments].sort((a, b) => b.payment_date - a.payment_date)
          : 'error',
      })))
      .catch(() => setOrdersOf((prev) => ({ ...prev, [opId]: 'error' })));
  }

  // dasexperten.com orders (Stripe): loaded once, split by the month they were placed.
  const [siteOrders, setSiteOrders] = useState<SiteOrder[] | 'loading' | 'error' | undefined>(undefined);
  function loadSiteOrders() {
    if (siteOrders && siteOrders !== 'error') return;
    setSiteOrders('loading');
    (async () => {
      const all: SiteOrder[] = [];
      for (let page = 1; page <= 50; page++) {
        const r = await apiGet<{ orders: SiteOrder[]; pagination: { total_pages: number } }>(
          `/api/crm/website/orders?limit=100&page=${page}&sort=date&dir=asc`);
        if (!r.success || !r.result) throw new Error('site orders');
        all.push(...r.result.orders);
        if (page >= r.result.pagination.total_pages) break;
      }
      setSiteOrders(all);
    })().catch(() => setSiteOrders('error'));
  }

  function renderStripeOrders(op: Operation) {
    if (siteOrders === 'loading' || siteOrders === undefined) {
      return <div style={{ fontSize: '13px', color: 'var(--fg-3)', padding: '6px 0' }}>Loading orders…</div>;
    }
    if (siteOrders === 'error') {
      return <div style={{ fontSize: '13px', color: 'var(--brand-rot)', padding: '6px 0' }}>Could not load the orders</div>;
    }
    const ym = (op.reference ?? '').slice(-6);
    const list = siteOrders.filter((o) => o.status === 'paid' && o.created_at.slice(0, 7).replace('-', '') === ym)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    if (list.length === 0) {
      return <div style={{ fontSize: '13px', color: 'var(--fg-3)', padding: '6px 0' }}>No orders this month</div>;
    }
    return (
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {list.map((o) => (
          <div key={o.number} style={{
            display: 'flex', justifyContent: 'space-between', gap: '12px',
            padding: '6px 0', borderBottom: '1px solid var(--border-hairline)',
            fontSize: '13px', whiteSpace: 'nowrap',
          }}>
            <span style={{ display: 'inline-flex', gap: '16px', minWidth: 0 }}>
              <span style={{ color: 'var(--fg-3)' }}>{o.created_at.slice(0, 10)}</span>
              <span style={{ color: 'var(--fg-1)', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {o.customer_name}
              </span>
              <span style={{ color: 'var(--fg-3)', fontWeight: 700 }}>{(o.ship_country ?? '').toUpperCase()}</span>
            </span>
            <span style={{ color: 'var(--fg-1)', fontWeight: 700 }}>
              {`${formatMoney(o.total_cents / 100, o.currency)}\u00A0${o.currency}`}
            </span>
          </div>
        ))}
      </div>
    );
  }

  function renderOrderLines(op: Operation) {
    if (isStripeMonth(op)) return renderStripeOrders(op);
    const buyers = buyersOf[op.id];
    if (buyers && buyers.length > 0) {
      return (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {buyers.map((o) => (
            <div key={o.order_number} style={{
              display: 'flex', justifyContent: 'space-between', gap: '12px',
              padding: '6px 0', borderBottom: '1px solid var(--border-hairline)',
              fontSize: '13px', whiteSpace: 'nowrap',
            }}>
              <span style={{ display: 'inline-flex', gap: '16px', minWidth: 0 }}>
                <span style={{ color: 'var(--fg-3)' }}>{o.paid_at.slice(0, 10)}</span>
                <span style={{ color: 'var(--fg-1)', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {o.buyer ?? o.order_number}
                </span>
                {o.city && <span style={{ color: 'var(--fg-3)', fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis' }}>{o.city}</span>}
              </span>
              <span style={{ color: 'var(--fg-1)', fontWeight: 700 }}>
                {`${formatMoney(o.total_rub, 'RUB')}\u00A0RUB`}
              </span>
            </div>
          ))}
        </div>
      );
    }
    const list = ordersOf[op.id];
    if (list === 'loading' || list === undefined) {
      return <div style={{ fontSize: '13px', color: 'var(--fg-3)', padding: '6px 0' }}>Loading orders…</div>;
    }
    if (list === 'error') {
      return <div style={{ fontSize: '13px', color: 'var(--brand-rot)', padding: '6px 0' }}>Could not load the orders</div>;
    }
    if (list.length === 0) {
      return <div style={{ fontSize: '13px', color: 'var(--fg-3)', padding: '6px 0' }}>Nothing paid this month</div>;
    }
    return (
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {list.map((p) => (
          <div key={p.id} style={{
            display: 'flex', justifyContent: 'space-between', gap: '12px',
            padding: '6px 0', borderBottom: '1px solid var(--border-hairline)',
            fontSize: '13px', whiteSpace: 'nowrap',
          }}>
            <span style={{ display: 'inline-flex', gap: '16px', minWidth: 0 }}>
              <span style={{ color: 'var(--fg-3)' }}>{formatDate(p.payment_date)}</span>
              <span style={{ color: 'var(--fg-1)', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {orderLabel(p)}
              </span>
            </span>
            <span style={{ color: 'var(--fg-1)', fontWeight: 700 }}>
              {`${formatMoney(p.amount, p.currency)}\u00A0${p.currency}`}
            </span>
          </div>
        ))}
      </div>
    );
  }
  function toggleThread(key: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }

  function renderMobileCard(op: Operation, thread?: OpThread, child = false) {
    const sd = statusDot(op.status);
    const ps = op.payment_state ?? 'neutral';
    // Transfers don't have payment — neutral amount colour regardless of payment_state
    const amountColor = op.operation_type === 'transfer' ? 'var(--fg-1)' : (AMOUNT_PAYMENT_COLOR[ps] ?? 'var(--fg-1)');
    const partnerLabel = isMonthlyRollup(op) ? rollupMonthLabel(op) : resolvePartnerLabel(op).label;
    const isBatchRow = (op as { is_batch?: boolean }).is_batch === true;
    const clusterCount = (op as { cluster_count?: number }).cluster_count ?? null;
    const href = isBatchRow ? `/operations/batch/${op.id}` : `/operations/${op.id}`;
    const rollup = isMonthlyRollup(op);
    return (
      <Fragment key={`m-${op.id}`}>
      <Link
        href={href}
        className="bg-card"
        style={{
          display: 'block',
          padding: '12px 14px',
          border: '1px solid var(--border-hairline)',
          borderRadius: 'var(--radius-md)',
          color: 'var(--fg-1)',
          marginLeft: child ? '16px' : undefined,
          backgroundColor: child ? 'var(--paper-sunk)' : undefined,
        }}
      >
        {/* Row 1: reference (left) + thread toggle + status chip (right) */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
          <span style={{ display: 'inline-flex', alignItems: 'baseline', whiteSpace: 'nowrap', minWidth: 0 }}>
            <span style={{ fontSize: '14px', fontWeight: 700, color: 'var(--fg-2)' }}>
              {operationReference(op)}
            </span>
            {thread && thread.rest.length > 0 && (
              <ThreadToggle
                count={thread.rest.length + 1}
                open={expanded.has(thread.key)}
                onToggle={() => toggleThread(thread.key)}
              />
            )}
          </span>
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '4px 10px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: sd.bg,
              border: `1px solid ${sd.border}`,
              color: sd.fg,
              fontSize: '12px',
              fontWeight: 700,
              flexShrink: 0,
              whiteSpace: 'nowrap',
            }}
          >
            <span style={{ width: 8, height: 8, borderRadius: '50%', backgroundColor: sd.fg, display: 'inline-block' }} />
            {op.vn_einvoice_document_id && op.status === 'issued' ? 'Инвойс выпущен' : statusLabel(op.status, op.operation_type)}
          </span>
        </div>

        {op.vn_invoice_no && op.vn_invoice_no !== '0' && <p style={{ fontSize: 13, color: 'var(--fg-2)', marginTop: 6 }}>Инвойс № {op.vn_invoice_no}</p>}
        {/* Row 2: counterparty (bottom-left, bold) + amount stack (bottom-right) */}
        <div style={{
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'space-between',
          gap: '12px',
          marginTop: '10px',
        }}>
          {/* Counterparty — left, takes remaining width */}
          <div className="dx-product-name" style={{
            fontSize: '16px',
            fontWeight: 800,
            minWidth: 0,
            flex: 1,
            whiteSpace: 'normal',
            overflowWrap: 'anywhere',
            lineHeight: 1.2,
          }}>
            {isBatchRow ? `transfer · ${clusterCount ?? 0} ${(clusterCount ?? 0) === 1 ? 'cluster' : 'clusters'}` : partnerLabel}
            {rollup && (
              <OrdersToggle open={ordersOpen.has(op.id)} onToggle={() => toggleOrders(op.id, isStripeMonth(op))} />
            )}
          </div>
          {/* Amount — right, colour = payment state. Batches show pcs count. */}
          <div style={{ flexShrink: 0 }}>
            <span style={{
              fontSize: '18px',
              fontWeight: 800,
              color: isBatchRow ? 'var(--fg-1)' : amountColor,
              whiteSpace: 'nowrap',
              lineHeight: 1,
            }}>
              {isBatchRow ? (
                <>
                  {(op as { total_units?: number }).total_units ?? 0}
                  <span style={{ fontSize: '12px', color: 'var(--fg-3)', marginLeft: '4px', fontWeight: 700 }}>pcs</span>
                </>
              ) : (
                <>
                  {formatMoney(op.total_amount, op.currency)}
                  {op.currency && <span style={{ fontSize: '12px', color: 'var(--fg-3)', marginLeft: '4px', fontWeight: 700 }}>{op.currency}</span>}
                </>
              )}
            </span>
          </div>
        </div>
      </Link>
      {rollup && ordersOpen.has(op.id) && (
        <div style={{
          marginLeft: '16px', padding: '4px 14px',
          border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-md)',
          backgroundColor: 'var(--paper-sunk)',
        }}>
          {renderOrderLines(op)}
        </div>
      )}
      </Fragment>
    );
  }

  function renderDesktopRow(op: Operation, thread?: OpThread, child = false) {
    const tc = TYPE_COLORS[op.operation_type];
    const isBatchRow = (op as { is_batch?: boolean }).is_batch === true;
    const clusterCount = (op as { cluster_count?: number }).cluster_count ?? 0;
    const rollup = isMonthlyRollup(op);
    return (
      <Fragment key={op.id}>
      <tr style={{ borderBottom: '1px solid var(--border-hairline)', backgroundColor: child ? 'var(--paper-sunk)' : undefined }}>
        <td className="px-4 py-3" style={{ fontWeight: 700, color: 'var(--fg-1)', whiteSpace: 'nowrap', paddingLeft: child ? '40px' : undefined }}>
          <Link
            href={isBatchRow ? `/operations/batch/${op.id}` : `/operations/${op.id}`}
            style={{ color: 'var(--fg-1)', textDecoration: 'underline', textDecorationColor: 'var(--border-hairline)', textUnderlineOffset: '3px' }}
          >
            {operationReference(op)}
          </Link>
          {op.vn_invoice_no && op.vn_invoice_no !== '0' && (
            <div style={{ color: 'var(--fg-2)', fontSize: 13, fontWeight: 400, marginTop: 4 }}>Инвойс № {op.vn_invoice_no}</div>
          )}
        </td>
        <td className="px-4 py-3" style={{ color: 'var(--fg-3)', whiteSpace: 'nowrap' }}>{formatDate(op.operation_date)}</td>
        {/* v2 manufacturer fallback — deployed 2026-05-11 */}
        <td className="px-4 py-3" style={{ color: 'var(--fg-1)', fontWeight: 700, whiteSpace: 'nowrap' }}>
          {(() => {
            const label = rollup ? rollupMonthLabel(op) : resolvePartnerLabel(op).label;
            const filterBy = rollup ? (op.reference ?? '').slice(0, -6) : label;
            return label !== '—' ? (
              <span
                role="button"
                tabIndex={0}
                title={`Show only ${filterBy}`}
                onClick={() => setSearch(filterBy)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSearch(filterBy); } }}
                style={{ color: 'var(--fg-1)', cursor: 'pointer', textDecoration: 'underline', textDecorationStyle: 'dotted', textUnderlineOffset: '3px', display: 'inline-block', maxWidth: '160px', overflow: 'hidden', textOverflow: 'ellipsis', verticalAlign: 'bottom' }}
              >
                {label}
              </span>
            ) : (
              <span>{label}</span>
            );
          })()}
          {rollup && (
            <OrdersToggle open={ordersOpen.has(op.id)} onToggle={() => toggleOrders(op.id, isStripeMonth(op))} />
          )}
          {thread && thread.rest.length > 0 && (
            <ThreadToggle
              count={thread.rest.length + 1}
              open={expanded.has(thread.key)}
              onToggle={() => toggleThread(thread.key)}
            />
          )}
        </td>
        <td className="px-4 py-3" style={{ color: 'var(--fg-2)', whiteSpace: 'nowrap' }}>
          {isBatchRow ? (
            <span style={{ color: 'var(--fg-muted)' }}>—</span>
          ) : (
            <ContractRef contractNo={op.contract_no} />
          )}
        </td>
        <td className="px-4 py-3">
          {(() => {
            if (isBatchRow) {
              const mp = (op as { marketplace?: 'OZN' | 'WB' }).marketplace;
              const accepted = (op as { batch_accepted?: boolean }).batch_accepted === true;
              // Accepted: blue for OZON, purple for WB
              // Pending: grey
              let bg = 'var(--paper-sunk)';
              let fg = 'var(--fg-2)';
              if (accepted && mp === 'OZN') {
                bg = 'rgba(0,90,200,0.10)';
                fg = '#1654B8';
              } else if (accepted && mp === 'WB') {
                bg = 'rgba(140,40,160,0.10)';
                fg = '#7A2890';
              }
              return (
                <span className="inline-block" style={{ fontSize: '14px', fontWeight: 500, padding: '3px 10px', backgroundColor: bg, color: fg, borderRadius: 'var(--radius-pill)' }}>
                  transfer
                </span>
              );
            }
            const isService = op.operation_track === 'service';
            const badge = isService ? TYPE_COLORS.service : tc;
            const label = isService ? 'service' : op.operation_type;
            return (
              <span className="inline-block" style={{ fontSize: '14px', fontWeight: 500, padding: '3px 10px', backgroundColor: badge?.bg, color: badge?.fg, borderRadius: 'var(--radius-pill)' }}>
                {label}
              </span>
            );
          })()}
        </td>
        <td className="px-4 py-3 text-right" style={{ color: 'var(--fg-1)', fontWeight: 700, whiteSpace: 'nowrap' }}>
          {isBatchRow ? (
            <span>{(op as { total_units?: number }).total_units ?? 0} <span style={{ color: 'var(--fg-3)', fontWeight: 600, fontSize: '13px' }}>pcs</span></span>
          ) : (
            `${formatMoney(op.total_amount, op.currency)}${op.currency ? ' ' + op.currency : ''}`
          )}
        </td>
        <td className="px-4 py-3">
          <StatusStages op={op} />
        </td>
        <td className="px-4 py-3 text-right">
          <div className="inline-flex items-center gap-2">
            {op.status === 'draft' && (
              <button
                onClick={() => handleDelete(op)}
                disabled={busyId === op.id}
                title="Delete (draft only — permanent)"
                style={{
                  fontSize: '14px', fontWeight: 600,
                  padding: '4px 10px',
                  border: '1px solid rgba(229,32,44,0.3)',
                  borderRadius: 'var(--radius-sm)',
                  color: '#A82029',
                  backgroundColor: busyId === op.id ? 'var(--paper-sunk)' : 'transparent',
                  cursor: busyId === op.id ? 'wait' : 'pointer',
                  display: 'inline-flex', alignItems: 'center', gap: '4px',
                }}
              >
                <Trash2 className="h-3.5 w-3.5" />
                Delete
              </button>
            )}
            {op.status !== 'draft' && op.status !== 'cancelled' && op.status !== 'delivered' && (
              <button
                onClick={() => handleCancel(op)}
                disabled={busyId === op.id}
                title="Cancel operation (reverses stock if shipped)"
                style={{
                  fontSize: '14px', fontWeight: 600,
                  padding: '4px 10px',
                  border: '1px solid var(--border-hairline)',
                  borderRadius: 'var(--radius-sm)',
                  color: 'var(--fg-2)',
                  backgroundColor: busyId === op.id ? 'var(--paper-sunk)' : 'transparent',
                  cursor: busyId === op.id ? 'wait' : 'pointer',
                  display: 'inline-flex', alignItems: 'center', gap: '4px',
                }}
              >
                <X className="h-3.5 w-3.5" />
                Cancel
              </button>
            )}
            {(op.status === 'cancelled' || op.status === 'delivered') && (
              <span style={{ fontSize: '14px', color: 'var(--fg-muted)' }}>—</span>
            )}
          </div>
        </td>
      </tr>
      {rollup && ordersOpen.has(op.id) && (
        <tr style={{ borderBottom: '1px solid var(--border-hairline)', backgroundColor: 'var(--paper-sunk)' }}>
          <td colSpan={8} style={{ padding: '4px 16px 8px 40px' }}>
            <div style={{ maxWidth: '560px' }}>{renderOrderLines(op)}</div>
          </td>
        </tr>
      )}
      </Fragment>
    );
  }

  return (
    <div className="erp-compact-page space-y-8 max-w-7xl">
      <div className="erp-page-heading dx-keep-flex flex items-start justify-between dx-header-wrap">
        <div>
          <div className="dx-eyebrow-rot dx-hide-mobile" style={{ marginBottom: '8px' }}>
            Operations
          </div>
          <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 'var(--fs-display-md)', fontWeight: 900, color: 'var(--fg-1)' }}>
            Operations
          </h1>
          <p className="mt-2" style={{ fontSize: '14px', color: 'var(--fg-2)' }}>
            {loading ? 'Loading...' : `${operations.length} across all partners · ${filtered.length} shown · ${threads.length} ${threads.length === 1 ? 'counterparty' : 'counterparties'}`}
          </p>
        </div>
        <MobilePageActions>
          <Link href="/operations/vietnam" className="inline-flex items-center gap-2 px-3 py-2">Импорт заказа Вьетнам</Link>
          <button
            onClick={() => setSourcesListOpen(true)}
            className="inline-flex items-center gap-2 px-3 py-2"
            style={{
              backgroundColor: 'var(--paper)', color: 'var(--fg-2)',
              border: '1px solid var(--line-1)',
              borderRadius: 'var(--radius-sm)', fontSize: '14px', fontWeight: 700,
              cursor: 'pointer',
            }}
            title="View existing document sources"
          >
            <Send className="h-4 w-4" />
            {sources.length} {sources.length === 1 ? 'source' : 'sources'}
          </button>
          <button
            onClick={() => setAddSourceOpen(true)}
            className="inline-flex items-center gap-2 px-3 py-2"
            style={{
              backgroundColor: 'var(--paper)', color: 'var(--fg-1)',
              border: '1px solid var(--line-1)',
              borderRadius: 'var(--radius-sm)', fontSize: '14px', fontWeight: 700,
            }}
          >
            <Plus className="h-4 w-4" />
            Add Source
          </button>
          <button
            onClick={() => setUploadOpen(true)}
            className="inline-flex items-center gap-2 px-3 py-2"
            style={{
              backgroundColor: 'var(--fg-1)', color: 'var(--paper)',
              border: '1px solid var(--fg-1)',
              borderRadius: 'var(--radius-sm)', fontSize: '14px', fontWeight: 700,
            }}
          >
            <Upload className="h-4 w-4" />
            Upload Document
          </button>
          <Link
            href="/inbox/documents"
            className="inline-flex items-center gap-2 px-3 py-2"
            style={{
              backgroundColor: 'var(--paper)', color: 'var(--fg-1)',
              border: '1px solid var(--line-1)',
              borderRadius: 'var(--radius-sm)', fontSize: '14px', fontWeight: 700,
              textDecoration: 'none',
            }}
          >
            <AlertCircle className="h-4 w-4" />
            Triage
          </Link>
          <Link
            href="/operations/new"
            className="inline-flex items-center gap-2 px-3 py-2"
            style={{
              backgroundColor: 'var(--brand-rot)', color: 'var(--paper)',
              borderRadius: 'var(--radius-sm)', fontSize: '14px', fontWeight: 600,
            }}
          >
            <Plus className="h-4 w-4" />
            Add new
          </Link>
        </MobilePageActions>
      </div>

      <div className="dx-ribbon-rule" />

      <div className="space-y-3">
        <div className="relative max-w-xl">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4" style={{ color: 'var(--fg-muted)' }} />
          <input type="text" placeholder="Search by reference, partner, or contract..." value={search} onChange={(e) => setSearch(e.target.value)}
            className="w-full pl-10 pr-4 py-2"
            style={{ fontSize: '14px', backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)', color: 'var(--fg-1)' }} />
        </div>
        {/* Type tabs — desktop */}
        <div className="dx-hide-mobile flex items-center gap-1 flex-wrap"
             style={{ borderBottom: '1px solid var(--border-hairline)', marginBottom: '8px' }}>
          {([
            { id: 'all',      label: 'All',       activeColor: 'var(--fg-1)' },
            { id: 'sale',     label: 'Sales',     activeColor: 'var(--status-success)' },
            { id: 'purchase', label: 'Purchases', activeColor: 'var(--line-innoweiss)' },
            { id: 'transfer', label: 'Transfers', activeColor: 'var(--fg-2)' },
            { id: 'service',  label: 'Services',  activeColor: '#C46B14' },
            { id: 'tax',      label: 'Taxes',     activeColor: '#7A1F1F' },
          ] as { id: string; label: string; activeColor: string }[]).map((t) => {
            const isActive = typeFilter === t.id;
            const count = t.id === 'all'
              ? operations.length
              : operations.filter((o) => o.operation_type === t.id).length;
            return (
              <button key={t.id} type="button" onClick={() => setTypeFilter(t.id)}
                style={{
                  padding: '10px 16px',
                  fontSize: '14px',
                  fontWeight: isActive ? 700 : 500,
                  color: isActive ? t.activeColor : 'var(--fg-2)',
                  background: 'transparent',
                  border: 'none',
                  borderBottom: isActive ? `2px solid ${t.activeColor}` : '2px solid transparent',
                  cursor: 'pointer',
                  marginBottom: '-1px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                }}>
                <span>{t.label}</span>
                <span style={{ fontWeight: 700, fontSize: '13px', color: isActive ? t.activeColor : 'var(--fg-muted)' }}>{count}</span>
              </button>
            );
          })}
        </div>

        <div className="dx-hide-mobile flex gap-3 flex-wrap">
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}
            className="px-3 py-2"
            style={{ fontSize: '14px', backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)' }}>
            <option value="all">All statuses</option>
            <option value="draft">Draft</option>
            <option value="issued">Issued / To pay</option>
            <option value="order_fulfilment">Boxing</option>
            <option value="production">Production</option>
            <option value="stocked">Stocked</option>
            <option value="shipped">Shipped</option>
            <option value="delivered">Delivered</option>
            <option value="cancelled">Cancelled</option>
          </select>
          <select value={paymentFilter} onChange={(e) => setPaymentFilter(e.target.value)}
            className="px-3 py-2"
            style={{ fontSize: '14px', backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)' }}>
            <option value="all">All payments</option>
            <option value="unpaid">Unpaid</option>
            <option value="partial">Partial</option>
            <option value="paid">Paid</option>
            <option value="neutral">No overlay</option>
          </select>
          <label className="inline-flex items-center gap-2" style={{
            fontSize: '14px', color: 'var(--fg-2)', padding: '6px 10px',
            border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--paper-sunk)', cursor: 'pointer',
          }}>
            <input type="checkbox" checked={showCancelled} onChange={(e) => setShowCancelled(e.target.checked)} />
            Show cancelled
          </label>
        </div>

        {/* Mobile filter — single 'All types' dropdown full-width */}
        <div className="dx-show-mobile">
          <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}
            className="px-3 py-2"
            style={{ width: '100%', backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)', color: 'var(--fg-1)' }}>
            <option value="all">All types ({operations.length})</option>
            <option value="sale">Sales ({operations.filter((o) => o.operation_type === 'sale').length})</option>
            <option value="purchase">Purchases ({operations.filter((o) => o.operation_type === 'purchase').length})</option>
            <option value="transfer">Transfers ({operations.filter((o) => o.operation_type === 'transfer').length})</option>
            <option value="service">Services ({operations.filter((o) => o.operation_type === 'service').length})</option>
            <option value="tax">Taxes ({operations.filter((o) => o.operation_type === 'tax').length})</option>
          </select>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-16"><Loader2 className="h-6 w-6 animate-spin" style={{ color: 'var(--fg-muted)' }} /></div>
      ) : error ? (
        <div className="p-4" style={{ fontSize: '14px', backgroundColor: 'rgba(229,32,44,0.05)', border: '1px solid rgba(229,32,44,0.2)', color: 'var(--brand-rot)', borderRadius: 'var(--radius-sm)' }}>Error: {error}</div>
      ) : (
        <>
          {actionMsg && (
            <div className="px-4 py-3 mb-3" style={{
              fontSize: '14px',
              color: 'var(--fg-1)',
              backgroundColor: 'rgba(46,125,79,0.08)',
              border: '1px solid rgba(46,125,79,0.2)',
              borderRadius: 'var(--radius-sm)',
            }}>
              {actionMsg}
            </div>
          )}

        {/* Mobile card list — shown on phones (<768px) only.
            Layout per card:
              ┌──────────────────────────────────────┐
              │ DEE-26050706                  [• ]   │  status colour chip (no text)
              │ Partner Name (bold)                  │
              │           $12,450 USD                │  amount colour = payment state
              │                              DEE     │  entity abbreviation
              └──────────────────────────────────────┘ */}
        <div className="dx-show-mobile" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          {filtered.length === 0 ? (
            <div className="text-center py-12" style={{ color: 'var(--fg-3)' }}>No operations match the filters</div>
          ) : (
            threads.map((t) => (
              <Fragment key={`mt-${t.key}`}>
                {renderMobileCard(t.head, t)}
                {expanded.has(t.key) && t.rest.map((op) => renderMobileCard(op, undefined, true))}
              </Fragment>
            ))
          )}
        </div>

        <div className="dx-hide-mobile bg-card overflow-hidden" style={{ border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-md)' }}>
          <table className="w-full" style={{ fontSize: '14px', fontFamily: 'var(--font-sans)' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--border-hairline)' }}>
                <Th>Reference</Th><Th>Date</Th><Th>Partner</Th><Th>Contract</Th><Th>Type</Th><Th align="right">Total</Th><Th>Status</Th><Th align="right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr><td colSpan={8} className="text-center py-12" style={{ color: 'var(--fg-3)' }}>No operations match the filters</td></tr>
              ) : (
                threads.map((t) => (
                  <Fragment key={`t-${t.key}`}>
                    {renderDesktopRow(t.head, t)}
                    {expanded.has(t.key) && t.rest.map((op) => renderDesktopRow(op, undefined, true))}
                  </Fragment>
                ))
              )}
            </tbody>
          </table>
        </div>
        </>
      )}

      <div className="flex items-center gap-6 flex-wrap" style={{ fontSize: '14px', color: 'var(--fg-3)', paddingTop: '8px' }}>
        <span style={{ fontWeight: 500, color: 'var(--fg-2)' }}>Payment:</span>
        <LegendDot color={PAYMENT_OVERLAY.unpaid!.dot} label="Not paid" />
        <LegendDot color={PAYMENT_OVERLAY.partial!.dot} label="Partially paid" />
        <LegendDot color={PAYMENT_OVERLAY.paid!.dot} label="Fully paid" />
      </div>

      <AddSourceModal
        open={addSourceOpen}
        onClose={() => setAddSourceOpen(false)}
        onCreated={refreshSources}
      />
      <SourcesListModal
        open={sourcesListOpen}
        onClose={() => setSourcesListOpen(false)}
        sources={sources}
        onRefresh={refreshSources}
      />

      {uploadOpen && (
        <div
          onClick={resetUpload}
          style={{
            position: 'fixed', inset: 0, backgroundColor: 'rgba(15,15,15,0.50)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            zIndex: 50, padding: '24px',
          }}
        >
          <div
            className="dx-modal-panel" onClick={(e) => e.stopPropagation()}
            style={{
              backgroundColor: 'var(--paper)', borderRadius: 'var(--radius-md)',
              padding: '24px', width: '640px', maxWidth: '95vw',
              maxHeight: '90vh', overflowY: 'auto',
              border: '1px solid var(--line-1)',
            }}
          >
            <div className="flex items-start justify-between mb-4">
              <div>
                <h2 style={{
                  fontFamily: 'Plus Jakarta Sans, sans-serif',
                  fontSize: '18px', fontWeight: 700, color: 'var(--fg-1)',
                  textTransform: 'uppercase', marginBottom: '4px',
                }}>
                  Create operation from document
                </h2>
                <p style={{ fontSize: '14px', color: 'var(--fg-2)' }}>
                  Drop an invoice, packing list, or other document. We will read it and create a new operation. If a matching operation already exists, we will attach the document to it instead of creating a duplicate.
                </p>
              </div>
              <button onClick={resetUpload} style={{ color: 'var(--fg-3)' }}>
                <X className="h-5 w-5" />
              </button>
            </div>

            {!uploadResult && (
              <>
                <label
                  onDragOver={(e) => { e.preventDefault(); setUploadDrag(true); }}
                  onDragLeave={() => setUploadDrag(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setUploadDrag(false);
                    const f = e.dataTransfer.files?.[0];
                    if (f) setUploadFile(f);
                  }}
                  style={{
                    display: 'block', padding: '48px 24px',
                    border: `2px dashed ${uploadDrag ? 'var(--fg-1)' : 'var(--line-1)'}`,
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: uploadDrag ? 'var(--paper-sunk)' : 'var(--paper)',
                    textAlign: 'center', cursor: 'pointer',
                  }}
                >
                  <input
                    type="file"
                    accept=".pdf,.csv,.xlsx,.xls,.docx,.png,.jpg,.jpeg,.txt"
                    onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
                    style={{ display: 'none' }}
                  />
                  <Upload className="h-8 w-8 mx-auto mb-3" style={{ color: 'var(--fg-3)' }} />
                  <div style={{ fontSize: '14px', fontWeight: 700, color: 'var(--fg-1)', marginBottom: '4px' }}>
                    {uploadFile ? uploadFile.name : 'Drop file here or click to browse'}
                  </div>
                  <div style={{ fontSize: '14px', color: 'var(--fg-3)' }}>
                    {uploadFile ? `${(uploadFile.size / 1024).toFixed(1)} KB` : 'PDF, DOCX, XLSX, CSV, images'}
                  </div>
                </label>

                {uploadError && (
                  <div style={{
                    marginTop: '12px', padding: '12px',
                    border: '1px solid var(--status-danger)', borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'rgba(229,32,44,0.10)', color: '#A82029',
                    fontSize: '14px', fontWeight: 700,
                  }}>
                    {uploadError}
                  </div>
                )}

                <div className="flex justify-end gap-2 mt-6">
                  <button onClick={resetUpload} style={{
                    padding: '8px 16px', border: '1px solid var(--line-1)',
                    borderRadius: 'var(--radius-sm)', backgroundColor: 'var(--paper)',
                    color: 'var(--fg-1)', fontSize: '14px', fontWeight: 700,
                  }}>
                    Cancel
                  </button>
                  <button
                    disabled={!uploadFile || uploading}
                    onClick={() => handleUploadSubmit()}
                    style={{
                      padding: '8px 16px', borderRadius: 'var(--radius-sm)',
                      backgroundColor: 'var(--fg-1)', color: 'var(--paper)',
                      fontSize: '14px', fontWeight: 700,
                      opacity: uploadFile && !uploading ? 1 : 0.4,
                      cursor: uploadFile && !uploading ? 'pointer' : 'not-allowed',
                      display: 'inline-flex', alignItems: 'center', gap: '8px',
                    }}
                  >
                    {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                    {uploading ? 'Reading the document...' : 'Create operation from document'}
                  </button>
                </div>
              </>
            )}

            {uploadResult && (uploadResult.mode === 'auto_attached' || uploadResult.mode === 'manual_attached') && (
              <div style={{
                padding: '16px',
                backgroundColor: 'rgba(46,125,79,0.10)',
                border: '1px solid var(--status-success)',
                borderRadius: 'var(--radius-sm)',
              }}>
                <div className="flex items-center gap-2 mb-2">
                  <CheckCircle2 className="h-5 w-5" style={{ color: 'var(--status-success)' }} />
                  <span style={{ fontSize: '14px', fontWeight: 700, color: 'var(--fg-1)', textTransform: 'uppercase' }}>
                    {uploadResult.mode === 'auto_attached' ? 'Auto-attached' : 'Attached'}
                  </span>
                </div>
                <div style={{ fontSize: '14px', color: 'var(--fg-1)', display: 'grid', gap: '4px' }}>
                  <div>
                    <span style={{ color: 'var(--fg-2)' }}>Operation:</span>{' '}
                    <span style={{ fontWeight: 700, color: 'var(--brand-rot)' }}>
                      {uploadResult.operation_reference}
                    </span>
                  </div>
                  {uploadResult.mode === 'auto_attached' && uploadResult.extracted && (
                    <>
                      <div>
                        <span style={{ color: 'var(--fg-2)' }}>Detected type:</span>{' '}
                        <span style={{ fontWeight: 700 }}>{uploadResult.extracted.doc_type}</span>
                      </div>
                      {uploadResult.extracted.amount && uploadResult.extracted.currency && (
                        <div>
                          <span style={{ color: 'var(--fg-2)' }}>Amount:</span>{' '}
                          <span style={{ fontWeight: 700 }}>{uploadResult.extracted.amount} {uploadResult.extracted.currency}</span>
                        </div>
                      )}
                      <div style={{ fontSize: '14px', color: 'var(--fg-3)' }}>
                        Confidence: {Math.round(uploadResult.extracted.confidence * 100)}%
                      </div>
                    </>
                  )}
                </div>
                <div className="flex justify-end mt-4">
                  <button onClick={resetUpload} style={{
                    padding: '8px 16px', borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--fg-1)', color: 'var(--paper)',
                    fontSize: '14px', fontWeight: 700, cursor: 'pointer',
                  }}>
                    Done
                  </button>
                </div>
              </div>
            )}

            {uploadResult && (uploadResult.mode === 'low_confidence' || uploadResult.mode === 'no_match' || uploadResult.mode === 'unreadable' || uploadResult.mode === 'no_llm') && (
              <div>
                <div style={{
                  padding: '12px 16px', marginBottom: '12px',
                  border: '1px solid var(--line-1)', borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--paper-sunk)',
                }}>
                  <div style={{ fontSize: '14px', fontWeight: 700, color: 'var(--fg-1)', marginBottom: '6px', textTransform: 'uppercase' }}>
                    {uploadResult.mode === 'low_confidence' ? 'Low confidence match — please confirm' :
                     uploadResult.mode === 'unreadable' ? 'Could not read document' :
                     uploadResult.mode === 'no_llm' ? 'LLM not configured' :
                     'No matching operation reference found'}
                  </div>
                  {uploadResult.extracted && uploadResult.extracted.operation_reference && (
                    <div style={{ fontSize: '14px', color: 'var(--fg-2)' }}>
                      LLM suggested: <span style={{ fontWeight: 700 }}>{uploadResult.extracted.operation_reference}</span>
                      {' '}({Math.round((uploadResult.extracted.confidence ?? 0) * 100)}% confidence)
                    </div>
                  )}
                  {uploadResult.extracted?.doc_type && (
                    <div style={{ fontSize: '14px', color: 'var(--fg-3)', marginTop: '4px' }}>
                      Detected: {uploadResult.extracted.doc_type}
                      {uploadResult.extracted.amount ? `, ${uploadResult.extracted.amount} ${uploadResult.extracted.currency ?? ''}` : ''}
                      {uploadResult.extracted.issuer ? ` · Issuer: ${uploadResult.extracted.issuer}` : ''}
                      {uploadResult.extracted.counterparty ? ` · Counterparty: ${uploadResult.extracted.counterparty}` : ''}
                    </div>
                  )}
                </div>

                {/* Action tabs: Attach to existing | Create new */}
                <div style={{
                  display: 'flex', gap: '0', marginBottom: '16px',
                  borderBottom: '1px solid var(--line-1)',
                }}>
                  <button
                    onClick={() => setUploadAction('attach')}
                    style={{
                      flex: 1, padding: '10px 12px', fontSize: '14px', fontWeight: 700,
                      backgroundColor: uploadAction === 'attach' ? 'var(--paper)' : 'transparent',
                      color: uploadAction === 'attach' ? 'var(--fg-1)' : 'var(--fg-3)',
                      borderTop: uploadAction === 'attach' ? '1px solid var(--line-1)' : '1px solid transparent',
                      borderLeft: uploadAction === 'attach' ? '1px solid var(--line-1)' : '1px solid transparent',
                      borderRight: uploadAction === 'attach' ? '1px solid var(--line-1)' : '1px solid transparent',
                      borderBottom: uploadAction === 'attach' ? '1px solid var(--paper)' : 'none',
                      marginBottom: '-1px',
                      cursor: 'pointer',
                    }}
                  >
                    Attach to existing operation
                  </button>
                  <button
                    onClick={() => { setUploadAction('create'); ensureLookups(); }}
                    style={{
                      flex: 1, padding: '10px 12px', fontSize: '14px', fontWeight: 700,
                      backgroundColor: uploadAction === 'create' ? 'var(--paper)' : 'transparent',
                      color: uploadAction === 'create' ? 'var(--fg-1)' : 'var(--fg-3)',
                      borderTop: uploadAction === 'create' ? '1px solid var(--line-1)' : '1px solid transparent',
                      borderLeft: uploadAction === 'create' ? '1px solid var(--line-1)' : '1px solid transparent',
                      borderRight: uploadAction === 'create' ? '1px solid var(--line-1)' : '1px solid transparent',
                      borderBottom: uploadAction === 'create' ? '1px solid var(--paper)' : 'none',
                      marginBottom: '-1px',
                      cursor: 'pointer',
                    }}
                  >
                    Create new operation
                  </button>
                </div>

                {/* ATTACH MODE */}
                {uploadAction === 'attach' && (
                  <>
                    <label style={{ fontSize: '14px', color: 'var(--fg-2)', fontWeight: 700, display: 'block', marginBottom: '4px' }}>
                      Pick an operation
                    </label>
                    <select
                      value={manualPickOpId}
                      onChange={(e) => setManualPickOpId(e.target.value)}
                      style={{
                        width: '100%', padding: '8px 12px', fontSize: '14px', fontWeight: 700,
                        border: '1px solid var(--line-1)', borderRadius: 'var(--radius-sm)',
                        backgroundColor: 'var(--paper)', color: 'var(--fg-1)', marginBottom: '12px',
                      }}
                    >
                      <option value="">— Select operation —</option>
                      {(uploadResult.candidates ?? []).map((op: OperationCandidate) => {
                        const d = new Date(op.operation_date * 1000).toISOString().slice(0, 10);
                        const amt = op.total_amount ? ` · ${op.total_amount} ${op.currency ?? ''}` : '';
                        const partner = op.partner_name ? ` · ${op.partner_name}` : '';
                        return (
                          <option key={op.id} value={op.id}>
                            {op.reference} · {d} · {op.status}{amt}{partner}
                          </option>
                        );
                      })}
                    </select>

                    {uploadError && (
                      <div style={{
                        marginBottom: '12px', padding: '12px',
                        border: '1px solid var(--status-danger)', borderRadius: 'var(--radius-sm)',
                        backgroundColor: 'rgba(229,32,44,0.10)', color: '#A82029',
                        fontSize: '14px', fontWeight: 700,
                      }}>
                        {uploadError}
                      </div>
                    )}

                    <div className="flex justify-end gap-2">
                      <button onClick={resetUpload} style={{
                        padding: '8px 16px', border: '1px solid var(--line-1)',
                        borderRadius: 'var(--radius-sm)', backgroundColor: 'var(--paper)',
                        color: 'var(--fg-1)', fontSize: '14px', fontWeight: 700,
                      }}>
                        Cancel
                      </button>
                      <button
                        disabled={!manualPickOpId || uploading}
                        onClick={() => handleUploadSubmit(manualPickOpId)}
                        style={{
                          padding: '8px 16px', borderRadius: 'var(--radius-sm)',
                          backgroundColor: 'var(--fg-1)', color: 'var(--paper)',
                          fontSize: '14px', fontWeight: 700,
                          opacity: manualPickOpId && !uploading ? 1 : 0.4,
                          cursor: manualPickOpId && !uploading ? 'pointer' : 'not-allowed',
                          display: 'inline-flex', alignItems: 'center', gap: '8px',
                        }}
                      >
                        {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                        Attach
                      </button>
                    </div>
                  </>
                )}

                {/* CREATE MODE */}
                {uploadAction === 'create' && (
                  <>
                    {!uploadResult.prefill ? (
                      <div style={{
                        padding: '12px', marginBottom: '12px',
                        backgroundColor: 'var(--paper-sunk)',
                        border: '1px solid var(--line-1)', borderRadius: 'var(--radius-sm)',
                        fontSize: '14px', color: 'var(--fg-2)',
                      }}>
                        No prefill data available (LLM did not extract enough info). Please attach to an existing operation instead.
                      </div>
                    ) : (
                      <>
                        <div style={{
                          padding: '10px 12px', marginBottom: '12px',
                          backgroundColor: 'rgba(212,160,23,0.10)',
                          border: '1px solid rgba(212,160,23,0.5)',
                          borderRadius: 'var(--radius-sm)',
                          fontSize: '13px', color: '#7A5C00', lineHeight: 1.5,
                        }}>
                          A stub operation will be created in <span style={{ fontWeight: 700 }}>draft</span> status without line items.
                          You can add positions later from the operation page.
                        </div>

                        {/* Type selector */}
                        <label style={{ fontSize: '14px', color: 'var(--fg-2)', fontWeight: 700, display: 'block', marginBottom: '4px' }}>
                          Operation type
                        </label>
                        <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
                          {(['sale', 'purchase', 'transfer'] as const).map((t) => (
                            <button
                              key={t}
                              onClick={() => setCfdType(t)}
                              style={{
                                flex: 1, padding: '8px 12px', fontSize: '14px', fontWeight: 700,
                                border: '1px solid var(--line-1)', borderRadius: 'var(--radius-sm)',
                                backgroundColor: cfdType === t ? 'var(--fg-1)' : 'var(--paper)',
                                color: cfdType === t ? 'var(--paper)' : 'var(--fg-1)',
                                cursor: 'pointer',
                                textTransform: 'capitalize',
                              }}
                            >
                              {t}
                            </button>
                          ))}
                        </div>

                        {/* Two-column grid for form fields */}
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginBottom: '12px' }}>
                          {/* Partner — sale, optional for purchase */}
                          {(cfdType === 'sale' || cfdType === 'purchase') && (
                            <div>
                              <label style={{ fontSize: '14px', color: 'var(--fg-2)', fontWeight: 700, display: 'block', marginBottom: '4px' }}>
                                Partner {cfdType === 'sale' ? '*' : '(or manufacturer)'}
                              </label>
                              <select
                                value={cfdPartnerId}
                                onChange={(e) => setCfdPartnerId(e.target.value)}
                                style={{
                                  width: '100%', padding: '8px 10px', fontSize: '14px', fontWeight: 700,
                                  border: '1px solid var(--line-1)', borderRadius: 'var(--radius-sm)',
                                  backgroundColor: 'var(--paper)', color: 'var(--fg-1)',
                                }}
                              >
                                <option value="">— None —</option>
                                {partnersList.map((p) => (
                                  <option key={p.id} value={p.id}>{p.trade_name ?? p.id}</option>
                                ))}
                              </select>
                            </div>
                          )}

                          {/* Manufacturer — purchase */}
                          {cfdType === 'purchase' && (
                            <div>
                              <label style={{ fontSize: '14px', color: 'var(--fg-2)', fontWeight: 700, display: 'block', marginBottom: '4px' }}>
                                Manufacturer
                              </label>
                              <select
                                value={cfdManufacturerId}
                                onChange={(e) => setCfdManufacturerId(e.target.value)}
                                style={{
                                  width: '100%', padding: '8px 10px', fontSize: '14px', fontWeight: 700,
                                  border: '1px solid var(--line-1)', borderRadius: 'var(--radius-sm)',
                                  backgroundColor: 'var(--paper)', color: 'var(--fg-1)',
                                }}
                              >
                                <option value="">— None —</option>
                                {manufacturersList.map((m) => (
                                  <option key={m.id} value={m.id}>{m.name}</option>
                                ))}
                              </select>
                            </div>
                          )}

                          {/* Our company */}
                          <div>
                            <label style={{ fontSize: '14px', color: 'var(--fg-2)', fontWeight: 700, display: 'block', marginBottom: '4px' }}>
                              Our company *
                            </label>
                            <select
                              value={cfdCompanyId}
                              onChange={(e) => setCfdCompanyId(e.target.value)}
                              style={{
                                width: '100%', padding: '8px 10px', fontSize: '14px', fontWeight: 700,
                                border: '1px solid var(--line-1)', borderRadius: 'var(--radius-sm)',
                                backgroundColor: 'var(--paper)', color: 'var(--fg-1)',
                              }}
                            >
                              <option value="">— Select —</option>
                              {companiesList.map((c) => (
                                <option key={c.id} value={c.id}>{c.abbreviation ?? c.id} — {c.legal_name}</option>
                              ))}
                            </select>
                          </div>

                          {/* Receiving company — transfer */}
                          {cfdType === 'transfer' && (
                            <div>
                              <label style={{ fontSize: '14px', color: 'var(--fg-2)', fontWeight: 700, display: 'block', marginBottom: '4px' }}>
                                Receiving company *
                              </label>
                              <select
                                value={cfdReceivingCompanyId}
                                onChange={(e) => setCfdReceivingCompanyId(e.target.value)}
                                style={{
                                  width: '100%', padding: '8px 10px', fontSize: '14px', fontWeight: 700,
                                  border: '1px solid var(--line-1)', borderRadius: 'var(--radius-sm)',
                                  backgroundColor: 'var(--paper)', color: 'var(--fg-1)',
                                }}
                              >
                                <option value="">— Select —</option>
                                {companiesList.filter((c) => c.id !== cfdCompanyId).map((c) => (
                                  <option key={c.id} value={c.id}>{c.abbreviation ?? c.id}</option>
                                ))}
                              </select>
                            </div>
                          )}

                          {/* Currency */}
                          <div>
                            <label style={{ fontSize: '14px', color: 'var(--fg-2)', fontWeight: 700, display: 'block', marginBottom: '4px' }}>
                              Currency *
                            </label>
                            <select
                              value={cfdCurrency}
                              onChange={(e) => setCfdCurrency(e.target.value)}
                              style={{
                                width: '100%', padding: '8px 10px', fontSize: '14px', fontWeight: 700,
                                border: '1px solid var(--line-1)', borderRadius: 'var(--radius-sm)',
                                backgroundColor: 'var(--paper)', color: 'var(--fg-1)',
                              }}
                            >
                              {['RUB', 'USD', 'EUR', 'CNY', 'VND', 'AED', 'AMD'].map((cur) => (
                                <option key={cur} value={cur}>{cur}</option>
                              ))}
                            </select>
                          </div>

                          {/* Total amount */}
                          <div>
                            <label style={{ fontSize: '14px', color: 'var(--fg-2)', fontWeight: 700, display: 'block', marginBottom: '4px' }}>
                              Total amount
                            </label>
                            <input
                              type="number"
                              step="0.01"
                              value={cfdAmount}
                              onChange={(e) => setCfdAmount(e.target.value)}
                              placeholder="0.00"
                              style={{
                                width: '100%', padding: '8px 10px', fontSize: '14px', fontWeight: 700,
                                border: '1px solid var(--line-1)', borderRadius: 'var(--radius-sm)',
                                backgroundColor: 'var(--paper)', color: 'var(--fg-1)',
                              }}
                            />
                          </div>

                          {/* Date */}
                          <div>
                            <label style={{ fontSize: '14px', color: 'var(--fg-2)', fontWeight: 700, display: 'block', marginBottom: '4px' }}>
                              Operation date *
                            </label>
                            <input
                              type="date"
                              value={cfdDate}
                              onChange={(e) => setCfdDate(e.target.value)}
                              style={{
                                width: '100%', padding: '8px 10px', fontSize: '14px', fontWeight: 700,
                                border: '1px solid var(--line-1)', borderRadius: 'var(--radius-sm)',
                                backgroundColor: 'var(--paper)', color: 'var(--fg-1)',
                              }}
                            />
                          </div>
                        </div>

                        {uploadError && (
                          <div style={{
                            marginBottom: '12px', padding: '12px',
                            border: '1px solid var(--status-danger)', borderRadius: 'var(--radius-sm)',
                            backgroundColor: 'rgba(229,32,44,0.10)', color: '#A82029',
                            fontSize: '14px', fontWeight: 700,
                          }}>
                            {uploadError}
                          </div>
                        )}

                        <div className="flex justify-end gap-2">
                          <button onClick={resetUpload} style={{
                            padding: '8px 16px', border: '1px solid var(--line-1)',
                            borderRadius: 'var(--radius-sm)', backgroundColor: 'var(--paper)',
                            color: 'var(--fg-1)', fontSize: '14px', fontWeight: 700,
                          }}>
                            Cancel
                          </button>
                          <button
                            disabled={uploading}
                            onClick={handleCreateFromDoc}
                            style={{
                              padding: '8px 16px', borderRadius: 'var(--radius-sm)',
                              backgroundColor: '#C4302B', color: 'white',
                              fontSize: '14px', fontWeight: 700,
                              opacity: uploading ? 0.6 : 1,
                              cursor: uploading ? 'not-allowed' : 'pointer',
                              display: 'inline-flex', alignItems: 'center', gap: '8px',
                              border: 'none',
                            }}
                          >
                            {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                            Create stub & attach
                          </button>
                        </div>
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// Monthly roll-up operations whose payments are the orders or payouts of the month.
function isMonthlyRollup(op: Operation): boolean {
  return /^(TBANK|STRIPE)-\d{6}$/.test(op.reference ?? '');
}

function isStripeMonth(op: Operation): boolean {
  return /^STRIPE-\d{6}$/.test(op.reference ?? '');
}

// STRIPE-202510 → "October 2025": the month stands where the counterparty would.
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];
function rollupMonthLabel(op: Operation): string {
  const m = /(\d{4})(\d{2})$/.exec(op.reference ?? '');
  return m ? `${MONTH_NAMES[Number(m[2]) - 1]} ${m[1]}` : '—';
}

interface TbankOrder {
  order_number: string;
  paid_at: string;
  total_rub: number;
  buyer: string | null;
  city: string | null;
}

interface SiteOrder {
  number: string;
  customer_name: string;
  ship_country: string | null;
  total_cents: number;
  currency: string;
  status: string;
  created_at: string;
}

// "T-Kassa · order DE260927-4949" → "DE260927-4949"
function orderLabel(p: Payment): string {
  const m = /order\s+(\S+)/.exec(p.notes ?? '');
  return m ? m[1]! : (p.notes ?? p.id);
}

// OrdersToggle — the same quiet triangle, opening the orders of a roll-up.
function OrdersToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      title={open ? 'Hide orders' : 'Show orders'}
      onClick={(e) => { e.preventDefault(); e.stopPropagation(); onToggle(); }}
      style={{
        marginLeft: '6px', padding: 0, background: 'transparent', border: 'none',
        color: 'var(--fg-3)', cursor: 'pointer', fontSize: '11px', lineHeight: 1,
        whiteSpace: 'nowrap', verticalAlign: 'baseline',
      }}
    >
      {open ? '▴' : '▾'}
    </button>
  );
}

// ThreadToggle — a down triangle and a thin italic count, on one line.
function ThreadToggle({ count, open, onToggle }: {
  count: number; open: boolean; onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      title={open ? 'Hide other operations' : `Show all ${count} operations`}
      onClick={(e) => { e.preventDefault(); e.stopPropagation(); onToggle(); }}
      style={{
        display: 'inline-flex', alignItems: 'baseline', gap: '4px',
        marginLeft: '6px', padding: 0,
        background: 'transparent', border: 'none',
        color: 'var(--fg-3)', cursor: 'pointer',
        whiteSpace: 'nowrap', verticalAlign: 'baseline', flexShrink: 0,
      }}
    >
      <span style={{ fontSize: '11px', lineHeight: 1 }}>{open ? '▴' : '▾'}</span>
      <span style={{ fontSize: '12px', fontStyle: 'italic', fontWeight: 300 }}>{count}</span>
    </button>
  );
}

function Th({ children, align = 'left' }: { children?: React.ReactNode; align?: 'left' | 'right' }) {
  return <th className={`px-4 py-3 text-${align}`} style={{ fontSize: '14px', fontWeight: 500, color: 'var(--fg-3)', backgroundColor: 'var(--paper-sunk)', textTransform: 'none', letterSpacing: 0 }}>{children}</th>;
}

function LegendDot({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-2">
      <span style={{ width: '8px', height: '8px', borderRadius: '50%', backgroundColor: color, display: 'inline-block' }} />
      {label}
    </span>
  );
}


