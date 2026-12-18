'use client';

import { useEffect, useState } from 'react';
import { RefreshCw, CheckCircle2, AlertTriangle, Clock, Package } from 'lucide-react';

const API_BASE = process.env.NEXT_PUBLIC_API_BASE || 'https://dasoperator-api.dasexperten.workers.dev';

interface SupplyItem {
  sku: string;
  product_id: string;
  quantity: number;
  name?: string;
}

interface SupplyRow {
  bundle_id: string;
  order_id: number;
  order_number: string;
  created_date: string;
  state: string;
  drop_off_warehouse: string | null;
  storage_warehouse: string | null;
  items: SupplyItem[];
  total_units: number;
  source_warehouse_id: string;
  is_historical: number;
  deducted_at: number | null;
  deduction_status: string;
  deduction_note: string | null;
}

const STATE_LABEL: Record<string, string> = {
  READY_TO_SUPPLY: 'Готова к отгрузке',
  ACCEPTED_AT_SUPPLY_WAREHOUSE: 'Принята в точке сдачи',
  IN_TRANSIT: 'В пути',
  ACCEPTANCE_AT_STORAGE_WAREHOUSE: 'Приёмка на складе Ozon',
  REPORTS_CONFIRMATION_AWAITING: 'Ожидает акта',
  REPORT_REJECTED: 'Акт отклонён',
  COMPLETED: 'Завершена',
};

export default function OzonFboSuppliesBoard() {
  const [supplies, setSupplies] = useState<SupplyRow[]>([]);
  const [cutoffDate, setCutoffDate] = useState('2026-12-18');
  const [totalUnits, setTotalUnits] = useState(0);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setErr(null);
    try {
      const res = await fetch(`${API_BASE}/api/ozon-fbo-supplies`).then((r) => r.json());
      if (res?.success && res.result) {
        setSupplies(res.result.supplies ?? []);
        setCutoffDate(res.result.cutoff_date ?? '2026-12-18');
        setTotalUnits(res.result.total_units ?? 0);
      } else {
        setErr(res?.errors?.[0]?.message ?? 'Не удалось загрузить поставки');
      }
    } catch {
      setErr('Ошибка сети при загрузке поставок Ozon');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleSync = async () => {
    setSyncing(true);
    setMsg(null);
    setErr(null);
    try {
      const res = await fetch(`${API_BASE}/api/ozon-fbo-supplies/sync?max_bundles=30`, { method: 'POST' }).then((r) => r.json());
      if (res?.success && res.result) {
        const r = res.result;
        setMsg(
          `Синхронизировано: ${r.bundles_upserted} поставок (загружено составов: ${r.bundles_fetched_items}, авто-списано: ${r.auto_deducted}${r.shortages ? `, нехватка: ${r.shortages}` : ''})`
        );
        await load();
      } else {
        setErr(res?.errors?.[0]?.message ?? 'Ошибка синхронизации с Ozon');
      }
    } catch {
      setErr('Ошибка сети при синхронизации с Ozon');
    } finally {
      setSyncing(false);
    }
  };

  const handleWarehouseChange = async (bundleId: string, wh: string) => {
    setBusyId(bundleId);
    setErr(null);
    try {
      const res = await fetch(`${API_BASE}/api/ozon-fbo-supplies/${encodeURIComponent(bundleId)}/warehouse`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source_warehouse_id: wh }),
      }).then((r) => r.json());
      if (res?.success) {
        setSupplies((prev) => prev.map((s) => (s.bundle_id === bundleId ? { ...s, source_warehouse_id: wh } : s)));
      } else {
        setErr(res?.errors?.[0]?.message ?? 'Не удалось сменить склад');
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleDeduct = async (bundleId: string) => {
    setBusyId(bundleId);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch(`${API_BASE}/api/ozon-fbo-supplies/${encodeURIComponent(bundleId)}/deduct`, {
        method: 'POST',
      }).then((r) => r.json());
      if (res?.success) {
        setMsg(res.result?.note ?? 'Списано со склада');
        await load();
      } else {
        setErr(res?.errors?.[0]?.message ?? 'Не удалось списать');
        await load();
      }
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div
        className="p-4 flex flex-wrap items-center justify-between gap-3"
        style={{ background: 'var(--paper-1)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-md)' }}
      >
        <div>
          <h2 style={{ fontSize: '18px', fontWeight: 800, color: 'var(--fg-1)' }}>
            Отгрузки в Ozon (FBO)
          </h2>
          <p className="mt-1" style={{ fontSize: '13px', color: 'var(--fg-2)' }}>
            При статусе ACCEPTED_AT_SUPPLY_WAREHOUSE (с {cutoffDate}) товар списывается автоматически по точке сдачи: ПВЗ Саранск → SRN, ПВЗ Люберцы → LBR. Более ранние — история без повторного списания.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div style={{ fontSize: '13px', color: 'var(--fg-2)' }}>
            <strong style={{ color: 'var(--fg-1)' }}>{supplies.length}</strong> поставок ·{' '}
            <strong style={{ color: 'var(--fg-1)' }}>{totalUnits.toLocaleString('ru-RU')}</strong> шт.
          </div>
          <button
            onClick={handleSync}
            disabled={syncing}
            className="inline-flex items-center gap-2 px-3 py-2 text-sm font-semibold"
            style={{
              background: 'rgb(0, 91, 255)',
              color: '#fff',
              borderRadius: 'var(--radius-sm)',
              opacity: syncing ? 0.6 : 1,
            }}
          >
            <RefreshCw className={`w-4 h-4 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? 'Синхронизация…' : 'Обновить из Ozon'}
          </button>
        </div>
      </div>

      {msg && (
        <div className="p-3 text-sm" style={{ background: '#ECFDF5', color: '#065F46', border: '1px solid #A7F3D0', borderRadius: 'var(--radius-sm)' }}>
          {msg}
        </div>
      )}
      {err && (
        <div className="p-3 text-sm" style={{ background: '#FEF2F2', color: '#991B1B', border: '1px solid #FECACA', borderRadius: 'var(--radius-sm)' }}>
          {err}
        </div>
      )}

      <div
        className="overflow-x-auto"
        style={{ background: 'var(--paper-1)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-md)' }}
      >
        {loading ? (
          <div className="p-8 text-center text-sm" style={{ color: 'var(--fg-2)' }}>
            Загрузка поставок Ozon FBO…
          </div>
        ) : supplies.length === 0 ? (
          <div className="p-8 text-center text-sm" style={{ color: 'var(--fg-2)' }}>
            Поставок пока нет. Нажми «Обновить из Ozon», чтобы загрузить их из Ozon Seller API.
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr style={{ borderBottom: '1px solid var(--border-hairline)', color: 'var(--fg-2)', textAlign: 'left' }}>
                <th className="p-3">Дата</th>
                <th className="p-3">Заявка Ozon</th>
                <th className="p-3">Точка сдачи → Склад Ozon</th>
                <th className="p-3">Состав (SKU × шт.)</th>
                <th className="p-3 text-right">Всего</th>
                <th className="p-3">Статус Ozon</th>
                <th className="p-3">Склад отправки</th>
                <th className="p-3">Списание в ERP</th>
              </tr>
            </thead>
            <tbody>
              {supplies.map((s) => (
                <tr key={s.bundle_id} style={{ borderBottom: '1px solid var(--border-hairline)' }}>
                  <td className="p-3 whitespace-nowrap">{s.created_date.slice(0, 10)}</td>
                  <td className="p-3 font-mono whitespace-nowrap">#{s.order_number}</td>
                  <td className="p-3">
                    <div style={{ fontWeight: 600 }}>{s.drop_off_warehouse || '—'}</div>
                    {s.storage_warehouse && (
                      <div style={{ fontSize: '12px', color: 'var(--fg-3)' }}>→ {s.storage_warehouse}</div>
                    )}
                  </td>
                  <td className="p-3">
                    {s.items.length === 0 ? (
                      <span style={{ color: 'var(--fg-3)' }}>Нажми «Обновить из Ozon»</span>
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {s.items.map((it) => (
                          <span
                            key={it.sku}
                            className="px-2 py-0.5 text-xs font-mono"
                            style={{ background: 'var(--paper-sunk)', borderRadius: '6px', color: 'var(--fg-1)' }}
                          >
                            {it.sku} × {it.quantity}
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="p-3 text-right font-semibold whitespace-nowrap">
                    {s.total_units.toLocaleString('ru-RU')}
                  </td>
                  <td className="p-3 whitespace-nowrap">{STATE_LABEL[s.state] ?? s.state}</td>
                  <td className="p-3 whitespace-nowrap">
                    {s.deducted_at ? (
                      <span className="font-mono uppercase">{s.source_warehouse_id}</span>
                    ) : (
                      <select
                        value={s.source_warehouse_id}
                        disabled={busyId === s.bundle_id}
                        onChange={(e) => handleWarehouseChange(s.bundle_id, e.target.value)}
                        style={{
                          fontSize: '13px',
                          background: 'transparent',
                          border: '1px solid var(--border-hairline)',
                          borderRadius: '6px',
                          padding: '2px 6px',
                        }}
                      >
                        <option value="srn">SRN · Саранск</option>
                        <option value="lbr">LBR · Люберцы</option>
                      </select>
                    )}
                  </td>
                  <td className="p-3 whitespace-nowrap">
                    {s.deduction_status === 'deducted' ? (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold" style={{ color: '#059669' }}>
                        <CheckCircle2 className="w-3.5 h-3.5" /> Списано ({s.source_warehouse_id.toUpperCase()})
                      </span>
                    ) : s.deduction_status === 'shortage' ? (
                      <div className="space-y-1">
                        <span className="inline-flex items-center gap-1 text-xs font-semibold" style={{ color: '#DC2626' }} title={s.deduction_note || ''}>
                          <AlertTriangle className="w-3.5 h-3.5" /> Нехватка на {s.source_warehouse_id.toUpperCase()}
                        </span>
                        <div>
                          <button
                            onClick={() => handleDeduct(s.bundle_id)}
                            disabled={busyId === s.bundle_id}
                            className="text-xs underline"
                            style={{ color: 'rgb(0, 91, 255)' }}
                          >
                            Повторить списание
                          </button>
                        </div>
                      </div>
                    ) : s.deduction_status === 'historical' ? (
                      <div className="flex items-center gap-2">
                        <span className="inline-flex items-center gap-1 text-xs" style={{ color: 'var(--fg-3)' }}>
                          <Package className="w-3.5 h-3.5" /> История (&lt;{cutoffDate})
                        </span>
                        <button
                          onClick={() => handleDeduct(s.bundle_id)}
                          disabled={busyId === s.bundle_id || s.total_units === 0}
                          className="text-xs underline"
                          style={{ color: 'rgb(0, 91, 255)' }}
                        >
                          Списать
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <span className="inline-flex items-center gap-1 text-xs" style={{ color: '#D97706' }}>
                          <Clock className="w-3.5 h-3.5" /> Ожидает отгрузки
                        </span>
                        <button
                          onClick={() => handleDeduct(s.bundle_id)}
                          disabled={busyId === s.bundle_id || s.total_units === 0}
                          className="text-xs underline"
                          style={{ color: 'rgb(0, 91, 255)' }}
                        >
                          Списать
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
