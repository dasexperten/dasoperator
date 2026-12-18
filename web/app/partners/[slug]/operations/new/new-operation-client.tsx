'use client';

import { useEffect, useState, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import {
  getPartner, getPartnerContracts, getProductsList, getPartners,
  getCompanies, getManufacturers, getProductsByManufacturer,
  getWarehouses, getPricelistMap, getStocks,
  createOperation, getProductPriceForContract, parseOperationExcel,
  type Partner, type Contract, type Product, type ProductListItem, type Company, type Manufacturer,
  type Warehouse,
  resolveSupplierRoute,
  type SupplierRouteResolution,
} from '@/lib/api';
import { formatMoney } from '@/lib/money';
import Breadcrumb from '@/components/layout/breadcrumb';

// Per-SKU entry — keyed by product_id. pieces > 0 means included in submission.
// cartons is derived from pieces / ctn_qty for display; sole source of truth is pieces.
// No per-line discount — discount applies to the operation as a whole (overallDiscountPct).
interface LineEntry {
  pieces: number;
  unit_price: number;
}


const selectStyle: React.CSSProperties = {
  width: '100%',
  padding: '10px 12px',
  fontSize: '14px',
  backgroundColor: 'var(--paper-sunk)',
  border: '1px solid var(--border-hairline)',
  borderRadius: 'var(--radius-sm)',
  color: 'var(--fg-1)',
};

export default function NewOperationClient({ partnerSlug }: { partnerSlug: string }) {
  const router = useRouter();

  // Reference data
  const [partner, setPartner] = useState<Partner | null>(null);
  const [contracts, setContracts] = useState<Contract[]>([]);
  const [products, setProducts] = useState<ProductListItem[]>([]);
  const [allPartners, setAllPartners] = useState<Partner[]>([]);  // for global mode
  const [companies, setCompanies] = useState<Company[]>([]);
  const [manufacturers, setManufacturers] = useState<Manufacturer[]>([]);
  const [loadingRef, setLoadingRef] = useState(true);

  // In global mode (no partnerSlug), user picks partner from dropdown
  const [selectedPartnerSlug, setSelectedPartnerSlug] = useState<string>(partnerSlug);
  const isGlobalMode = !partnerSlug;

  // Form state
  const [opType, setOpType] = useState<'sale' | 'purchase' | 'transfer'>('sale');
  const [contractId, setContractId] = useState<string>('');
  const [manufacturerId, setManufacturerId] = useState<string>('');     // Purchase
  const [ourCompanyId, setOurCompanyId] = useState<string>('dee');  // for purchase/transfer
  const [receivingCompanyId, setReceivingCompanyId] = useState<string>('');  // Transfer
  const [viaDei, setViaDei] = useState<boolean>(false);  // Purchase: through DEI passthrough
  // Currency for purchase (default CNY) and transfer (default USD).
  // For sale, currency comes from contract — this state is unused.
  const [currency, setCurrency] = useState<string>('CNY');
  const [opDate, setOpDate] = useState<string>(new Date().toISOString().split('T')[0]!);
  const [warehouseFromId, setWarehouseFromId] = useState<string>('');
  const [warehouseToId, setWarehouseToId] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  const [gtdNumber, setGtdNumber] = useState<string>('');
  const [overallDiscountPct, setOverallDiscountPct] = useState<number>(0);

  // ── Service track state (migration 0034) ───────────────────────────────
  // When the selected partner has partner_subtype != null, the form enters
  // service mode: no line_items, no manufacturer, no warehouses. Just an
  // amount and a free-text description of the service rendered/purchased.
  const [serviceAmount, setServiceAmount] = useState<number>(0);
  const [serviceDescription, setServiceDescription] = useState<string>('');

  // entries: productId → { pieces, unit_price, discount_pct }
  // Only entries with pieces > 0 are submitted as line_items to the API.
  const [entries, setEntries] = useState<Record<string, LineEntry>>({});

  // Which category groups are expanded in the UI
  const [openCategories, setOpenCategories] = useState<Record<string, boolean>>({});

  const [submitting, setSubmitting] = useState(false);

  // Banking route auto-resolution — for purchase operations,
  // pre-compute which partner issues the invoice + which bank account
  // receives the payment, based on the manufacturer group + buyer entity rules.
  const [routeResolution, setRouteResolution] = useState<SupplierRouteResolution | null>(null);
  const [routeError, setRouteError] = useState<string | null>(null);

  // Manual service-mode toggle — user clicked the 4th "Services" button.
  // Set independently of partner_subtype, so any partner can be used for a
  // service operation (e.g. one-off consultants without a saved subtype).
  const [manualServiceMode, setManualServiceMode] = useState(false);

  // Derived: is the currently selected partner a service provider?
  // Auto-flips the form into service mode when true. Goods partners stay
  // on the regular flow exactly as before.
  const isServiceMode = manualServiceMode || !!partner?.partner_subtype;
  const [error, setError] = useState<string | null>(null);

  // Warehouse dropdowns — filtered by counterparty context.
  // FROM list: depends on opType (sale=our company, purchase=manufacturer, transfer=our company)
  // TO list:   sale=hidden, purchase=our company, transfer=receiving company
  const [warehousesFrom, setWarehousesFrom] = useState<Warehouse[]>([]);
  const [warehousesTo, setWarehousesTo] = useState<Warehouse[]>([]);

  // Purchase pricelist — SKU → decimal price in CNY (from R2 via /api/pricer/list).
  // Loaded once when opType becomes 'purchase'. Used by handleProductChange.
  const [purchasePrices, setPurchasePrices] = useState<Record<string, number>>({});
  // Sale contract pricelist — SKU → decimal price from partner.price_type_id.
  // Preloaded so fixed contract prices appear immediately in the table & autofill synchronously.
  const [salePrices, setSalePrices] = useState<Record<string, number>>({});

  // Raw text of decimal cells while they are being typed, keyed "<col>:<productId>".
  // Without it a controlled numeric value eats "0" and a trailing "." (0.5 / 1.5
  // could never be entered). Cleared on blur so the cell shows the stored number.
  const [decimalDrafts, setDecimalDrafts] = useState<Record<string, string>>({});
  function setDecimalDraft(key: string, raw: string | null) {
    setDecimalDrafts((prev) => {
      const next = { ...prev };
      if (raw === null) delete next[key]; else next[key] = raw;
      return next;
    });
  }

  // Per-warehouse on-hand stock map: productId → on_hand pieces.
  // Reloaded whenever warehouseFromId changes. Used to render the "In stock"
  // column in the line items grid so user sees what's available at the
  // outgoing warehouse before deciding pieces.
  const [stockMap, setStockMap] = useState<Record<string, number>>({});

  // Excel-import state
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [unmatched, setUnmatched] = useState<Array<{ text: string; reason: string }>>([]);

  // First effect: load products + (always) companies + manufacturers + partners
  useEffect(() => {
    const fetchInitial = async () => {
      try {
        const [prodRes, partnersRes, companiesRes, manufacturersRes] = await Promise.all([
          getProductsList(),
          getPartners(),
          getCompanies(),
          getManufacturers(),
        ]);
        if (prodRes.success && prodRes.result) setProducts(prodRes.result.products);
        if (partnersRes && partnersRes.success && partnersRes.result) {
          setAllPartners(partnersRes.result.partners.filter((p) => p.status === 'active'));
        }
        if (companiesRes.success && companiesRes.result) {
          setCompanies(companiesRes.result.companies);
        }
        if (manufacturersRes.success && manufacturersRes.result) {
          setManufacturers(manufacturersRes.result.manufacturers);
        }
      } catch {
        // silent
      } finally {
        if (!selectedPartnerSlug) setLoadingRef(false);
      }
    };
    fetchInitial();
  }, []);

  // Second effect: load partner-specific data when slug becomes available
  useEffect(() => {
    if (!selectedPartnerSlug) return;
    const fetchPartnerData = async () => {
      setLoadingRef(true);
      try {
        const [pRes, cRes] = await Promise.all([
          getPartner(selectedPartnerSlug),
          getPartnerContracts(selectedPartnerSlug),
        ]);
        if (pRes.success && pRes.result) setPartner(pRes.result);
        if (cRes.success && cRes.result) setContracts(cRes.result.contracts.filter((c) => c.status === 'active'));
      } catch {
        // silent — user sees disabled form
      } finally {
        setLoadingRef(false);
      }
    };
    fetchPartnerData();
  }, [selectedPartnerSlug]);

  const selectedContract = useMemo(
    () => contracts.find((c) => c.id === contractId),
    [contracts, contractId]
  );

  const contractCurrency = selectedContract?.currency ?? '';
  const contractEntity = selectedContract?.entity_abbreviation ?? '';

  // Effective currency for line item display & totals:
  //   sale     → from contract (selected by user)
  //   purchase → from currency state (CNY default)
  //   transfer → from currency state (USD default)
  const effectiveCurrency = useMemo(() => {
    if (opType === 'sale') return contractCurrency;
    return currency;
  }, [opType, contractCurrency, currency]);

  // DEI passthrough auto-rules:
  // - DASEAN buyer → checkbox FORCED ON (DASEAN can't buy direct from factory, tax efficiency)
  // - DEI buyer → checkbox hidden + value reset (DEI can't pass to itself)
  useEffect(() => {
    if (opType !== 'purchase') return;
    if (ourCompanyId === 'dasean') {
      setViaDei(true);
    } else if (ourCompanyId === 'dei') {
      setViaDei(false);
    }
  }, [opType, ourCompanyId]);

  // Reset currency to sensible default when type changes:
  // purchase → CNY (we buy in yuan from Chinese factories)
  // transfer → USD (cross-border invoice between our entities, USD pivot)
  // sale     → comes from contract, not from this state
  useEffect(() => {
    if (opType === 'purchase') setCurrency('CNY');
    if (opType === 'transfer') setCurrency('USD');
  }, [opType]);

  // Auto-resolve banking route for purchase operations.
  // When manufacturer or buyer entity changes, ask backend which issuer/account
  // to use. Rules live in DB (partner_bank_accounts.routing_buyer_entities).
  useEffect(() => {
    if (opType !== 'purchase') {
      setRouteResolution(null);
      setRouteError(null);
      return;
    }
    if (!manufacturerId || !ourCompanyId) {
      setRouteResolution(null);
      setRouteError(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const res = await resolveSupplierRoute({
        manufacturer_id: manufacturerId,
        our_company_id: ourCompanyId,
        via_dei: viaDei,
      });
      if (cancelled) return;
      if (res.success && res.result) {
        setRouteResolution(res.result);
        setRouteError(null);
      } else {
        setRouteResolution(null);
        setRouteError(res.errors?.[0]?.message ?? 'Could not resolve banking route');
      }
    })();
    return () => { cancelled = true; };
  }, [opType, manufacturerId, ourCompanyId, viaDei]);

  // Warehouse FROM dropdown — context determines whose warehouses to show:
  //   sale     → seller's warehouses (our_company derived from contract)
  //   purchase → manufacturer's warehouses (factory ships from its own)
  //   transfer → sending company's warehouses
  useEffect(() => {
    let ownerCompany: string | undefined;
    let ownerManufacturer: string | undefined;

    if (opType === 'sale') {
      ownerCompany = selectedContract?.our_company_id ?? undefined;
    } else if (opType === 'purchase') {
      ownerManufacturer = manufacturerId || undefined;
    } else {
      // transfer
      ownerCompany = ourCompanyId || undefined;
    }

    if (!ownerCompany && !ownerManufacturer) {
      setWarehousesFrom([]);
      return;
    }

    // Ownership scope per operation type:
    //   sale     → seller's own warehouses (owner_only)
    //   purchase → manufacturer can ship from owned + junction warehouses
    //              (e.g. MEIZHIYUAN consolidates via Honghui's GZH facility)
    //   transfer → sending company's own warehouses (owner_only)
    const useOwnerOnly = opType !== 'purchase';

    getWarehouses({
      company_id: ownerCompany,
      manufacturer_id: ownerManufacturer,
      ...(useOwnerOnly ? { ownership: 'owner_only' as const } : {}),
    }).then((res) => {
      if (res.success && res.result) {
        setWarehousesFrom(res.result.warehouses);
        // Hybrid auto-select: single warehouse, or default main warehouse (Saransk 'srn') when available.
        if (res.result.warehouses.length === 1) {
          setWarehouseFromId(res.result.warehouses[0]!.id);
        } else if (!res.result.warehouses.find((w) => w.id === warehouseFromId)) {
          const defaultSrn = res.result.warehouses.find((w) => w.id === 'srn');
          setWarehouseFromId(defaultSrn ? defaultSrn.id : '');
        }
      }
    }).catch(() => setWarehousesFrom([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opType, selectedContract?.our_company_id, manufacturerId, ourCompanyId]);

  // Warehouse TO dropdown:
  //   sale     → not used (B decision: deliver per incoterms, no warehouse_to)
  //   purchase → buying company's own warehouses ∪ supplier's warehouses
  //              (DEI buying paste from MEIZHIYUAN can receive at DGN OR pick up at GZH)
  //   transfer → receiving company's warehouses
  useEffect(() => {
    if (opType === 'sale') {
      setWarehousesTo([]);
      setWarehouseToId('');
      return;
    }

    const ownerCompany =
      opType === 'purchase' ? ourCompanyId :
      opType === 'transfer' ? receivingCompanyId :
      '';

    if (!ownerCompany) {
      setWarehousesTo([]);
      return;
    }

    // For Purchase: union of (buying company's own warehouses) ∪ (manufacturer's warehouses).
    // The buyer can either ship goods to its own warehouse OR collect at the
    // factory directly (skip-leg consolidation, common for DEI pickup at GZH/YZH).
    const calls: Promise<{ success: boolean; result?: { warehouses: Warehouse[] } | null }>[] = [
      getWarehouses({ company_id: ownerCompany, ownership: 'owner_only' }),
    ];
    if (opType === 'purchase' && manufacturerId) {
      calls.push(getWarehouses({ manufacturer_id: manufacturerId }));
    }

    Promise.all(calls).then((results) => {
      const merged: Warehouse[] = [];
      const seen = new Set<string>();
      for (const r of results) {
        if (r.success && r.result) {
          for (const w of r.result.warehouses) {
            if (!seen.has(w.id)) {
              seen.add(w.id);
              merged.push(w);
            }
          }
        }
      }
      setWarehousesTo(merged);
      if (merged.length === 1) {
        setWarehouseToId(merged[0]!.id);
      } else if (!merged.find((w) => w.id === warehouseToId)) {
        const defaultSrn = merged.find((w) => w.id === 'srn');
        setWarehouseToId(defaultSrn ? defaultSrn.id : '');
      }
    }).catch(() => setWarehousesTo([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opType, ourCompanyId, receivingCompanyId, manufacturerId]);

  // Auto-select rules for single-option dropdowns:
  // If a list has exactly one viable option, fill it in automatically so the
  // user doesn't have to click an obvious choice.

  // Sale: if the partner has exactly one active contract, pick it.
  useEffect(() => {
    if (opType !== 'sale') return;
    if (contracts.length === 1 && !contractId) {
      setContractId(contracts[0]!.id);
    }
  }, [opType, contracts, contractId]);

  // Global mode: if there's exactly one active partner in the catalog, pick it.
  useEffect(() => {
    if (!isGlobalMode) return;
    if (allPartners.length === 1 && !selectedPartnerSlug) {
      setSelectedPartnerSlug(allPartners[0]!.id);
    }
  }, [isGlobalMode, allPartners, selectedPartnerSlug]);

  // Purchase: if there's exactly one manufacturer, pick it.
  useEffect(() => {
    if (opType !== 'purchase') return;
    if (manufacturers.length === 1 && !manufacturerId) {
      setManufacturerId(manufacturers[0]!.id);
    }
  }, [opType, manufacturers, manufacturerId]);

  // Transfer: if the receiving-entity list has exactly one option (i.e. only
  // one company other than ourCompanyId), pick it.
  useEffect(() => {
    if (opType !== 'transfer') return;
    const candidates = companies.filter((co) => co.id !== ourCompanyId);
    if (candidates.length === 1 && !receivingCompanyId) {
      setReceivingCompanyId(candidates[0]!.id);
    }
  }, [opType, companies, ourCompanyId, receivingCompanyId]);

  // Purchase pricelist — load once when entering purchase mode.
  // Cached in component state; used by handleProductChange to autofill price.
  useEffect(() => {
    if (opType !== 'purchase') {
      setPurchasePrices({});
      return;
    }
    getPricelistMap('purchase_cny').then((res) => {
      if (res.success && res.result) {
        setPurchasePrices(res.result.prices);
      }
    }).catch(() => setPurchasePrices({}));
  }, [opType]);

  // Sale contract pricelist — load whenever partner has a price_type_id in sale mode.
  useEffect(() => {
    const ptId = (partner as { price_type_id?: string | null } | null)?.price_type_id;
    if (opType !== 'sale' || !ptId) {
      setSalePrices({});
      return;
    }
    getPricelistMap(ptId).then((res) => {
      if (res.success && res.result) {
        setSalePrices(res.result.prices);
      }
    }).catch(() => setSalePrices({}));
  }, [opType, partner]);

  // Reload on-hand stock for the selected outgoing warehouse.
  // Empty when no warehouse selected — column hides naturally.
  useEffect(() => {
    if (!warehouseFromId) {
      setStockMap({});
      return;
    }
    getStocks({ warehouse_id: warehouseFromId }).then((res) => {
      if (res.success && res.result) {
        const map: Record<string, number> = {};
        for (const s of res.result.stocks) {
          map[s.product_id] = s.on_hand;
        }
        setStockMap(map);
      }
    }).catch(() => setStockMap({}));
  }, [warehouseFromId]);

  const isReadyForDetails = useMemo(() => {
    if (opType === 'sale')     return Boolean(contractId);
    if (opType === 'purchase') return Boolean(manufacturerId && ourCompanyId);
    if (opType === 'transfer') return Boolean(ourCompanyId && receivingCompanyId);
    return false;
  }, [opType, contractId, manufacturerId, ourCompanyId, receivingCompanyId]);

  // When contract / opType / manufacturer changes, re-resolve prices for any
  // already-picked line items. Without this, switching from a RUB contract to
  // a USD contract would leave stale RUB prices in lines but the column header
  // would now read "Price (USD)" — silent currency mismatch.
  useEffect(() => {
    if (!isReadyForDetails) return;
    let cancelled = false;
    async function refetch() {
      const productIds = Object.keys(entries);
      const updates: Record<string, number> = {};
      for (const productId of productIds) {
        if (opType === 'sale' && contractId) {
          try {
            const res = await getProductPriceForContract(productId, contractId);
            updates[productId] = (res.success && res.result?.price !== null && res.result?.price !== undefined)
              ? res.result.price
              : 0;
          } catch {
            updates[productId] = 0;
          }
        } else if (opType === 'purchase') {
          const sku = productId.toUpperCase();
          updates[productId] = purchasePrices[sku] ?? 0;
        } else {
          updates[productId] = 0;
        }
      }
      if (cancelled) return;
      setEntries((prev) => {
        const next = { ...prev };
        for (const [pid, price] of Object.entries(updates)) {
          const e = next[pid];
          if (!e) continue;
          next[pid] = { ...e, unit_price: price };
        }
        return next;
      });
    }
    refetch();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contractId, opType, manufacturerId, isReadyForDetails]);

  // Products available for line items.
  // For Purchase: filtered by manufacturer via product_manufacturers M:N table
  //   (paste factories Honghui/Meizhiyuan/WDAA all produce same 9 pastes).
  // For Sale/Transfer: all products.
  const [purchaseProducts, setPurchaseProducts] = useState<Product[]>([]);

  useEffect(() => {
    if (opType !== 'purchase' || !manufacturerId) {
      setPurchaseProducts([]);
      return;
    }
    getProductsByManufacturer(manufacturerId).then((res) => {
      if (res.success && res.result) setPurchaseProducts(res.result.products);
    }).catch(() => setPurchaseProducts([]));
  }, [opType, manufacturerId]);

  const availableProducts = useMemo<ProductListItem[]>(() => {
    if (opType === 'purchase' && manufacturerId) {
      // Filter the full ProductListItem set by ids returned for this manufacturer
      const ids = new Set(purchaseProducts.map((p) => p.id));
      return products.filter((p) => ids.has(p.id));
    }
    return products;
  }, [products, purchaseProducts, opType, manufacturerId]);

  // Subtotal = sum of (pieces × unit_price) across entries with pieces > 0.
  // Per-line discount does NOT exist — overallDiscountPct applies once to the whole subtotal.
  const subtotal = useMemo(() => {
    let s = 0;
    for (const e of Object.values(entries)) {
      if (e.pieces > 0 && e.unit_price > 0) {
        s += e.pieces * e.unit_price;
      }
    }
    return Math.round(s * 100) / 100;
  }, [entries]);

  const grandTotal = useMemo(
    () => Math.round(subtotal * (100 - overallDiscountPct)) / 100,
    [subtotal, overallDiscountPct]
  );

  // Lines that have a quantity but no price. These would silently fall out of
  // the subtotal, so we surface them and block submission until resolved.
  const missingPriceLines = useMemo(() => {
    const out: { id: string; name: string }[] = [];
    for (const [pid, e] of Object.entries(entries)) {
      if (e.pieces > 0 && e.unit_price <= 0) {
        const name =
          products.find((p) => p.id === pid)?.product_name ??
          purchaseProducts.find((p) => p.id === pid)?.product_name ??
          '';
        out.push({ id: pid.toUpperCase(), name });
      }
    }
    return out;
  }, [entries, products, purchaseProducts]);
  const hasMissingPrice = missingPriceLines.length > 0;

  // Patch a single SKU entry. If pieces and unit_price both fall to 0, drop the
  // entry entirely so empty rows don't pile up in state.
  function updateEntry(productId: string, patch: Partial<LineEntry>) {
    setEntries((prev) => {
      const existing = prev[productId] ?? { pieces: 0, unit_price: 0 };
      const next = { ...existing, ...patch };
      if (next.pieces <= 0 && next.unit_price <= 0) {
        const { [productId]: _, ...rest } = prev;
        return rest;
      }
      return { ...prev, [productId]: next };
    });
  }

  // When user starts entering pieces for a SKU that has no price yet, fetch it.
  // Used as a fallback to the bulk refetch effect when entry is created mid-form.
  async function ensurePriceFor(productId: string) {
    const current = entries[productId];
    if (current && current.unit_price > 0) return;
    if (opType === 'sale' && contractId) {
      const cached = salePrices[productId.toUpperCase()];
      if (cached !== undefined && cached > 0) {
        updateEntry(productId, { unit_price: cached });
        return;
      }
      try {
        const res = await getProductPriceForContract(productId, contractId);
        if (res.success && res.result?.price) {
          updateEntry(productId, { unit_price: res.result.price });
        }
      } catch { /* silent */ }
    } else if (opType === 'purchase') {
      const decimal = purchasePrices[productId.toUpperCase()];
      if (decimal !== undefined) updateEntry(productId, { unit_price: decimal });
    }
  }

  // Bulk price loader for parsed Excel — runs price autofill for each
  // matched SKU after entries map has been updated.
  async function bulkLoadPrices(productIds: string[]) {
    for (const pid of productIds) {
      await ensurePriceFor(pid);
    }
  }

  // Excel upload → DeepSeek parse → fill entries map.
  async function handleExcelUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';  // allow re-selecting the same file
    if (!file) return;
    setImportError(null);
    setUnmatched([]);
    setImporting(true);
    try {
      const res = await parseOperationExcel(file);
      if (!res.success || !res.result) {
        setImportError(res.errors?.[0]?.message ?? 'Could not parse file');
        return;
      }
      const { matched, unmatched: unm } = res.result;
      if (matched.length === 0 && unm.length === 0) {
        setImportError('No matching products found in the file');
        return;
      }

      // Drop matched into entries; reset previous entries to avoid surprises.
      const newEntries: Record<string, LineEntry> = {};
      for (const m of matched) {
        newEntries[m.sku] = { pieces: m.qty, unit_price: 0 };
      }
      setEntries(newEntries);

      // Open all categories that received items so user sees them right away
      const cats = new Set<string>();
      for (const m of matched) {
        const prod = availableProducts.find((p) => p.id === m.sku);
        if (prod) cats.add(prod.category);
      }
      setOpenCategories((prev) => {
        const next = { ...prev };
        Array.from(cats).forEach((c) => { next[c] = true; });
        return next;
      });

      // Show unmatched warnings if any
      if (unm.length > 0) setUnmatched(unm);

      // Async-load prices for newly added SKUs
      bulkLoadPrices(matched.map((m) => m.sku));
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Network error');
    } finally {
      setImporting(false);
    }
  }

  // Excel-like keyboard nav: Enter on a grid input moves focus to the next
  // input *in the same column*. We tag each grid input with data-grid-col,
  // then walk all inputs with the same col attribute and pick the next one
  // after the current. Skips disabled fields, wraps gracefully (last → blur).
  function handleGridKeyDown(ev: React.KeyboardEvent<HTMLInputElement>) {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    const current = ev.currentTarget;
    const col = current.getAttribute('data-grid-col');
    if (!col) return;
    const all = Array.from(
      document.querySelectorAll<HTMLInputElement>(`input[data-grid-col="${col}"]:not([disabled])`)
    );
    const idx = all.indexOf(current);
    if (idx === -1) return;
    const next = all[idx + 1];
    if (next) {
      next.focus();
      next.select();
    } else {
      current.blur();
    }
  }

  async function handleSubmit() {
    setError(null);

    // ── Service track short-circuit (migration 0034) ──────────────────────
    // Service operations skip all the goods plumbing: no contract, no
    // manufacturer, no warehouses, no line items. Just amount + description.
    if (isServiceMode) {
      if (serviceAmount <= 0) {
        setError('Enter the service amount (greater than 0).');
        return;
      }
      if (!serviceDescription.trim()) {
        setError('Enter a short description of the service.');
        return;
      }
      if (!partner) {
        setError('Select a service provider partner.');
        return;
      }
      setSubmitting(true);
      try {
        const body: import('@/lib/api').CreateOperationBody = {
          operation_type: 'purchase',
          operation_track: 'service',
          operation_date: Math.floor(new Date(opDate).getTime() / 1000),
          our_company_id: ourCompanyId,
          currency,
          notes: notes.trim() || undefined,
          service_description: serviceDescription.trim(),
          line_items: [], // service ops have no line items
        };
        const res = await createOperation(body);
        if (res.success && res.result) {
          router.push(`/operations/${res.result.operation.id}`);
        } else {
          const err = res.errors?.[0];
          const issue = (err?.details as { issues?: Array<{ message: string }> } | undefined)?.issues?.[0];
          setError(issue?.message ?? err?.message ?? 'Failed to create service operation');
          setSubmitting(false);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Unknown error');
        setSubmitting(false);
      }
      return;
    }

    // ── Goods track (unchanged) ───────────────────────────────────────────
    // Pre-flight checks with human-readable messages.
    if (opType === 'sale' && !contractId) {
      setError('Choose a contract for the buyer.');
      return;
    }
    if (opType === 'purchase' && !manufacturerId) {
      setError('Choose a factory.');
      return;
    }
    if (opType === 'transfer' && !receivingCompanyId) {
      setError('Choose the receiving entity.');
      return;
    }
    if ((opType === 'sale' || opType === 'transfer') && !warehouseFromId) {
      setError('Choose a warehouse to ship from (under Operation Details).');
      return;
    }
    if (opType !== 'sale' && !warehouseToId) {
      setError('Choose a warehouse to receive into (under Operation Details).');
      return;
    }

    setSubmitting(true);

    // Build line_items from entries map.
    // Per Aram's rule: discount_pct is ALWAYS 0 on individual lines.
    // The single overall discount is applied once on the whole order at the
    // payment / accounting level via overallDiscountPct (separate field on the operation).
    const validItems = Object.entries(entries)
      .filter(([_, e]) => e.pieces > 0 && e.unit_price >= 0)
      .map(([productId, e]) => ({
        product_id: productId,
        qty: e.pieces,
        unit_price: e.unit_price,
        discount_pct: 0,
      }));

    if (validItems.length === 0) {
      setError('Enter pieces for at least one product (with a price set)');
      setSubmitting(false);
      return;
    }

    const unpriced = Object.entries(entries).filter(([_, e]) => e.pieces > 0 && e.unit_price <= 0);
    if (unpriced.length > 0) {
      const labels = unpriced.map(([pid]) => pid.toUpperCase()).join(', ');
      setError(`Set a price for: ${labels}. A line with quantity but no price would be left out of the total.`);
      setSubmitting(false);
      return;
    }

    // Build body per operation type:
    // SALE     — contract_id carries partner + company + currency (backend reads contract).
    // PURCHASE — manufacturer_id + our_company_id + currency provided directly.
    // TRANSFER — our_company_id + receiving_company_id + currency provided directly.
    const baseBody = {
      operation_type: opType,
      operation_date: Math.floor(new Date(opDate).getTime() / 1000),
      warehouse_from_id: warehouseFromId || undefined,
      warehouse_to_id: warehouseToId || undefined,
      notes: notes.trim() || undefined,
      line_items: validItems,
    };

    let body: import('@/lib/api').CreateOperationBody;
    if (opType === 'sale') {
      body = { ...baseBody, contract_id: contractId };
    } else if (opType === 'purchase') {
      body = {
        ...baseBody,
        manufacturer_id: manufacturerId,
        our_company_id: ourCompanyId,
        currency,
        dei_layer: viaDei ? 1 : 0,
        gtd_number: gtdNumber.trim(),
      };
    } else {
      // transfer
      body = {
        ...baseBody,
        our_company_id: ourCompanyId,
        receiving_company_id: receivingCompanyId,
        currency,
      };
    }

    try {
      const res = await createOperation(body);
      if (res.success && res.result) {
        // Redirect to the new operation's detail page — works for sales,
        // purchases (no partner), and transfers alike.
        router.push(`/operations/${res.result.operation.id}`);
      } else {
        // Walk into validation issues if present, otherwise top-level message
        const err = res.errors?.[0];
        const issue = (err?.details as { issues?: Array<{ message: string }> } | undefined)?.issues?.[0];
        setError(issue?.message ?? err?.message ?? 'Failed to create operation');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error');
    } finally {
      setSubmitting(false);
    }
  }

  // Submit-readiness:
  // • goods   — partner picked, prereqs met, ≥1 line with pieces > 0
  // • service — partner with subtype picked, amount > 0, description filled
  const canSubmit = isServiceMode
    ? (serviceAmount > 0 && serviceDescription.trim().length > 0)
    : (isReadyForDetails && Object.values(entries).some((e) => e.pieces > 0) && !hasMissingPrice);

  if (loadingRef) {
    return <div className="flex items-center justify-center py-16"><Loader2 className="h-6 w-6 animate-spin" style={{ color: 'var(--fg-muted)' }} /></div>;
  }

  return (
    <div className="space-y-6 max-w-5xl">
      <Breadcrumb items={isGlobalMode ? [
        { label: 'Operations', href: '/operations' },
        { label: 'New Operation' },
      ] : [
        { label: 'Partners', href: '/partners' },
        { label: partner?.trade_name ?? selectedPartnerSlug, href: `/partners/${selectedPartnerSlug}` },
        { label: 'New Operation' },
      ]} />

      <div>
        <h1 style={{
          fontFamily: 'var(--font-display)',
          fontSize: 'var(--fs-display-md)',
          fontWeight: 900,
          color: 'var(--fg-1)',
        }}>
          New Operation
        </h1>
        {!isGlobalMode && (
          <p className="mt-2" style={{ fontSize: 'var(--fs-body-sm)', color: 'var(--fg-2)' }}>
            For partner: <strong>{partner?.trade_name ?? selectedPartnerSlug}</strong>
          </p>
        )}
      </div>

      <div className="dx-ribbon-rule" />

      {/* Section A: Operation Type — must come first, drives everything else */}
      <Section label="Type">
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          {([
            { id: 'sale',     label: 'Sales',    desc: 'Sell to a buyer',         color: '#2E7D4F' /* green */ },
            { id: 'purchase', label: 'Purchase', desc: 'Buy from factory',        color: '#7D481C' /* brown */ },
            { id: 'transfer', label: 'Transfer', desc: 'Between our entities',    color: '#5C5C5C' /* gray  */ },
          ] as const).map((t) => {
            const active = opType === t.id && !manualServiceMode;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setOpType(t.id);
                  setManualServiceMode(false);
                  // reset counterparty fields on type change
                  setSelectedPartnerSlug(partnerSlug);
                  setContractId('');
                  setManufacturerId('');
                  setReceivingCompanyId('');
                }}
                style={{
                  padding: '14px 16px',
                  textAlign: 'left',
                  backgroundColor: active ? t.color : 'var(--paper-sunk)',
                  color: active ? 'var(--paper)' : 'var(--fg-1)',
                  border: `1px solid ${active ? t.color : 'var(--border-hairline)'}`,
                  borderRadius: 'var(--radius-sm)',
                  cursor: 'pointer',
                }}
              >
                <div style={{ fontWeight: 700, fontSize: '16px', marginBottom: '4px' }}>{t.label}</div>
                <div style={{ fontSize: '14px', opacity: active ? 0.9 : 0.7 }}>{t.desc}</div>
              </button>
            );
          })}
          {/* Services — 4th button. Flips form into service-track mode regardless of partner_subtype.
              For service partners (accountants, lawyers, etc.) auto-flip still works via partner_subtype. */}
          {(() => {
            const SERVICE_COLOR = '#C46B14';
            const active = manualServiceMode;
            return (
              <button
                type="button"
                onClick={() => {
                  setManualServiceMode(true);
                  // Service ops are purchases of services by default
                  setOpType('purchase');
                  setContractId('');
                  setManufacturerId('');
                  setReceivingCompanyId('');
                }}
                style={{
                  padding: '14px 16px',
                  textAlign: 'left',
                  backgroundColor: active ? SERVICE_COLOR : 'var(--paper-sunk)',
                  color: active ? 'var(--paper)' : 'var(--fg-1)',
                  border: `1px solid ${active ? SERVICE_COLOR : 'var(--border-hairline)'}`,
                  borderRadius: 'var(--radius-sm)',
                  cursor: 'pointer',
                }}
              >
                <div style={{ fontWeight: 700, fontSize: '16px', marginBottom: '4px' }}>Services</div>
                <div style={{ fontSize: '14px', opacity: active ? 0.9 : 0.7 }}>Buy a service</div>
              </button>
            );
          })()}
          {/* Bundling — separate form */}
          <button
            type="button"
            onClick={() => router.push('/operations/bundling/new')}
            style={{
              padding: '14px 16px',
              textAlign: 'left',
              backgroundColor: 'var(--paper-sunk)',
              color: 'var(--fg-1)',
              border: '1px solid var(--border-hairline)',
              borderRadius: 'var(--radius-sm)',
              cursor: 'pointer',
            }}
          >
            <div style={{ fontWeight: 700, fontSize: '16px', marginBottom: '4px', color: '#1D4ED8' }}>Bundling</div>
            <div style={{ fontSize: '14px', opacity: 0.7 }}>Pack / unpack SKU</div>
          </button>
        </div>
      </Section>

      {/* Section B: Counterparty — varies by type */}
      {opType === 'sale' && (
        <Section label="Buyer & Contract">
          <div className={isGlobalMode ? 'grid grid-cols-1 md:grid-cols-2 gap-6' : ''}>
            {isGlobalMode && (
              <div>
                <Label>Select buyer *</Label>
                <select
                  value={selectedPartnerSlug}
                  onChange={(e) => {
                    setSelectedPartnerSlug(e.target.value);
                    setContractId('');
                  }}
                  style={selectStyle}
                >
                  <option value="">— Choose a buyer —</option>
                  {allPartners
                    .filter((p) => {
                      // Sale → show buyers only.
                      // Purchase from a non-factory partner → show manufacturers/suppliers.
                      //   (Most purchases use the manufacturer dropdown elsewhere; this
                      //   branch covers the rare case of buying through a trade company.)
                      // Other types fall through and show everyone (back-compat).
                      const kind = (p.kind ?? p.partner_type) as string | null;
                      if (opType === 'sale') {
                        // Buyers, plus marketplaces (Ozon/WB are technically buyers for us)
                        // and 'other' which catches legacy rows without an explicit kind.
                        return kind === 'buyer' || kind === 'other' || kind === null;
                      }
                      if (opType === 'purchase') {
                        return kind === 'manufacturer' || kind === 'supplier' || kind === 'other' || kind === null;
                      }
                      return true;
                    })
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.trade_name} ({p.country ?? '—'})
                      </option>
                    ))}
                </select>
              </div>
            )}
            <div>
              <Label>Select contract *</Label>
              {!selectedPartnerSlug ? (
                <p style={{ fontSize: '14px', color: 'var(--fg-3)' }}>Select a buyer first.</p>
              ) : contracts.length === 0 ? (
                <p style={{ fontSize: '14px', color: 'var(--status-warning)' }}>No active contracts.</p>
              ) : (
                <select value={contractId} onChange={(e) => setContractId(e.target.value)} style={selectStyle}>
                  <option value="">— Choose contract —</option>
                  {contracts.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.contract_no} ({c.entity_abbreviation} · {c.currency})
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>
          {selectedContract && (
            <div className="mt-4 grid grid-cols-1 md:grid-cols-3 gap-3" style={{ fontSize: '14px' }}>
              <div><Label>Entity</Label><div style={{ color: 'var(--fg-1)' }}>{contractEntity}</div></div>
              <div><Label>Currency</Label><div style={{ color: 'var(--fg-1)' }}>{contractCurrency}</div></div>
              <div><Label>Contract</Label><div style={{ color: 'var(--fg-1)' }}>{selectedContract.contract_no}</div></div>
            </div>
          )}
        </Section>
      )}

      {opType === 'purchase' && (
        <Section label="Supplier (Factory)">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div>
              <Label>Manufacturer *</Label>
              <select value={manufacturerId} onChange={(e) => setManufacturerId(e.target.value)} style={selectStyle}>
                <option value="">— Choose factory —</option>
                {manufacturers.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}{m.country ? ` (${m.country})` : ''}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label>Buying company *</Label>
              <select value={ourCompanyId} onChange={(e) => setOurCompanyId(e.target.value)} style={selectStyle}>
                {companies.map((co) => (
                  <option key={co.id} value={co.id}>
                    {co.abbreviation} — {co.legal_name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label>Currency *</Label>
              <select value={currency} onChange={(e) => setCurrency(e.target.value)} style={selectStyle}>
                <option value="CNY">CNY — Chinese Yuan</option>
                <option value="USD">USD — US Dollar</option>
                <option value="EUR">EUR — Euro</option>
                <option value="RUB">RUB — Russian Ruble</option>
              </select>
            </div>
          </div>

          {/* DEI passthrough — visible for DEE/DASEAN/DEC; hidden for DEI itself */}
          {ourCompanyId !== 'dei' && (
            <div
              className="mt-4 p-4"
              style={{
                backgroundColor: 'var(--paper-sunk)',
                border: '1px solid var(--border-hairline)',
                borderRadius: 'var(--radius-sm)',
              }}
            >
              <label
                className="flex items-start gap-3"
                style={{ cursor: ourCompanyId === 'dasean' ? 'not-allowed' : 'pointer' }}
              >
                <input
                  type="checkbox"
                  checked={viaDei}
                  disabled={ourCompanyId === 'dasean'}
                  onChange={(e) => setViaDei(e.target.checked)}
                  style={{ marginTop: '2px', width: '18px', height: '18px', cursor: 'inherit' }}
                />
                <div>
                  <div style={{ fontSize: '14px', fontWeight: 700, color: 'var(--fg-1)' }}>
                    Through DEI
                  </div>
                  <div style={{ fontSize: '14px', color: 'var(--fg-3)', marginTop: '2px' }}>
                    {ourCompanyId === 'dasean'
                      ? 'DASEAN always purchases through DEI for tax efficiency. This option is required.'
                      : 'Generates two document packages: factory → DEI (CI + PL), then DEI → buyer (CI + PL + IS).'}
                  </div>
                </div>
              </label>
            </div>
          )}
        </Section>
      )}

      {/* BANKING ROUTE — auto-resolved from manufacturer group + buyer entity */}
      {opType === 'purchase' && (routeResolution || routeError) && (
        <Section label="Banking Route">
          {routeError && (
            <div style={{
              padding: '12px 14px',
              backgroundColor: 'rgba(199,122,0,0.08)',
              border: '1px solid rgba(199,122,0,0.3)',
              borderRadius: 'var(--radius-sm)',
              fontSize: '14px',
              color: 'var(--status-warning)',
              fontWeight: 600,
            }}>
              ⚠️ {routeError}
            </div>
          )}
          {routeResolution && (
            <div style={{
              padding: '14px 16px',
              backgroundColor: routeResolution.bank_account
                ? 'rgba(46,125,79,0.06)'
                : 'rgba(199,122,0,0.08)',
              border: routeResolution.bank_account
                ? '1px solid rgba(46,125,79,0.25)'
                : '1px solid rgba(199,122,0,0.3)',
              borderRadius: 'var(--radius-sm)',
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '12px' }}>
                <span style={{
                  fontSize: '12px',
                  padding: '2px 9px',
                  backgroundColor: routeResolution.route_type === 'direct_dee' ? 'rgba(46,125,79,0.15)' : 'rgba(229,32,44,0.10)',
                  color: routeResolution.route_type === 'direct_dee' ? 'var(--status-success)' : 'var(--brand-rot)',
                  borderRadius: 'var(--radius-pill)',
                  fontWeight: 700,
                }}>
                  {routeResolution.route_type === 'direct_dee' ? 'DIRECT DEE' : 'VIA INTERMEDIARY'}
                </span>
                <span style={{ fontSize: '14px', color: 'var(--fg-2)', fontWeight: 600 }}>
                  Invoice issuer: <strong style={{ color: 'var(--fg-1)' }}>{routeResolution.issuing_partner_id}</strong>
                </span>
              </div>
              {routeResolution.bank_account ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <div style={{ fontSize: '12px', color: 'var(--fg-3)', marginBottom: '2px' }}>Bank</div>
                    <div style={{ fontSize: '14px', fontWeight: 700 }}>{routeResolution.bank_account.bank_name}</div>
                  </div>
                  <div>
                    <div style={{ fontSize: '12px', color: 'var(--fg-3)', marginBottom: '2px' }}>Account</div>
                    <div style={{ fontSize: '14px', fontWeight: 700, fontFamily: 'monospace' }}>{routeResolution.bank_account.account_number}</div>
                  </div>
                  {routeResolution.bank_account.swift_bic && (
                    <div>
                      <div style={{ fontSize: '12px', color: 'var(--fg-3)', marginBottom: '2px' }}>SWIFT/BIC</div>
                      <div style={{ fontSize: '14px', fontWeight: 700, fontFamily: 'monospace' }}>{routeResolution.bank_account.swift_bic}</div>
                    </div>
                  )}
                  {routeResolution.bank_account.cnaps_code && (
                    <div>
                      <div style={{ fontSize: '12px', color: 'var(--fg-3)', marginBottom: '2px' }}>CNAPS</div>
                      <div style={{ fontSize: '14px', fontWeight: 700, fontFamily: 'monospace' }}>{routeResolution.bank_account.cnaps_code}</div>
                    </div>
                  )}
                  {routeResolution.bank_account.correspondent_bank_name && (
                    <div>
                      <div style={{ fontSize: '12px', color: 'var(--fg-3)', marginBottom: '2px' }}>Correspondent</div>
                      <div style={{ fontSize: '14px', fontWeight: 700 }}>
                        {routeResolution.bank_account.correspondent_bank_name}
                        {routeResolution.bank_account.correspondent_swift && (
                          <span style={{ marginLeft: '6px', fontFamily: 'monospace', color: 'var(--fg-2)' }}>
                            ({routeResolution.bank_account.correspondent_swift})
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div style={{ fontSize: '14px', color: 'var(--status-warning)', fontWeight: 600 }}>
                  {routeResolution.reasoning}
                </div>
              )}
              <div style={{
                marginTop: '12px',
                fontSize: '13px',
                color: 'var(--fg-3)',
                fontStyle: 'italic',
                paddingTop: '10px',
                borderTop: '0.5px solid var(--border-hairline)',
              }}>
                {routeResolution.reasoning}
              </div>
            </div>
          )}
        </Section>
      )}

      {opType === 'transfer' && (
        <Section label="Internal Transfer">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div>
              <Label>From entity *</Label>
              <select value={ourCompanyId} onChange={(e) => setOurCompanyId(e.target.value)} style={selectStyle}>
                {companies.map((co) => (
                  <option key={co.id} value={co.id}>
                    {co.abbreviation} — {co.legal_name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label>To entity *</Label>
              <select value={receivingCompanyId} onChange={(e) => setReceivingCompanyId(e.target.value)} style={selectStyle}>
                <option value="">— Choose receiving entity —</option>
                {companies.filter((co) => co.id !== ourCompanyId).map((co) => (
                  <option key={co.id} value={co.id}>
                    {co.abbreviation} — {co.legal_name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label>Currency *</Label>
              <select value={currency} onChange={(e) => setCurrency(e.target.value)} style={selectStyle}>
                <option value="USD">USD — US Dollar</option>
                <option value="EUR">EUR — Euro</option>
                <option value="CNY">CNY — Chinese Yuan</option>
                <option value="RUB">RUB — Russian Ruble</option>
              </select>
            </div>
          </div>
          <p className="mt-3" style={{ fontSize: '14px', color: 'var(--fg-3)' }}>
            Documents will be issued as a sale invoice from the sending entity to the receiving entity.
          </p>
        </Section>
      )}

      {/* ── Service track section (migration 0034) ─────────────────────
          Shown only when the selected partner has partner_subtype != null.
          Replaces Section C + line items table for service operations. */}
      {isServiceMode && (
        <Section label="Service Details" disabled={false}>
          {/* Global mode + manual service: pick the service provider partner first */}
          {isGlobalMode && (
            <div style={{ marginBottom: '16px' }}>
              <Label>Service provider *</Label>
              <select
                value={selectedPartnerSlug}
                onChange={(e) => setSelectedPartnerSlug(e.target.value)}
                style={selectStyle}
              >
                <option value="">— Choose a partner —</option>
                {allPartners.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.trade_name}{p.partner_subtype ? ` · ${p.partner_subtype}` : ''}{p.country ? ` (${p.country})` : ''}
                  </option>
                ))}
              </select>
            </div>
          )}

          {partner && (
            <div style={{ marginBottom: '12px', padding: '12px 14px', backgroundColor: 'rgba(31,73,125,0.06)', border: '1px solid rgba(31,73,125,0.2)', borderRadius: 'var(--radius-sm)', fontSize: '14px', color: 'var(--fg-1)' }}>
              <strong>{partner.trade_name}</strong>{partner.partner_subtype ? <> is a <strong>{partner.partner_subtype}</strong>.</> : <> — service operation.</>}
              {' '}This will be created on the <strong>service track</strong> — no warehouse,
              no line items, no goods toolbar. Just amount and description.
            </div>
          )}

          <div className="grid grid-cols-2 gap-4">
            <div>
              <Label>Date *</Label>
              <input type="date" value={opDate} onChange={(e) => setOpDate(e.target.value)}
                className="w-full px-3 py-2 text-sm focus:outline-none"
                style={{ backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)', color: 'var(--fg-1)' }} />
            </div>
            <div>
              <Label>Our entity *</Label>
              <select value={ourCompanyId} onChange={(e) => setOurCompanyId(e.target.value)}
                className="w-full px-3 py-2 text-sm focus:outline-none"
                style={{ backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)', color: 'var(--fg-1)' }}>
                {companies.map((co) => (
                  <option key={co.id} value={co.id}>{co.abbreviation ?? co.legal_name}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4 mt-4">
            <div>
              <Label>Total amount *</Label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={serviceAmount || ''}
                onChange={(e) => setServiceAmount(parseFloat(e.target.value) || 0)}
                placeholder="0.00"
                className="w-full px-3 py-2 text-sm focus:outline-none"
                style={{ backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)', color: 'var(--fg-1)' }}
              />
            </div>
            <div>
              <Label>Currency *</Label>
              <select value={currency} onChange={(e) => setCurrency(e.target.value)}
                className="w-full px-3 py-2 text-sm focus:outline-none"
                style={{ backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)', color: 'var(--fg-1)' }}>
                <option value="RUB">RUB</option>
                <option value="USD">USD</option>
                <option value="EUR">EUR</option>
                <option value="AED">AED</option>
                <option value="CNY">CNY</option>
                <option value="VND">VND</option>
                <option value="AMD">AMD</option>
              </select>
            </div>
          </div>

          <div className="mt-4">
            <Label>Service description *</Label>
            <textarea
              value={serviceDescription}
              onChange={(e) => setServiceDescription(e.target.value)}
              placeholder="e.g. UAE VAT audit Q1 2026, freight forwarding Guangzhou → Moscow, trademark renewal IR1550919…"
              rows={3}
              className="w-full px-3 py-2 text-sm focus:outline-none resize-none"
              style={{ backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)', color: 'var(--fg-1)' }}
            />
          </div>

          <div className="mt-4">
            <Label>Notes (optional)</Label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Internal notes, reference numbers, etc."
              className="w-full px-3 py-2 text-sm focus:outline-none"
              style={{ backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)', color: 'var(--fg-1)' }}
            />
          </div>
        </Section>
      )}

      {/* Section C: Operation Details — goods track only.
          Service track skips Operation Details AND Line Items below. */}
      {!isServiceMode && (
      <>
      <Section label="Operation Details" disabled={!isReadyForDetails}>
        <div>
          <Label>Date *</Label>
          <input type="date" value={opDate} onChange={(e) => setOpDate(e.target.value)} disabled={!isReadyForDetails}
            className="w-full px-3 py-2 text-sm focus:outline-none"
            style={{ backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)', color: 'var(--fg-1)' }} />
        </div>
        <div className={`grid ${opType === 'sale' ? 'grid-cols-1' : 'grid-cols-2'} gap-4 mt-4`}>
          <div>
            <Label>Warehouse From *</Label>
            <select value={warehouseFromId} onChange={(e) => setWarehouseFromId(e.target.value)} disabled={!isReadyForDetails}
              style={selectStyle}>
              <option value="">— Choose warehouse —</option>
              {warehousesFrom.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.code} — {w.name}{w.country ? ` (${w.country})` : ''}
                </option>
              ))}
            </select>
            {warehousesFrom.length === 0 && isReadyForDetails && (
              <p className="mt-1" style={{ fontSize: '12px', color: 'var(--fg-3)' }}>
                No warehouses found for this counterparty.
              </p>
            )}
          </div>
          {/* Warehouse To — hidden for Sale (B decision: deliver per incoterms) */}
          {opType !== 'sale' && (
            <div>
              <Label>Warehouse To *</Label>
              <select value={warehouseToId} onChange={(e) => setWarehouseToId(e.target.value)} disabled={!isReadyForDetails}
                style={selectStyle}>
                <option value="">— Choose warehouse —</option>
                {warehousesTo.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.code} — {w.name}{w.country ? ` (${w.country})` : ''}
                  </option>
                ))}
              </select>
              {warehousesTo.length === 0 && isReadyForDetails && (
                <p className="mt-1" style={{ fontSize: '12px', color: 'var(--fg-3)' }}>
                  No warehouses found.
                </p>
              )}
            </div>
          )}
        </div>
      </Section>

      {/* Section 3: Line items — full grid grouped by category */}
      <Section label="Line Items" disabled={!isReadyForDetails}>
        {/* Excel upload toolbar */}
        <div className="mb-4 flex items-center justify-between">
          <div style={{ fontSize: '14px', color: 'var(--fg-3)' }}>
            Type pieces or cartons by hand, or upload an Excel order to auto-fill.
          </div>
          <label
            style={{
              display: 'inline-flex', alignItems: 'center', gap: '6px',
              padding: '8px 14px',
              backgroundColor: importing ? 'var(--paper-sunk)' : 'transparent',
              border: '1px solid var(--brand-rot, #C8102E)',
              borderRadius: 'var(--radius-sm)',
              color: 'var(--brand-rot, #C8102E)',
              fontSize: '14px',
              fontWeight: 600,
              cursor: importing || !isReadyForDetails ? 'not-allowed' : 'pointer',
              opacity: !isReadyForDetails ? 0.5 : 1,
            }}
          >
            {importing ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Parsing...
              </>
            ) : (
              <>+ Upload Excel</>
            )}
            <input
              type="file"
              accept=".xlsx,.xls,.csv"
              onChange={handleExcelUpload}
              disabled={importing || !isReadyForDetails}
              style={{ display: 'none' }}
            />
          </label>
        </div>

        {importError && (
          <div className="mb-4 p-3" style={{
            backgroundColor: 'rgba(229,32,44,0.05)',
            border: '1px solid rgba(229,32,44,0.2)',
            borderRadius: 'var(--radius-sm)',
            color: 'var(--brand-rot)',
            fontSize: '14px',
          }}>
            {importError}
          </div>
        )}

        {unmatched.length > 0 && (
          <div className="mb-4 p-3" style={{
            backgroundColor: 'rgba(212,150,30,0.08)',
            border: '1px solid rgba(212,150,30,0.3)',
            borderRadius: 'var(--radius-sm)',
            fontSize: '14px',
          }}>
            <div style={{ fontWeight: 700, marginBottom: '6px', color: 'var(--fg-1)' }}>
              {unmatched.length} {unmatched.length === 1 ? 'row' : 'rows'} could not be matched:
            </div>
            <ul style={{ paddingLeft: '20px', margin: 0, color: 'var(--fg-2)' }}>
              {unmatched.slice(0, 10).map((u, i) => (
                <li key={i} style={{ marginTop: '2px' }}>
                  <span style={{ fontWeight: 600 }}>{u.text}</span> — {u.reason}
                </li>
              ))}
              {unmatched.length > 10 && (
                <li style={{ marginTop: '4px', color: 'var(--fg-3)', fontStyle: 'italic' }}>
                  ...and {unmatched.length - 10} more
                </li>
              )}
            </ul>
          </div>
        )}

        {(() => {
          // Group available products by category. Empty categories are hidden.
          const order = ['Toothpaste', 'Toothbrush', 'Floss', 'Other'] as const;
          const labelMap: Record<string, string> = {
            Toothpaste: 'Toothpastes',
            Toothbrush: 'Toothbrushes',
            Floss: 'Floss',
            Other: 'Other',
          };
          // Show "In stock" column only for sale/transfer (where outgoing
          // warehouse stock matters) AND when a warehouse is selected.
          const showStockColumn = Boolean(warehouseFromId) && opType !== 'purchase';
          const groups = order
            .map((cat) => ({
              cat,
              label: labelMap[cat] ?? cat,
              items: availableProducts.filter((p) => p.category === cat),
            }))
            .filter((g) => g.items.length > 0);

          return (
            <div className="space-y-2">
              {groups.map((g) => {
                const filledInGroup = g.items.filter((p) => (entries[p.id]?.pieces ?? 0) > 0).length;
                const groupSubtotal = g.items.reduce((s, p) => {
                  const e = entries[p.id];
                  if (!e || e.pieces <= 0) return s;
                  return s + e.pieces * e.unit_price;
                }, 0);
                // Auto-expand if any item in this group has pieces filled
                const isOpen = openCategories[g.cat] ?? (filledInGroup > 0);

                return (
                  <div key={g.cat} style={{ border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)' }}>
                    <button
                      type="button"
                      onClick={() => setOpenCategories((prev) => ({ ...prev, [g.cat]: !isOpen }))}
                      disabled={!isReadyForDetails}
                      className="w-full px-4 py-3 flex items-center justify-between text-left"
                      style={{
                        backgroundColor: 'var(--paper-sunk)',
                        border: 'none',
                        cursor: 'pointer',
                        fontSize: '14px',
                        fontWeight: 600,
                        color: 'var(--fg-1)',
                        opacity: !isReadyForDetails ? 0.5 : 1,
                      }}
                    >
                      <span className="inline-flex items-center gap-2">
                        <span style={{ width: '10px', display: 'inline-block', color: 'var(--fg-3)' }}>{isOpen ? '▼' : '▶'}</span>
                        {g.label}
                        <span style={{ color: 'var(--fg-3)', fontWeight: 400, marginLeft: '8px' }}>
                          ({filledInGroup} of {g.items.length})
                        </span>
                      </span>
                      <span style={{ color: 'var(--fg-3)', fontWeight: 400, fontVariantNumeric: 'tabular-nums' }}>
                        {groupSubtotal > 0
                          ? `${formatMoney(groupSubtotal, effectiveCurrency)} ${effectiveCurrency}`
                          : '—'}
                      </span>
                    </button>

                    {isOpen && (
                      <table className="w-full text-sm" style={{ borderCollapse: 'collapse', borderTop: '1px solid var(--border-hairline)' }}>
                        <thead>
                          <tr style={{ borderBottom: '1px solid var(--border-hairline)', backgroundColor: 'var(--paper-sunk)' }}>
                            <Th>SKU</Th>
                            <Th>Name</Th>
                            {showStockColumn && <Th>In stock</Th>}
                            <th style={{ textAlign: 'left', fontSize: '12px', fontWeight: 600, color: '#6B4A1F', textTransform: 'uppercase', letterSpacing: '0', padding: '8px 12px', backgroundColor: '#F5EBDC', borderLeft: '1px solid #E8D7B5', borderRight: '1px solid #E8D7B5' }}>
                              {opType === 'sale' && partner?.order_quant_mode === 'inner_box' ? 'Inner boxes' : 'Cartons'}
                            </th>
                            <Th>Pieces</Th>
                            <Th>Price ({effectiveCurrency || '—'})</Th>
                            <Th>Total</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {g.items.map((p) => {
                            const e = entries[p.id] ?? { pieces: 0, unit_price: 0 };
                            const useInnerBox = opType === 'sale' && partner?.order_quant_mode === 'inner_box';
                            const ctnQty = useInnerBox
                              ? ((p.pieces_per_case && p.pieces_per_case > 0) ? p.pieces_per_case : (p.ctn_qty ?? 0))
                              : (p.ctn_qty ?? 0);
                            const cartonsDisplay = ctnQty > 0 && e.pieces > 0
                              ? Math.round((e.pieces / ctnQty) * 100) / 100
                              : 0;
                            const lineTotal = e.pieces > 0 && e.unit_price > 0
                              ? Math.round(e.pieces * e.unit_price * 100) / 100
                              : 0;
                            const presetPrice = opType === 'sale'
                              ? salePrices[p.id.toUpperCase()]
                              : opType === 'purchase'
                                ? purchasePrices[p.id.toUpperCase()]
                                : undefined;
                            const noPrice = e.unit_price <= 0 && !presetPrice;
                            const rowMissingPrice = e.pieces > 0 && e.unit_price <= 0;

                            return (
                              <tr key={p.id} style={{ borderBottom: '1px solid var(--border-hairline)', backgroundColor: rowMissingPrice ? 'rgba(226,75,74,0.10)' : undefined }}>
                                <td className="px-3 py-2" style={{ fontSize: '14px', fontWeight: 700, color: 'var(--fg-1)' }}>
                                  {p.id.toUpperCase()}
                                </td>
                                <td className="px-3 py-2" style={{ fontSize: '14px', color: 'var(--fg-2)' }}>
                                  {p.product_name}
                                </td>
                                {showStockColumn && (() => {
                                  const onHand = stockMap[p.id] ?? 0;
                                  const isLow = onHand <= 0;
                                  return (
                                    <td className="px-3 py-2" style={{
                                      fontSize: '14px',
                                      fontWeight: 700,
                                      fontStyle: 'italic',
                                      fontVariantNumeric: 'tabular-nums',
                                      color: isLow ? 'var(--brand-rot)' : 'var(--fg-1)',
                                    }}>
                                      {onHand.toLocaleString('en-US')}
                                    </td>
                                  );
                                })()}
                                <td className="px-3 py-2" style={{ backgroundColor: '#FAF3E5', borderLeft: '1px solid #E8D7B5', borderRight: '1px solid #E8D7B5' }}>
                                  {ctnQty > 0 ? (
                                    <input
                                      type="text"
                                      inputMode="decimal"
                                      data-grid-col="cartons"
                                      onKeyDown={handleGridKeyDown}
                                      value={decimalDrafts[`cartons:${p.id}`] ?? (cartonsDisplay || '')}
                                      onBlur={() => setDecimalDraft(`cartons:${p.id}`, null)}
                                      onChange={(ev) => {
                                        const raw = ev.target.value.replace(',', '.').trim();
                                        if (!/^\d*\.?\d*$/.test(raw)) return;
                                        setDecimalDraft(`cartons:${p.id}`, raw);
                                        if (raw === '' || raw === '.') { updateEntry(p.id, { pieces: 0 }); return; }
                                        const c = parseFloat(raw);
                                        if (isNaN(c) || c < 0) return;
                                        const newPieces = Math.round(c * ctnQty);
                                        updateEntry(p.id, { pieces: newPieces });
                                        if (newPieces > 0) ensurePriceFor(p.id);
                                      }}
                                      disabled={!isReadyForDetails}
                                      placeholder=""
                                      className="w-24 px-2 py-1 text-sm focus:outline-none text-right"
                                      style={{ backgroundColor: '#FFF8EA', border: '1px solid #C9B584', borderRadius: 'var(--radius-xs)', fontWeight: 700 }}
                                    />
                                  ) : (
                                    <span style={{ fontSize: '14px', color: 'var(--fg-3)' }}>—</span>
                                  )}
                                </td>
                                <td className="px-3 py-2">
                                  <input
                                    type="number"
                                    data-grid-col="pieces"
                                    onKeyDown={handleGridKeyDown}
                                    value={e.pieces || ''}
                                    onChange={(ev) => {
                                      const v = parseInt(ev.target.value) || 0;
                                      updateEntry(p.id, { pieces: v });
                                      if (v > 0) ensurePriceFor(p.id);
                                    }}
                                    disabled={!isReadyForDetails}
                                    min={0}
                                    step={useInnerBox && ctnQty > 0 ? ctnQty : 1}
                                    placeholder=""
                                    className="w-24 px-2 py-1 text-sm focus:outline-none text-right"
                                    style={{ backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-xs)', fontWeight: 700 }}
                                  />
                                </td>
                                <td className="px-3 py-2">
                                  <input
                                    type="text"
                                    inputMode="decimal"
                                    data-grid-col="price"
                                    onKeyDown={handleGridKeyDown}
                                    value={decimalDrafts[`price:${p.id}`] ?? (e.unit_price || '')}
                                    onBlur={() => setDecimalDraft(`price:${p.id}`, null)}
                                    onChange={(ev) => {
                                      const raw = ev.target.value.replace(',', '.').trim();
                                      if (!/^\d*\.?\d*$/.test(raw)) return;
                                      setDecimalDraft(`price:${p.id}`, raw);
                                      if (raw === '' || raw === '.') { updateEntry(p.id, { unit_price: 0 }); return; }
                                      const v = parseFloat(raw);
                                      if (isNaN(v) || v < 0) return;
                                      updateEntry(p.id, { unit_price: v });
                                    }}
                                    disabled={!isReadyForDetails}
                                    placeholder={presetPrice !== undefined ? presetPrice.toFixed(2) : (noPrice ? 'no price set' : '0.00')}
                                    className="w-28 px-2 py-1 text-sm focus:outline-none text-right"
                                    style={{
                                      backgroundColor: rowMissingPrice ? 'rgba(226,75,74,0.08)' : 'var(--paper-sunk)',
                                      border: rowMissingPrice ? '1px solid var(--brand-rot)' : '1px solid var(--border-hairline)',
                                      borderRadius: 'var(--radius-xs)',
                                      color: rowMissingPrice ? 'var(--brand-rot)' : (noPrice ? 'var(--fg-3)' : 'var(--fg-1)'),
                                      fontWeight: 700,
                                    }}
                                  />
                                </td>
                                <td className="px-3 py-2 text-right" style={{ fontSize: '14px', color: rowMissingPrice ? 'var(--brand-rot)' : (lineTotal > 0 ? 'var(--fg-1)' : 'var(--fg-3)'), fontVariantNumeric: 'tabular-nums', fontWeight: 700 }}>
                                  {rowMissingPrice
                                    ? '⚠ excluded'
                                    : (lineTotal > 0
                                      ? `${formatMoney(lineTotal, effectiveCurrency)} ${effectiveCurrency}`
                                      : '0.00')}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                  </div>
                );
              })}
            </div>
          );
        })()}

        {hasMissingPrice && (
          <div className="mt-4" style={{ padding: '10px 14px', backgroundColor: 'rgba(226,75,74,0.10)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--brand-rot)' }}>
            <div style={{ fontSize: '13px', color: 'var(--brand-rot)', fontWeight: 700 }}>
              {missingPriceLines.length === 1 ? '1 line has quantity but no price' : `${missingPriceLines.length} lines have quantity but no price`} — excluded from the total.
            </div>
            <div style={{ fontSize: '13px', color: 'var(--brand-rot)', marginTop: '2px' }}>
              {missingPriceLines.map((l) => `${l.id}${l.name ? ' ' + l.name : ''}`).join(', ')}. Set a price or remove the line.
            </div>
          </div>
        )}

        {/* Discount + Total */}
        <div className="mt-6 pt-4" style={{ borderTop: '1px solid var(--border-hairline)' }}>
          <div className="flex items-center justify-between gap-4">
            <div>
              <Label>Overall discount %</Label>
              <input type="number" value={overallDiscountPct || ''} onChange={(e) => setOverallDiscountPct(parseFloat(e.target.value) || 0)} disabled={!isReadyForDetails} min={0} max={100} step={0.1}
                className="w-24 px-2 py-1 text-sm focus:outline-none text-right"
                style={{ backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-xs)' }} />
            </div>
            <div className="text-right">
              <div style={{ fontSize: 'var(--fs-caption)', color: 'var(--fg-3)' }}>Subtotal: {formatMoney(subtotal, effectiveCurrency)} {effectiveCurrency}{hasMissingPrice && (<span style={{ color: 'var(--brand-rot)' }}> ({missingPriceLines.length} line{missingPriceLines.length === 1 ? '' : 's'} excluded)</span>)}</div>
              <div className="mt-1 dx-num" style={{ fontSize: 'clamp(18px, 5vw, 24px)', fontWeight: 700, lineHeight: 1.05, color: 'var(--fg-1)' }}>
                {formatMoney(grandTotal, effectiveCurrency)} {effectiveCurrency}
              </div>
            </div>
          </div>
        </div>
      </Section>

      {opType === 'purchase' && (
        <Section label="GTD (Customs Declaration)" disabled={!isReadyForDetails}>
          <input
            type="text"
            value={gtdNumber}
            onChange={(e) => setGtdNumber(e.target.value)}
            disabled={!isReadyForDetails}
            placeholder="e.g. 10228010/130526/5149029"
            className="w-full px-3 py-2 text-sm focus:outline-none"
            style={{ backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)', color: 'var(--fg-1)', fontWeight: 700 }}
          />
          <p style={{ fontSize: '12px', color: 'var(--fg-3)', marginTop: '6px' }}>
            Optional. A GTD number only exists after the goods clear Russian customs — add it (and the PDF) on the operation page once you have it.
          </p>
        </Section>
      )}

      <Section label="Notes" disabled={!isReadyForDetails}>
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          disabled={!isReadyForDetails}
          rows={3}
          placeholder="Optional"
          className="w-full px-3 py-2 text-sm focus:outline-none"
          style={{ backgroundColor: 'var(--paper-sunk)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-sm)', color: 'var(--fg-1)' }}
        />
      </Section>

      {error && (
        <div className="p-3 text-sm" style={{ backgroundColor: 'rgba(229,32,44,0.05)', border: '1px solid rgba(229,32,44,0.2)', color: 'var(--brand-rot)', borderRadius: 'var(--radius-sm)' }}>
          {error}
        </div>
      )}

      </>
      )}

      <div className="flex gap-3">
        <button onClick={() => router.back()}
          className="px-4 py-2"
          style={{ border: '1px solid var(--border-hairline)', backgroundColor: 'transparent', borderRadius: 'var(--radius-sm)', fontSize: 'var(--fs-body-sm)', color: 'var(--fg-1)' }}>
          Cancel
        </button>
        <button onClick={handleSubmit} disabled={!canSubmit || submitting}
          className="px-4 py-2 inline-flex items-center gap-2"
          style={{
            backgroundColor: 'var(--brand-rot)', color: 'var(--paper)',
            borderRadius: 'var(--radius-sm)', fontSize: 'var(--fs-body-sm)', fontWeight: 600,
            opacity: (!canSubmit || submitting) ? 0.5 : 1,
            cursor: (!canSubmit || submitting) ? 'not-allowed' : 'pointer',
          }}>
          {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
          Create Draft
        </button>
      </div>
    </div>
  );
}

function Section({ label, children, disabled = false }: { label: string; children: React.ReactNode; disabled?: boolean }) {
  return (
    <div className="bg-card p-5" style={{ border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-md)', opacity: disabled ? 0.5 : 1 }}>
      <h2 style={{
        fontFamily: 'var(--font-accent-jakarta)',
        fontSize: '24px',
        fontWeight: 800,
        
        textTransform: 'uppercase',
        color: 'var(--fg-1)',
        lineHeight: 1,
        marginBottom: '20px',
      }}>
        {label}
      </h2>
      {children}
    </div>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <label className="block mb-1" style={{ fontSize: '14px', color: 'var(--fg-3)' }}>
      {children}
    </label>
  );
}

function Th({ children }: { children?: React.ReactNode }) {
  return (
    <th className="text-left px-3 py-2" style={{ fontSize: '14px', color: 'var(--fg-3)', backgroundColor: 'var(--paper-sunk)' }}>
      {children}
    </th>
  );
}
