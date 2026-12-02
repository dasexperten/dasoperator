'use client';

// Shopee Vietnam Data Center, Product Overview, per closed day (Vietnam time).
// Written daily by Tet's seat; the ERP only reads it.
import { useEffect, useState } from 'react';
import { apiGet } from '@/lib/api';

type TopProduct = { id: string; name: string; visitors: number; share: number };
type Row = {
  day: string;
  product_visitors: number | null; page_views: number | null; items_visited: number | null;
  bounce_visitors: number | null; bounce_rate: number | null; search_clicks: number | null; likes: number | null;
  atc_visitors: number | null; atc_units: number | null; atc_rate: number | null;
  placed_orders: number | null; placed_buyers: number | null; placed_units: number | null; placed_items: number | null;
  placed_sales_vnd: number | null; placed_rate: number | null;
  confirmed_buyers: number | null; confirmed_units: number | null; confirmed_items: number | null; confirmed_sales_vnd: number | null;
  paid_orders: number | null; paid_buyers: number | null; paid_units: number | null; paid_items: number | null;
  paid_sales_vnd: number | null; paid_rate: number | null;
  top_products: TopProduct[];
  updated_at: string;
};
type Report = { table_exists: boolean; rows: Row[] };

const num = (n: number | null | undefined) => (n == null ? '—' : n.toLocaleString('ru-RU'));
const pct = (n: number | null | undefined) => (n == null ? '—' : `${(n * 100).toFixed(2).replace('.', ',')}%`);
const vnd = (n: number | null | undefined) => (n == null ? '—' : `₫${n.toLocaleString('ru-RU')}`);

const GROUPS: Array<{ title: string; cells: Array<[string, keyof Row, (n: number | null) => string]> }> = [
  { title: 'Visit', cells: [
    ['Product visitors', 'product_visitors', num], ['Product page views', 'page_views', num],
    ['Items visited', 'items_visited', num], ['Bounce visitors', 'bounce_visitors', num],
    ['Bounce rate', 'bounce_rate', pct], ['Search clicks', 'search_clicks', num], ['Likes', 'likes', num],
  ] },
  { title: 'Add to cart', cells: [
    ['Visitors', 'atc_visitors', num], ['Units', 'atc_units', num], ['Conversion rate', 'atc_rate', pct],
  ] },
  { title: 'Placed order', cells: [
    ['Orders', 'placed_orders', num], ['Buyers', 'placed_buyers', num], ['Units', 'placed_units', num],
    ['Items placed', 'placed_items', num], ['Sales', 'placed_sales_vnd', vnd], ['Visitor → buyer', 'placed_rate', pct],
  ] },
  { title: 'Confirmed order', cells: [
    ['Buyers', 'confirmed_buyers', num], ['Units', 'confirmed_units', num],
    ['Items', 'confirmed_items', num], ['Sales', 'confirmed_sales_vnd', vnd],
  ] },
  { title: 'Paid order', cells: [
    ['Orders', 'paid_orders', num], ['Buyers', 'paid_buyers', num], ['Units', 'paid_units', num],
    ['Items', 'paid_items', num], ['Sales', 'paid_sales_vnd', vnd], ['Visitor → buyer', 'paid_rate', pct],
  ] },
];

function delta(cur: unknown, prev: unknown): string | null {
  if (typeof cur !== 'number' || typeof prev !== 'number' || prev === 0) return null;
  const d = ((cur - prev) / prev) * 100;
  return `${d >= 0 ? '▲' : '▼'} ${Math.abs(d).toFixed(1).replace('.', ',')}%`;
}

export function ShopeeDatacenter() {
  const [report, setReport] = useState<Report | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    apiGet<Report>('/api/marketplaces/shopee/datacenter?days=30')
      .then(({ success, result }) => {
        if (!active) return;
        if (success && result) setReport(result); else setFailed(true);
      }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, []);

  if (failed) return <p role="alert">Could not load Shopee Data Center figures.</p>;
  if (!report) return <p>Loading Shopee Data Center…</p>;
  if (!report.table_exists || report.rows.length === 0) {
    return <section className="rounded-md border bg-card p-5"><h3 className="font-semibold">Product overview · Shopee Data Center</h3>
      <p>No day collected yet. Tet&apos;s seat collects the closed day every morning.</p></section>;
  }
  const [last, prev] = report.rows;
  return <section className="space-y-4">
    <div className="rounded-md border bg-card p-5 space-y-4">
      <h3 className="font-semibold">Product overview · {last.day} (Vietnam time) · Shopee Data Center</h3>
      {GROUPS.map((g) => <div key={g.title}>
        <h4 className="text-sm font-semibold" style={{ marginBottom: 6 }}>{g.title}</h4>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 12 }}>
          {g.cells.map(([label, key, fmt]) => {
            const d = prev ? delta(last[key], prev[key]) : null;
            return <div key={label} className="rounded-md border p-3">
              <div className="text-xs" style={{ color: 'var(--fg-3)' }}>{label}</div>
              <div className="text-lg font-semibold">{fmt(last[key] as number | null)}</div>
              {d && <div className="text-xs" style={{ color: 'var(--fg-3)' }}>{d} vs {prev.day}</div>}
            </div>;
          })}
        </div>
      </div>)}
      {last.top_products.length > 0 && <div>
        <h4 className="text-sm font-semibold" style={{ marginBottom: 6 }}>Products by visitors · {last.day}</h4>
        <table className="w-full text-left text-sm">
          <thead><tr><th className="py-2 pr-4">Product</th><th className="py-2 pr-4">Visitors</th><th className="py-2 pr-4">Share</th></tr></thead>
          <tbody>{last.top_products.map((p) => <tr key={p.id} className="border-t">
            <td className="py-2 pr-4">{p.name}</td><td>{num(p.visitors)}</td><td>{pct(p.share)}</td>
          </tr>)}</tbody>
        </table>
      </div>}
    </div>
    <div className="rounded-md border bg-card p-5 overflow-x-auto">
      <h3 className="font-semibold">Daily · last {report.rows.length} days</h3>
      <table className="w-full text-left text-sm">
        <thead><tr>{['Day', 'Visitors', 'Page views', 'Bounce', 'Add to cart', 'ATC rate', 'Placed orders', 'Placed sales', 'Paid orders', 'Paid sales', 'Visitor → paid']
          .map((h) => <th key={h} scope="col" className="py-2 pr-4">{h}</th>)}</tr></thead>
        <tbody>{report.rows.map((r) => <tr key={r.day} className="border-t">
          <td className="py-2 pr-4">{r.day}</td><td>{num(r.product_visitors)}</td><td>{num(r.page_views)}</td>
          <td>{pct(r.bounce_rate)}</td><td>{num(r.atc_visitors)}</td><td>{pct(r.atc_rate)}</td>
          <td>{num(r.placed_orders)}</td><td>{vnd(r.placed_sales_vnd)}</td>
          <td>{num(r.paid_orders)}</td><td>{vnd(r.paid_sales_vnd)}</td><td>{pct(r.paid_rate)}</td>
        </tr>)}</tbody>
      </table>
      <p className="text-xs" style={{ color: 'var(--fg-3)', marginTop: 8 }}>Collected {last.updated_at} UTC from Shopee Seller Centre, Business Insights, Product Overview.</p>
    </div>
  </section>;
}
