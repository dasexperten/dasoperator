'use client';

import { useEffect, useState } from 'react';
import { apiGet } from '@/lib/api';

type Marketplace = 'shopee' | 'lazada';
type Order = {
  order_id: string;
  created_at: number | null;
  status: string | null;
  total_amount: number | null;
  currency: string;
};
type Report = {
  shop: { shop_id: string; shop_name: string } | null;
  count: number;
  last_imported: number | null;
  orders: Order[];
  page: number;
  pages: number;
};

const formatTime = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString('en-GB', { timeZone: 'Asia/Ho_Chi_Minh' });
const amount = new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' });

export function VietnamShopOrders({ marketplace }: { marketplace: Marketplace }) {
  const title = marketplace === 'shopee' ? 'Shopee Vietnam' : 'Lazada Vietnam';
  const [page, setPage] = useState(1);
  const [report, setReport] = useState<Report | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setReport(null);
    setFailed(false);
    apiGet<Report>(`/api/integrations/vn-marketplaces/${marketplace}/orders?page=${page}`)
      .then(({ success, result }) => {
        if (!active) return;
        if (success && result) setReport(result);
        else setFailed(true);
      }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [marketplace, page]);

  return <section className="space-y-4">
    <h2 className="text-xl font-semibold">{title}</h2>
    {failed ? <p role="alert">Could not load the order history.</p>
      : !report ? <p>Loading orders…</p>
      : !report.shop ? <p>Waiting for a verified shop.</p>
      : <div className="space-y-3 rounded-md border bg-card p-5">
        <h3 className="font-semibold">{report.shop.shop_name} · {report.shop.shop_id}</h3>
        <p>{report.count.toLocaleString()} imported orders{report.last_imported != null &&
          <> · Last import {formatTime(report.last_imported)} (Vietnam time)</>}</p>
        {report.orders.length > 0 && <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead><tr>{['Order ID', 'Created (Vietnam time)', 'Status', 'Order total'].map(label =>
              <th key={label} scope="col" className="py-2 pr-4">{label}</th>)}</tr></thead>
            <tbody>{report.orders.map(order => <tr key={order.order_id} className="border-t">
              <td className="py-2 pr-4">{order.order_id}</td>
              <td>{order.created_at == null ? '—' : formatTime(order.created_at)}</td>
              <td>{order.status ?? '—'}</td>
              <td>{order.total_amount == null ? '—' : amount.format(order.total_amount)}</td>
            </tr>)}</tbody>
          </table>
        </div>}
        {report.pages > 1 && <nav aria-label="Order history pages" className="flex items-center gap-4">
          <button type="button" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
          <span>Page {page} of {report.pages}</span>
          <button type="button" disabled={page === report.pages} onClick={() => setPage(page + 1)}>Next</button>
        </nav>}
      </div>}
  </section>;
}
