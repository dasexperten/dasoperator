'use client';

import { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { Truck, Calculator, RefreshCw, FileText, Barcode, Trash2, PhoneCall, CheckCircle2, AlertCircle, Search, ArrowLeft } from 'lucide-react';
import { apiGet, apiPost, getOperation, getPartner } from '@/lib/api';
import { getToken } from '@/lib/auth';

const API_BASE = 'https://dasoperator-api.dasexperten.workers.dev';

interface CdekHealth {
  configured: boolean;
  oauth_ok: boolean;
  contract: string;
  origin_warehouse: string;
  origin_city_code: number;
  vat_rate: number;
  error?: string;
}

interface CdekCity {
  code: number;
  city: string;
  region?: string;
}

interface CdekPoint {
  code: string;
  name: string;
  type: string;
  work_time?: string;
  location?: { address?: string; address_full?: string };
}

interface CdekTariff {
  tariff_code: number;
  tariff_name: string;
  delivery_mode: number;
  delivery_sum: number;
  delivery_sum_with_vat5: number;
  per_package_rub: number;
  period_min: number;
  period_max: number;
}

interface CdekShipment {
  id: string;
  contract_number: string;
  cdek_uuid: string | null;
  cdek_number: string | null;
  tariff_code: number;
  tariff_name: string | null;
  partner_name?: string | null;
  to_city_name: string | null;
  to_address: string | null;
  delivery_point: string | null;
  recipient_name: string;
  recipient_company: string | null;
  recipient_phone: string;
  packages_count: number;
  total_weight_g: number;
  delivery_sum_rub: number | null;
  vat_rate: number;
  status_code: string;
  status_name: string | null;
  intake_uuid: string | null;
  created_at: number;
}

const DELIVERY_MODES: Record<number, string> = {
  1: 'Дверь → Дверь',
  2: 'Дверь → Склад',
  3: 'Склад → Дверь',
  4: 'Склад → Склад',
  6: 'Дверь → Постамат',
  7: 'Склад → Постамат',
};

export default function CdekB2BPage() {
  const [health, setHealth] = useState<CdekHealth | null>(null);
  const [shipments, setShipments] = useState<CdekShipment[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Calculator / order builder state (default origin: Saransk SRN, code 417)
  const [cityQuery, setCityQuery] = useState('Москва');
  const [cities, setCities] = useState<CdekCity[]>([]);
  const [toCity, setToCity] = useState<CdekCity>({ code: 44, city: 'Москва', region: 'Москва' });
  const [boxesCount, setBoxesCount] = useState(10);
  const [boxWeightKg, setBoxWeightKg] = useState(9);
  const [boxL, setBoxL] = useState(40);
  const [boxW, setBoxW] = useState(30);
  const [boxH, setBoxH] = useState(30);
  const [orderType, setOrderType] = useState<1 | 2>(2);
  const [tariffs, setTariffs] = useState<CdekTariff[]>([]);
  const [calcLoading, setCalcLoading] = useState(false);
  const [selectedTariff, setSelectedTariff] = useState<CdekTariff | null>(null);

  // Destination & recipient
  const [linkedOperationId, setLinkedOperationId] = useState<string | null>(null);
  const [linkedOperationLabel, setLinkedOperationLabel] = useState<string | null>(null);
  const [linkedPartnerId, setLinkedPartnerId] = useState<string | null>(null);
  const [points, setPoints] = useState<CdekPoint[]>([]);
  const [deliveryPoint, setDeliveryPoint] = useState('');
  const [toAddress, setToAddress] = useState('');
  const [fromAddress, setFromAddress] = useState('ул. Промышленная 1-я, 23');
  const [recipientCompany, setRecipientCompany] = useState('');
  const [recipientName, setRecipientName] = useState('');
  const [recipientPhone, setRecipientPhone] = useState('');
  const [comment, setComment] = useState('');
  const [creating, setCreating] = useState(false);

  const loadData = useCallback(async () => {
    setLoadingList(true);
    try {
      const [hRes, sRes] = await Promise.all([
        apiGet<CdekHealth>('/api/cdek/health'),
        apiGet<{ shipments: CdekShipment[] }>('/api/cdek/shipments?limit=50'),
      ]);
      if (hRes.success && hRes.result) setHealth(hRes.result);
      if (sRes.success && sRes.result) setShipments(sRes.result.shipments);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Ошибка загрузки СДЭК');
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Auto-fill from /cdek?operation_id=... (opened via «Отправить через СДЭК» in an Operation card)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const opId = new URLSearchParams(window.location.search).get('operation_id')?.trim();
    if (!opId) return;
    setLinkedOperationId(opId);
    (async () => {
      try {
        const opRes = await getOperation(opId);
        if (!opRes.success || !opRes.result) return;
        const { operation, line_items } = opRes.result;
        const opLabel = operation.reference || operation.id;
        setLinkedOperationLabel(opLabel);
        const totalCartons = (line_items || []).reduce((sum, li) => sum + Number(li.cartons || 0), 0);
        const totalUnits = (line_items || []).reduce((sum, li) => sum + Number(li.qty || 0), 0);
        if (totalCartons > 0) {
          setBoxesCount(Math.max(1, Math.round(totalCartons)));
        } else if (totalUnits > 0) {
          setBoxesCount(Math.max(1, Math.ceil(totalUnits / 72)));
        }
        const partnerId = operation.partner_id;
        if (partnerId) {
          setLinkedPartnerId(partnerId);
          const pRes = await getPartner(partnerId);
          if (pRes.success && pRes.result) {
            const p = pRes.result as unknown as Record<string, string | null | undefined>;
            const company = p.legal_name || p.trade_name || '';
            setRecipientCompany(company);
            setRecipientName(p.contact_person || p.trade_name || '');
            const addr = p.address || p.registered_address_local || '';
            if (addr) setToAddress(addr);
            const contractNote = p.contract_no ? ` · Дог. ${p.contract_no}` : '';
            setComment(`Операция ${opLabel}${contractNote}`);
            const cityName = (p.city || '').trim();
            if (cityName.length >= 2) {
              setCityQuery(cityName);
              const cRes = await apiGet<{ cities: CdekCity[] }>(`/api/cdek/cities?q=${encodeURIComponent(cityName)}`);
              if (cRes.success && cRes.result && cRes.result.cities.length > 0) {
                setCities(cRes.result.cities);
                setToCity(cRes.result.cities[0]!);
              }
            }
          }
        } else {
          setComment(`Операция ${opLabel}`);
        }
      } catch {
        // Non-fatal: user can still fill manually
      }
    })();
  }, []);

  async function handleSearchCities() {
    if (cityQuery.trim().length < 2) return;
    setError(null);
    const res = await apiGet<{ cities: CdekCity[] }>(`/api/cdek/cities?q=${encodeURIComponent(cityQuery.trim())}`);
    if (res.success && res.result) {
      setCities(res.result.cities);
      if (res.result.cities.length > 0) {
        setToCity(res.result.cities[0]);
      }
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
        type: orderType,
        from_city_code: 417, // Saransk (SRN)
        to_city_code: toCity.code,
        packages,
      });
      if (!res.success || !res.result) {
        setError(res.errors?.[0]?.message || 'Не удалось рассчитать тарифы');
      } else {
        setTariffs(res.result.tariffs);
        if (res.result.tariffs.length > 0) setSelectedTariff(res.result.tariffs[0]);
        // Preload PVZ list for selected destination city
        const pvz = await apiGet<{ points: CdekPoint[] }>(`/api/cdek/points?city_code=${toCity.code}&type=PVZ`);
        if (pvz.success && pvz.result) setPoints(pvz.result.points);
      }
    } finally {
      setCalcLoading(false);
    }
  }

  async function handleCreateShipment() {
    if (!selectedTariff) {
      setError('Сначала рассчитайте и выберите тариф');
      return;
    }
    if (!recipientName.trim() || !recipientPhone.trim()) {
      setError('Укажите ФИО и телефон получателя');
      return;
    }
    const isPvz = [2, 4, 6, 7].includes(selectedTariff.delivery_mode);
    if (isPvz && !deliveryPoint) {
      setError('Выберите ПВЗ получателя для складского тарифа');
      return;
    }
    if (!isPvz && !toAddress.trim()) {
      setError('Укажите адрес доставки до двери');
      return;
    }

    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      const packages = Array.from({ length: Math.max(1, boxesCount) }, () => ({
        weight: Math.round(boxWeightKg * 1000),
        length: boxL,
        width: boxW,
        height: boxH,
      }));
      const res = await apiPost<{ shipment: CdekShipment }>('/api/cdek/shipments', {
        order_type: orderType,
        tariff_code: selectedTariff.tariff_code,
        tariff_name: selectedTariff.tariff_name,
        partner_id: linkedPartnerId,
        operation_id: linkedOperationId,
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
      if (!res.success || !res.result) {
        setError(res.errors?.[0]?.message || 'Ошибка создания накладной СДЭК');
      } else {
        setNotice(`Накладная создана: ${res.result.shipment.cdek_number || res.result.shipment.cdek_uuid}`);
        await loadData();
      }
    } finally {
      setCreating(false);
    }
  }

  async function handleRefresh(id: string) {
    setError(null);
    const res = await apiPost<{ shipment: CdekShipment }>(`/api/cdek/shipments/${id}/refresh`, {});
    if (res.success) {
      setNotice('Статус обновлён из СДЭК');
      await loadData();
    } else {
      setError(res.errors?.[0]?.message || 'Ошибка обновления статуса');
    }
  }

  async function handleDownloadPdf(id: string, kind: 'waybill' | 'barcode') {
    setError(null);
    const token = getToken();
    const resp = await fetch(`${API_BASE}/api/cdek/shipments/${id}/pdf?kind=${kind}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!resp.ok) {
      const txt = await resp.text();
      setError(`PDF не готов (${resp.status}): ${txt.slice(0, 160)}`);
      return;
    }
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  async function handleCallCourier(id: string) {
    const tomorrow = new Date(Date.now() + 86400_000).toISOString().slice(0, 10);
    const date = window.prompt('Дата забора курьером со склада Саранск (ГГГГ-ММ-ДД):', tomorrow);
    if (!date) return;
    const res = await apiPost<{ intake_uuid: string }>(`/api/cdek/shipments/${id}/intake`, {
      intake_date: date.trim(),
      intake_time_from: '10:00',
      intake_time_to: '18:00',
    });
    if (res.success) {
      setNotice(`Заявка на забор курьером создана (${res.result?.intake_uuid || 'OK'})`);
      await loadData();
    } else {
      setError(res.errors?.[0]?.message || 'Ошибка вызова курьера');
    }
  }

  async function handleCancel(id: string) {
    if (!window.confirm('Отменить накладную в СДЭК?')) return;
    const token = getToken();
    const resp = await fetch(`${API_BASE}/api/cdek/shipments/${id}`, {
      method: 'DELETE',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const json = await resp.json().catch(() => null);
    if (json?.success) {
      setNotice('Накладная отменена в СДЭК');
      await loadData();
    } else {
      setError(json?.errors?.[0]?.message || 'Ошибка отмены');
    }
  }

  return (
    <div className="p-4 md:p-6 max-w-7xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <Truck className="w-6 h-6" />
            СДЭК B2B · Отгрузки со склада Саранск (SRN)
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Отдельный B2B-инструмент для сетей и партнёров (Магнит, Детский мир и др.). Сайт dasexperten.ru не затрагивается.
          </p>
        </div>
        {health && (
          <div className={`px-3 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 border ${health.oauth_ok ? 'bg-emerald-500/10 text-emerald-600 border-emerald-500/30' : 'bg-red-500/10 text-red-600 border-red-500/30'}`}>
            {health.oauth_ok ? <CheckCircle2 className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />}
            Договор {health.contract} · НДС {health.vat_rate}% · {health.oauth_ok ? 'API OK' : health.error || 'Нет ключа'}
          </div>
        )}
      </div>

      {linkedOperationId && (
        <div className="p-3 rounded-md bg-blue-500/10 border border-blue-500/30 text-sm flex flex-wrap items-center justify-between gap-2">
          <div>
            Автозаполнение из операции <b>{linkedOperationLabel || linkedOperationId}</b>
            {recipientCompany ? <> · Контрагент: <b>{recipientCompany}</b></> : null}
          </div>
          <Link href={`/operations/${encodeURIComponent(linkedOperationId)}`} className="inline-flex items-center gap-1 text-xs underline font-medium">
            <ArrowLeft className="w-3.5 h-3.5" /> Вернуться в операцию
          </Link>
        </div>
      )}
      {error && (
        <div className="p-3 rounded-md bg-red-500/10 border border-red-500/30 text-red-600 text-sm">{error}</div>
      )}
      {notice && (
        <div className="p-3 rounded-md bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 text-sm">{notice}</div>
      )}

      {/* Calculator & Create Form */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="rounded-lg border p-4 space-y-4 bg-card">
          <h2 className="font-semibold flex items-center gap-2">
            <Calculator className="w-4 h-4" />
            1. Калькулятор тарифов (Саранск SRN → Город получателя)
          </h2>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Город получателя</label>
              <div className="flex gap-1.5">
                <input
                  value={cityQuery}
                  onChange={(e) => setCityQuery(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleSearchCities()}
                  className="w-full rounded border px-2.5 py-1.5 text-sm bg-background"
                  placeholder="Москва, СПб, Краснодар..."
                />
                <button
                  type="button"
                  onClick={handleSearchCities}
                  className="px-2.5 py-1.5 rounded border hover:bg-muted text-sm"
                  title="Найти город"
                >
                  <Search className="w-4 h-4" />
                </button>
              </div>
              {cities.length > 0 && (
                <select
                  value={toCity.code}
                  onChange={(e) => {
                    const found = cities.find((c) => c.code === Number(e.target.value));
                    if (found) setToCity(found);
                  }}
                  className="mt-1.5 w-full rounded border px-2 py-1 text-xs bg-background"
                >
                  {cities.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.city} ({c.region || c.code})
                    </option>
                  ))}
                </select>
              )}
              <div className="text-xs text-muted-foreground mt-1">
                Выбран: <b>{toCity.city}</b> (код {toCity.code})
              </div>
            </div>

            <div>
              <label className="block text-xs text-muted-foreground mb-1">Тип отправления</label>
              <select
                value={orderType}
                onChange={(e) => setOrderType(Number(e.target.value) as 1 | 2)}
                className="w-full rounded border px-2.5 py-1.5 text-sm bg-background"
              >
                <option value={2}>B2B доставка (type=2)</option>
                <option value={1}>Интернет-магазин (type=1)</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-5 gap-2">
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Коробок</label>
              <input type="number" min={1} max={100} value={boxesCount} onChange={(e) => setBoxesCount(Number(e.target.value))} className="w-full rounded border px-2 py-1.5 text-sm bg-background" />
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Вес (кг)</label>
              <input type="number" step="0.5" min={0.1} value={boxWeightKg} onChange={(e) => setBoxWeightKg(Number(e.target.value))} className="w-full rounded border px-2 py-1.5 text-sm bg-background" />
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Д (см)</label>
              <input type="number" min={1} value={boxL} onChange={(e) => setBoxL(Number(e.target.value))} className="w-full rounded border px-2 py-1.5 text-sm bg-background" />
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Ш (см)</label>
              <input type="number" min={1} value={boxW} onChange={(e) => setBoxW(Number(e.target.value))} className="w-full rounded border px-2 py-1.5 text-sm bg-background" />
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">В (см)</label>
              <input type="number" min={1} value={boxH} onChange={(e) => setBoxH(Number(e.target.value))} className="w-full rounded border px-2 py-1.5 text-sm bg-background" />
            </div>
          </div>

          <button
            type="button"
            disabled={calcLoading}
            onClick={handleCalcTariffs}
            className="w-full py-2 rounded-md bg-primary text-primary-foreground text-sm font-medium hover:opacity-90 disabled:opacity-50"
          >
            {calcLoading ? 'Считаем по API СДЭК...' : `Посчитать тарифы (${boxesCount} × ${boxWeightKg} кг = ${(boxesCount * boxWeightKg).toFixed(1)} кг)`}
          </button>

          {tariffs.length > 0 && (
            <div className="max-h-64 overflow-y-auto border rounded-md divide-y text-sm">
              {tariffs.slice(0, 12).map((t) => {
                const active = selectedTariff?.tariff_code === t.tariff_code;
                return (
                  <button
                    key={t.tariff_code}
                    type="button"
                    onClick={() => setSelectedTariff(t)}
                    className={`w-full text-left px-3 py-2 flex items-center justify-between gap-2 hover:bg-muted/60 ${active ? 'bg-primary/10 font-medium' : ''}`}
                  >
                    <div>
                      <div>{t.tariff_name} <span className="text-xs text-muted-foreground">(#{t.tariff_code})</span></div>
                      <div className="text-xs text-muted-foreground">
                        {DELIVERY_MODES[t.delivery_mode] || `Режим ${t.delivery_mode}`} · {t.period_min}–{t.period_max} дн.
                      </div>
                    </div>
                    <div className="text-right whitespace-nowrap">
                      <div>{t.delivery_sum.toLocaleString('ru-RU')} ₽ <span className="text-xs text-muted-foreground">без НДС</span></div>
                      <div className="text-xs text-emerald-600">с НДС 5%: {t.delivery_sum_with_vat5.toLocaleString('ru-RU')} ₽</div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Create B2B Waybill */}
        <div className="rounded-lg border p-4 space-y-3 bg-card">
          <h2 className="font-semibold flex items-center gap-2">
            <FileText className="w-4 h-4" />
            2. Создать B2B-накладную СДЭК
          </h2>

          <div>
            <label className="block text-xs text-muted-foreground mb-1">Адрес склада отправки (Саранск SRN)</label>
            <input value={fromAddress} onChange={(e) => setFromAddress(e.target.value)} className="w-full rounded border px-2.5 py-1.5 text-sm bg-background" />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Компания-получатель (Магнит, ДМ и др.)</label>
              <input value={recipientCompany} onChange={(e) => setRecipientCompany(e.target.value)} className="w-full rounded border px-2.5 py-1.5 text-sm bg-background" placeholder="АО «Тандер» / ООО «ДМ»" />
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Контактное лицо *</label>
              <input value={recipientName} onChange={(e) => setRecipientName(e.target.value)} className="w-full rounded border px-2.5 py-1.5 text-sm bg-background" placeholder="Иванов Иван" />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Телефон получателя *</label>
              <input value={recipientPhone} onChange={(e) => setRecipientPhone(e.target.value)} className="w-full rounded border px-2.5 py-1.5 text-sm bg-background" placeholder="+79991234567" />
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Комментарий / номер заказа</label>
              <input value={comment} onChange={(e) => setComment(e.target.value)} className="w-full rounded border px-2.5 py-1.5 text-sm bg-background" placeholder="Поставка / образцы / оригиналы" />
            </div>
          </div>

          {selectedTariff && [2, 4, 6, 7].includes(selectedTariff.delivery_mode) ? (
            <div>
              <label className="block text-xs text-muted-foreground mb-1">ПВЗ получателя ({toCity.city}) *</label>
              <select value={deliveryPoint} onChange={(e) => setDeliveryPoint(e.target.value)} className="w-full rounded border px-2.5 py-1.5 text-sm bg-background">
                <option value="">— Выберите ПВЗ ({points.length}) —</option>
                {points.map((p) => (
                  <option key={p.code} value={p.code}>
                    {p.code} · {p.location?.address || p.name}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Адрес доставки до двери ({toCity.city}) *</label>
              <input value={toAddress} onChange={(e) => setToAddress(e.target.value)} className="w-full rounded border px-2.5 py-1.5 text-sm bg-background" placeholder="ул. ..., д. ..., РЦ / склад" />
            </div>
          )}

          <button
            type="button"
            disabled={creating || !selectedTariff}
            onClick={handleCreateShipment}
            className="w-full py-2 rounded-md bg-emerald-600 text-white text-sm font-medium hover:bg-emerald-700 disabled:opacity-50"
          >
            {creating ? 'Создаём накладную в СДЭК...' : selectedTariff ? `Создать накладную · ${selectedTariff.tariff_name} (${selectedTariff.delivery_sum_with_vat5.toLocaleString('ru-RU')} ₽ с НДС 5%)` : 'Сначала выберите тариф слева'}
          </button>
        </div>
      </div>

      {/* Shipments Registry */}
      <div className="rounded-lg border bg-card">
        <div className="px-4 py-3 border-b flex items-center justify-between">
          <h2 className="font-semibold">Реестр B2B-отправлений СДЭК ({shipments.length})</h2>
          <button type="button" onClick={loadData} className="text-xs px-2.5 py-1 rounded border hover:bg-muted flex items-center gap-1">
            <RefreshCw className="w-3.5 h-3.5" /> Обновить
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-xs text-muted-foreground">
              <tr>
                <th className="text-left px-3 py-2">Трек / Дата</th>
                <th className="text-left px-3 py-2">Получатель</th>
                <th className="text-left px-3 py-2">Куда</th>
                <th className="text-left px-3 py-2">Груз</th>
                <th className="text-left px-3 py-2">Сумма</th>
                <th className="text-left px-3 py-2">Статус</th>
                <th className="text-right px-3 py-2">Действия</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {loadingList ? (
                <tr><td colSpan={7} className="px-3 py-6 text-center text-muted-foreground">Загрузка...</td></tr>
              ) : shipments.length === 0 ? (
                <tr><td colSpan={7} className="px-3 py-6 text-center text-muted-foreground">Пока нет B2B-отправлений по IM-CHEL70-595</td></tr>
              ) : shipments.map((s) => (
                <tr key={s.id} className="hover:bg-muted/30">
                  <td className="px-3 py-2">
                    {s.cdek_number ? (
                      <a
                        href={`https://www.cdek.ru/ru/tracking?order_id=${encodeURIComponent(s.cdek_number)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-mono text-primary underline"
                      >
                        {s.cdek_number}
                      </a>
                    ) : (
                      <span className="font-mono text-xs text-muted-foreground">{s.cdek_uuid?.slice(0, 8) || s.id}</span>
                    )}
                    <div className="text-xs text-muted-foreground">{new Date(s.created_at * 1000).toLocaleDateString('ru-RU')}</div>
                  </td>
                  <td className="px-3 py-2">
                    <div className="font-medium">{s.recipient_company || s.partner_name || s.recipient_name}</div>
                    <div className="text-xs text-muted-foreground">{s.recipient_name} · {s.recipient_phone}</div>
                  </td>
                  <td className="px-3 py-2">
                    <div>{s.to_city_name || '—'}</div>
                    <div className="text-xs text-muted-foreground truncate max-w-[200px]">{s.delivery_point ? `ПВЗ ${s.delivery_point}` : s.to_address || '—'}</div>
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    {s.packages_count} мест · {(s.total_weight_g / 1000).toFixed(1)} кг
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    {s.delivery_sum_rub != null ? `${s.delivery_sum_rub.toLocaleString('ru-RU')} ₽` : '—'}
                  </td>
                  <td className="px-3 py-2">
                    <span className="px-2 py-0.5 rounded text-xs bg-muted font-medium">{s.status_name || s.status_code}</span>
                  </td>
                  <td className="px-3 py-2 text-right whitespace-nowrap space-x-1">
                    <button type="button" onClick={() => handleRefresh(s.id)} className="p-1.5 rounded border hover:bg-muted" title="Обновить статус из СДЭК">
                      <RefreshCw className="w-3.5 h-3.5" />
                    </button>
                    <button type="button" onClick={() => handleDownloadPdf(s.id, 'waybill')} className="p-1.5 rounded border hover:bg-muted" title="Квитанция PDF">
                      <FileText className="w-3.5 h-3.5" />
                    </button>
                    <button type="button" onClick={() => handleDownloadPdf(s.id, 'barcode')} className="p-1.5 rounded border hover:bg-muted" title="Штрихкоды PDF">
                      <Barcode className="w-3.5 h-3.5" />
                    </button>
                    <button type="button" onClick={() => handleCallCourier(s.id)} className="p-1.5 rounded border hover:bg-muted" title="Вызвать курьера со склада">
                      <PhoneCall className="w-3.5 h-3.5" />
                    </button>
                    {s.status_code !== 'CANCELLED' && (
                      <button type="button" onClick={() => handleCancel(s.id)} className="p-1.5 rounded border hover:bg-red-500/10 text-red-600" title="Отменить накладную">
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
