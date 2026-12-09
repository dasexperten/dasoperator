import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const built = await build({
  entryPoints: ['api/src/lib/email-finance-feeds.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
});
const { classifyFinanceFeedEmail } = await import(
  `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('classifies Detmir agent report (temp@detmir.ru)', () => {
  const res = classifyFinanceFeedEmail(
    '<temp@detmir.ru>',
    'Отчет агента ООО "ДМ" за период c 01.11.2026 по 30.11.2026 для принципала "ООО "Дас Экспертен Евразия""',
    'Направляем для информации приложения к Отчету Агента.',
    '2026-12-08T17:50:14.000Z',
  );
  assert.ok(res);
  assert.equal(res.sourceKey, 'detmir_agent_report');
  assert.equal(res.entityCode, 'DEE');
  assert.equal(res.currency, 'RUB');
  assert.equal(res.periodKey, '2026-11');
});

test('classifies Detmir document debt (bonus@detmir.ru)', () => {
  const res = classifyFinanceFeedEmail(
    '<Bonus@detmir.ru>',
    'ДОЛГИ по документам ООО «ДМ» и ООО "Дас Экспертен Евразия" по документам МП',
    'на 09.12.2026 сформировалась задолженность по документам на премию/маркетинг',
    '2026-12-09T06:15:31.000Z',
  );
  assert.ok(res);
  assert.equal(res.sourceKey, 'detmir_doc_debt');
  assert.equal(res.entityCode, 'DEE');
  assert.equal(res.periodKey, '2026-12-09');
});

test('classifies Wio Business VAT statement (vat@wio.io)', () => {
  const res = classifyFinanceFeedEmail(
    'Wio <vat@wio.io>',
    'Your Wio Business VAT statement is here',
    'Your Wio Business monthly VAT statement for November 2026 is attached.',
    '2026-12-09T08:54:36.000Z',
  );
  assert.ok(res);
  assert.equal(res.sourceKey, 'wio_vat_statement');
  assert.equal(res.entityCode, 'DEI');
  assert.equal(res.currency, 'AED');
  assert.equal(res.periodKey, '2026-11');
});

test('classifies Lazada VN e-invoice and rejects Lazada promo mail', () => {
  const einv = classifyFinanceFeedEmail(
    'Lazada E-Invoice <noreply@support.lazada.vn>',
    '[Lazada VN] Hoá đơn điện tử 1K26TSE 1709216',
    'THƯ XÁC NHẬN GIAO DỊCH HÓA ĐƠN ĐIỆN TỬ',
    '2026-12-07T03:56:48.000Z',
  );
  assert.ok(einv);
  assert.equal(einv.sourceKey, 'lazada_vn_einvoice');
  assert.equal(einv.entityCode, 'DEASEAN');
  assert.equal(einv.currency, 'VND');
  assert.equal(einv.docNumber, '1K26TSE 1709216');

  const promo = classifyFinanceFeedEmail(
    'Lazada <noreply@support.lazada.vn>',
    'Thư Mời Đặc Biệt Tham Gia Chương Trình',
    'Ưu đãi mới dành cho nhà bán hàng',
    '2026-12-07T00:00:00.000Z',
  );
  assert.equal(promo, null);
});

test('classifies Adtima (Zalo Ads) e-invoice and SPX Express return act', () => {
  const adtima = classifyFinanceFeedEmail(
    'einvoice@adtima.vn',
    'Hóa đơn điện tử số 106635 ngày 05/12/2026 được gửi từ CÔNG TY CỔ PHẦN ADTIMA - MST: 0316928193',
    'Tổng tiền: 1500000 VND',
    '2026-12-05T19:18:11.000Z',
  );
  assert.ok(adtima);
  assert.equal(adtima.sourceKey, 'adtima_vn_einvoice');
  assert.equal(adtima.entityCode, 'DEASEAN');
  assert.equal(adtima.docNumber, '106635');
  assert.equal(adtima.periodKey, '2026-12-05');
  assert.equal(adtima.amount, 1500000);

  const spx = classifyFinanceFeedEmail(
    'info@mail.spxexpress.com',
    '1719756557 | DasExpertenVN | SPX Express Biên bản trả hàng | AT20261205AA43F | 05-12-2026',
    'Đính kèm là danh sách đơn hàng đã được trả thành công',
    '2026-12-05T12:00:00.000Z',
  );
  assert.ok(spx);
  assert.equal(spx.sourceKey, 'spx_vn_return_act');
  assert.equal(spx.entityCode, 'DEASEAN');
  assert.equal(spx.docNumber, 'AT20261205AA43F');
  assert.equal(spx.periodKey, '2026-12-05');
});

test('classifies Anthropic, Stripe, Canva, Meta Ads, and Hetzner OPEX receipts', () => {
  const ant = classifyFinanceFeedEmail(
    '"Anthropic, PBC" <invoice+statements@mail.anthropic.com>',
    'Your receipt from Anthropic, PBC #2464-8552-9958',
    'Receipt from Anthropic, PBC $24.05 Paid on December 9, 2026',
    '2026-12-09T12:03:44.000Z',
  );
  assert.ok(ant);
  assert.equal(ant.sourceKey, 'saas_anthropic_receipt');
  assert.equal(ant.amount, 24.05);
  assert.equal(ant.currency, 'USD');
  assert.equal(ant.docNumber, '2464-8552-9958');

  const stripe = classifyFinanceFeedEmail(
    '"HeyGen Technology Inc." <invoice+statements+acct_1LNh3DDIvHNr5wfC@stripe.com>',
    'Your receipt from HeyGen Technology Inc. #2455-1435',
    'Receipt from HeyGen Technology Inc. $15.00 Paid on December 9, 2026',
    '2026-12-09T06:35:07.000Z',
  );
  assert.ok(stripe);
  assert.equal(stripe.sourceKey, 'saas_stripe_receipt');
  assert.equal(stripe.amount, 15);
  assert.equal(stripe.docNumber, '2455-1435');

  const canva = classifyFinanceFeedEmail(
    'Canva <no-reply@account.canva.com>',
    'Your Canva invoice',
    'Invoice 05090-22391887\nTotal US$15.00',
    '2026-12-09T10:05:34.000Z',
  );
  assert.ok(canva);
  assert.equal(canva.sourceKey, 'saas_canva_invoice');
  assert.equal(canva.amount, 15);
  assert.equal(canva.currency, 'USD');
  assert.equal(canva.docNumber, '05090-22391887');

  const meta = classifyFinanceFeedEmail(
    'Meta for Business <noreply@business-updates.facebook.com>',
    'Квитанция об оплате продукта "реклама" на Meta (Идентификатор аккаунта: 276744413)',
    'Сумма платежа: $50.00',
    '2026-12-08T10:00:00.000Z',
  );
  assert.ok(meta);
  assert.equal(meta.sourceKey, 'ads_meta_receipt');
  assert.equal(meta.amount, 50);

  const hetzner = classifyFinanceFeedEmail(
    'Noreply Billing - Hetzner <noreply.billing@hetzner.com>',
    'Hetzner Online GmbH - Invoice 082001363891 (K0514474826)',
    'Total amount: €14.90',
    '2026-12-07T08:00:00.000Z',
  );
  assert.ok(hetzner);
  assert.equal(hetzner.sourceKey, 'saas_vendor_invoice');
  assert.equal(hetzner.amount, 14.9);
  assert.equal(hetzner.currency, 'EUR');
  assert.equal(hetzner.docNumber, '082001363891');

  const ghWarn = classifyFinanceFeedEmail(
    'GitHub <noreply@github.com>',
    '[GitHub] You have used 90% of the Actions minutes included for the dasexperten account',
    'Upgrade your plan.',
    '2026-12-07T00:00:00.000Z',
  );
  assert.equal(ghWarn, null);
});
