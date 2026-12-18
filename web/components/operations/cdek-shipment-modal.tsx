'use client';

import { useEffect, useState } from 'react';
import { Truck, X, Search, Calculator, Loader2 } from 'lucide-react';
import { apiGet, apiPost, type Operation, type OperationLineItem, type Partner } from '@/lib/api';

interface CdekCity {
  code: number;
  city: string;
  region?: string;
}

interface CdekPoint {
  code: string;
  name: string;
  type: string;
  location?: { address?: string };
}

interface CdekTariff {
  tariff_code: number;
  tariff_name: string;
  delivery_mode: number;
  delivery_sum: number;
  delivery_sum_with_vat5: number;
  period_min: number;
  period_max: number;
}

const DELIVERY_MODES: Record<number, string> = {
  1: 'Дверь → Дверь',
  2: 'Дверь → Склад',
  3: 'Склад → Дверь',
  4: 'Склад → Склад',
  6: 'Дверь → Постамат',
  7: 'Склад → Постамат',
};

export const CDEK_BUYER_IDS = new Set(['tander', 'dm', 'letoile', 'apteka_plus']);

export default function CdekShipmentModal({
  open,
  onClose,
  operation,
  lineItems,
  partner,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  operation: Operation;
  lineItems: OperationLineItem[];
  partner: Partner | null;
  onCreated: () => void;
}) {
  const pRec = (partner ?? {}) as unknown as Record<string, string | null | undefined>;
  const defaultBoxes = (() => {
    const cartons = (lineItems || []).reduce((s, li) => s + Number(li.cartons || 0), 0);
    if (cartons > 0) return Math.max(1, Math.round(cartons));
    const qty = (lineItems || []).reduce((s, li) => s + Number(li.qty || 0), 0);
    return qty > 0 ? Math.max(1, Math.ceil(qty / 72)) : 1;
  })();

  const [cityQuery, setCityQuery] = useState(pRec.city || 'Москва');
  const [cities, setCities] = useState<CdekCity[]>([]);
  const [toCity, setToCity] = useState<CdekCity>({ code: 44, city: 'Москва', region: 'Москва' });
  const [boxesCount, setBoxesCount] = useState(defaultBoxes);
  const [boxWeightKg, setBoxWeightKg] = useState(9);
  const [boxL, setBoxL] = useState(40);
  const [boxW, setBoxW] = useState(30);
  const [boxH, setBoxH] = useState(30);
  const [fromAddress, setFromAddress] = useState('ул. Промышленная 1-я, 23');
  const [recipientCompany, setRecipientCompany] = useState(pRec.legal_name || pRec.trade_name || '');
  const [recipientName, setRecipientName] = useState(pRec.contact_person || pRec.trade_name || '');
  const [recipientPhone, setRecipientPhone] = useState('');
  const [toAddress, setToAddress] = useState(pRec.address || pRec.registered_address_local || '');
  const [comment, setComment] = useState(
    `Операция ${operation.reference || operation.id}${pRec.contract_no ? ` · Дог. ${pRec.contract_no}` : ''}`
  );
  const [tariffs, setTariffs] = useState<CdekTariff[]>([]);
  const [selectedTariff, setSelectedTariff] = useState<CdekTariff | null>(null);
  const [points, setPoints] = useState<CdekPoint[]>([]);
  const [deliveryPoint, setDeliveryPoint] = useState('');
  const [calcLoading, setCalcLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setBoxesCount(defaultBoxes);
    const cityName = (pRec.city || '').trim();
    if (cityName.length >= 2) {
      setCityQuery(cityName);
      apiGet<{ cities: CdekCity[] }>(`/api/cdek/cities?q=${encodeURIComponent(cityName)}`)
        .then((res) => {
          if (res.success && res.result && res.result.cities.length > 0) {
            setCities(res.result.cities);
            setToCity(res.result.cities[0]!);
          }
        })
        .catch(() => {});
    }
  }, [open, defaultBoxes, pRec.city]);

  if (!open) return null;

  async function handleSearchCities() {
    if (cityQuery.trim().length < 2) return;
    setError(null);
    const res = await apiGet<{ cities: CdekCity[] }>(`/api/cdek/cities?q=${encodeURIComponent(cityQuery.trim())}`);
    if (res.success && res.result && res.result.cities.length > 0) {
      setCities(res.result.cities);
      setToCity(res.result.cities[0]!);
    }
  }

  async function handleCalcTariffs() {
    setCalcLoading(true);
    setError(null);
    setSelectedTariff(null);
    try {
      const packages = Array.from({ length: Math.max(1, boxesCount) }, () => ({
        weight: Math.round(boxWeightKg * 1000),
        length: boxL,
        width: boxW,
        height: boxH,
      }));
      const res = await apiPost<{ tariffs: CdekTariff[] }>('/api/cdek/tariffs', {
        type: 2,
        from_city_code: 417, // Саранск (SRN)
        to_city_code: toCity.code,
        packages,
      });
      if (!res.success || !res.result) {
        setError(res.errors?.[0]?.message || 'Не удалось рассчитать тарифы СДЭК');
      } else {
        setTariffs(res.result.tariffs);
        if (res.result.tariffs.length > 0) setSelectedTariff(res.result.tariffs[0]!);
        const pvz = await apiGet<{ points: CdekPoint[] }>(`/api/cdek/points?city_code=${toCity.code}&type=PVZ`);
        if (pvz.success && pvz.result) setPoints(pvz.result.points);
      }
    } finally {
      setCalcLoading(false);
    }
  }

  async function handleCreate() {
    if (!selectedTariff) {
      setError('Сначала рассчитайте и выберите тариф');
      return;
    }
    if (!recipientName.trim() || !recipientPhone.trim()) {
      setError('Укажите контактное лицо и телефон получателя');
      return;
    }
    const isPvz = [2, 4, 6, 7].includes(selectedTariff.delivery_mode);
    if (isPvz && !deliveryPoint) {
      setError('Выберите ПВЗ получателя');
      return;
    }
    if (!isPvz && !toAddress.trim()) {
      setError('Укажите адрес доставки до двери');
      return;
    }

    setCreating(true);
    setError(null);
    try {
      const packages = Array.from({ length: Math.max(1, boxesCount) }, () => ({
        weight: Math.round(boxWeightKg * 1000),
        length: boxL,
        width: boxW,
        height: boxH,
      }));
      const res = await apiPost('/api/cdek/shipments', {
        order_type: 2,
        tariff_code: selectedTariff.tariff_code,
        tariff_name: selectedTariff.tariff_name,
        partner_id: operation.partner_id,
        operation_id: operation.id,
        from_warehouse_id: 'srn',
        from_city_code: 417,
        from_address: fromAddress.trim(),
        to_city_code: toCity.code,
        to_city_name: toCity.city,
        ...(isPvz ? { delivery_point: deliveryPoint } : { to_address: toAddress.trim() }),
        recipient_company: recipientCompany.trim() || undefined,
        recipient_name: recipientName.trim(),
        recipient_phone: recipientPhone.trim(),
        packages,
        comment: comment.trim() || undefined,
      });
      if (!res.success) {
        setError(res.errors?.[0]?.message || 'Ошибка создания накладной СДЭК');
      } else {
        onCreated();
        onClose();
      }
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 overflow-y-auto">
      <div
        className="w-full max-w-2xl rounded-xl border shadow-xl max-h-[90vh] overflow-y-auto"
        style={{ backgroundColor: 'var(--bg-surface, #fff)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
          <div>
            <h3 className="font-semibold text-base flex items-center gap-2">
              <Truck className="w-4 h-4 text-emerald-600" />
              Отправить через СДЭК · IM-CHEL70-595 (НДС 5%)
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Операция {operation.reference || operation.id} · Склад отправки: Саранск (SRN)
            </p>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 rounded hover:bg-muted">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-sm">
          {error && (
            <div className="p-2.5 rounded bg-red-500/10 border border-red-500/30 text-red-600 text-xs">{error}</div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Покупатель</label>
              <input value={recipientCompany} onChange={(e) => setRecipientCompany(e.target.value)} className="w-full rounded border px-2.5 py-1.5 bg-background" />
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Контактное лицо *</label>
              <input value={recipientName} onChange={(e) => setRecipientName(e.target.value)} className="w-full rounded border px-2.5 py-1.5 bg-background" />
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Телефон получателя *</label>
              <input value={recipientPhone} onChange={(e) => setRecipientPhone(e.target.value)} placeholder="+79991234567" className="w-full rounded border px-2.5 py-1.5 bg-background" />
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Город получателя</label>
              <div className="flex gap-1">
                <input
                  value={cityQuery}
                  onChange={(e) => setCityQuery(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleSearchCities()}
                  className="w-full rounded border px-2.5 py-1.5 bg-background"
                />
                <button type="button" onClick={handleSearchCities} className="px-2.5 rounded border hover:bg-muted" title="Найти город">
                  <Search className="w-4 h-4" />
                </button>
              </div>
              {cities.length > 1 && (
                <select
                  value={toCity.code}
                  onChange={(e) => {
                    const found = cities.find((c) => c.code === Number(e.target.value));
                    if (found) setToCity(found);
                  }}
                  className="mt-1 w-full rounded border px-2 py-1 text-xs bg-background"
                >
                  {cities.map((c) => <option key={c.code} value={c.code}>{c.city} ({c.region || c.code})</option>)}
                </select>
              )}
            </div>
          </div>

          <div className="grid grid-cols-5 gap-2">
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Коробок</label>
              <input type="number" min={1} max={100} value={boxesCount} onChange={(e) => setBoxesCount(Number(e.target.value))} className="w-full rounded border px-2 py-1.5 bg-background" />
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Вес (кг)</label>
              <input type="number" step="0.5" min={0.1} value={boxWeightKg} onChange={(e) => setBoxWeightKg(Number(e.target.value))} className="w-full rounded border px-2 py-1.5 bg-background" />
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Д (см)</label>
              <input type="number" min={1} value={boxL} onChange={(e) => setBoxL(Number(e.target.value))} className="w-full rounded border px-2 py-1.5 bg-background" />
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Ш (см)</label>
              <input type="number" min={1} value={boxW} onChange={(e) => setBoxW(Number(e.target.value))} className="w-full rounded border px-2 py-1.5 bg-background" />
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">В (см)</label>
              <input type="number" min={1} value={boxH} onChange={(e) => setBoxH(Number(e.target.value))} className="w-full rounded border px-2 py-1.5 bg-background" />
            </div>
          </div>

          <button
            type="button"
            disabled={calcLoading}
            onClick={handleCalcTariffs}
            className="w-full py-2 rounded-md border font-medium flex items-center justify-center gap-2 hover:bg-muted disabled:opacity-50"
          >
            {calcLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Calculator className="w-4 h-4" />}
            Посчитать тарифы СДЭК (Саранск → {toCity.city}, {boxesCount} × {boxWeightKg} кг)
          </button>

          {tariffs.length > 0 && (
            <div className="max-h-44 overflow-y-auto border rounded-md divide-y">
              {tariffs.slice(0, 8).map((t) => {
                const active = selectedTariff?.tariff_code === t.tariff_code;
                return (
                  <button
                    key={t.tariff_code}
                    type="button"
                    onClick={() => setSelectedTariff(t)}
                    className={`w-full text-left px-3 py-2 flex items-center justify-between gap-2 hover:bg-muted/60 ${active ? 'bg-emerald-500/10 font-medium' : ''}`}
                  >
                    <div>
                      <div>{t.tariff_name} <span className="text-xs text-muted-foreground">(#{t.tariff_code})</span></div>
                      <div className="text-xs text-muted-foreground">{DELIVERY_MODES[t.delivery_mode] || `Режим ${t.delivery_mode}`} · {t.period_min}–{t.period_max} дн.</div>
                    </div>
                    <div className="text-right whitespace-nowrap">
                      <div>{t.delivery_sum.toLocaleString('ru-RU')} ₽</div>
                      <div className="text-xs text-emerald-600">с НДС 5%: {t.delivery_sum_with_vat5.toLocaleString('ru-RU')} ₽</div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {selectedTariff && [2, 4, 6, 7].includes(selectedTariff.delivery_mode) ? (
            <div>
              <label className="block text-xs text-muted-foreground mb-1">ПВЗ получателя ({toCity.city}) *</label>
              <select value={deliveryPoint} onChange={(e) => setDeliveryPoint(e.target.value)} className="w-full rounded border px-2.5 py-1.5 bg-background">
                <option value="">— Выберите ПВЗ ({points.length}) —</option>
                {points.map((p) => <option key={p.code} value={p.code}>{p.code} · {p.location?.address || p.name}</option>)}
              </select>
            </div>
          ) : (
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Адрес доставки до двери *</label>
              <input value={toAddress} onChange={(e) => setToAddress(e.target.value)} className="w-full rounded border px-2.5 py-1.5 bg-background" />
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Адрес склада Саранск (SRN)</label>
              <input value={fromAddress} onChange={(e) => setFromAddress(e.target.value)} className="w-full rounded border px-2.5 py-1.5 bg-background" />
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Комментарий</label>
              <input value={comment} onChange={(e) => setComment(e.target.value)} className="w-full rounded border px-2.5 py-1.5 bg-background" />
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
            <button type="button" onClick={onClose} className="px-4 py-2 rounded-md border text-xs font-medium hover:bg-muted">
              Отмена
            </button>
            <button
              type="button"
              disabled={creating || !selectedTariff}
              onClick={handleCreate}
              className="px-4 py-2 rounded-md text-xs font-semibold text-white disabled:opacity-50"
              style={{ backgroundColor: '#1a8b4c' }}
            >
              {creating ? 'Создаём накладную...' : selectedTariff ? `Создать накладную (${selectedTariff.delivery_sum_with_vat5.toLocaleString('ru-RU')} ₽ с НДС 5%)` : 'Сначала выберите тариф'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
