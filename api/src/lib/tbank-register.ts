// =============================================================================
// T-Bank (T-Kassa) daily acquiring register ingestion (oplata@tbank.ru)
// -----------------------------------------------------------------------------
// Parses Windows-1251 semicolon-delimited CSVs ("Реестр платежей за DD.MM.YYYY"),
// persists daily summary + per-order fee rows (without customer PII or card
// numbers), reconciles against incoming T-Bank transfers in bank_transactions,
// and links to the monthly TBANK-YYYYMM operation owned by tbank-site-sale.ts.
// =============================================================================

import type { Env } from '../types';

const TBANK_PARTNER_ID = 'tbank';
const TBANK_INN = '7710140679';
const BANK_MATCH_TOLERANCE = 0.01;
const BANK_MATCH_WINDOW_SEC = 7 * 86400;

export interface TbankRegisterRow {
  orderNumber: string;
  paymentId: string | null;
  rrn: string | null;
  paymentSystem: string | null;
  opType: string;
  opDate: string | null;       // YYYY-MM-DD
  transferDate: string | null; // YYYY-MM-DD
  grossAmount: number;
  bankCommission: number;
  fiscalCommission: number;
  netAmount: number;
}

export interface ParsedTbankRegister {
  reportDate: string;          // YYYY-MM-DD
  transferDate: string | null; // YYYY-MM-DD
  monthKey: string;            // YYYY-MM
  orderCount: number;
  refundCount: number;
  grossAmount: number;
  bankCommission: number;
  fiscalCommission: number;
  totalCommission: number;
  netPayout: number;
  rows: TbankRegisterRow[];
}

export interface TbankRegisterIngestResult {
  registerId: string;
  reportDate: string;
  monthKey: string;
  orderCount: number;
  refundCount: number;
  grossAmount: number;
  bankCommission: number;
  fiscalCommission: number;
  totalCommission: number;
  netPayout: number;
  operationId: string | null;
  operationReference: string | null;
  matchedBankTxId: string | null;
}

export interface TbankBackfillResult {
  threads_found: number;
  reports_found: number;
  registers_ingested: number;
  bank_txs_matched: number;
  details: Array<{
    reportDate: string;
    orders: number;
    refunds: number;
    gross: number;
    commission: number;
    net: number;
    matchedBankTxId: string | null;
  }>;
  sample_thread?: unknown;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Decode CSV bytes as UTF-8 when valid, falling back to Windows-1251. */
export function decodeCsvBytes(buf: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(buf);
  } catch {
    return new TextDecoder('windows-1251', { fatal: false, ignoreBOM: false }).decode(buf);
  }
}

function parseRuNumber(raw: string | undefined): number {
  if (!raw) return 0;
  const cleaned = raw.replace(/\u00A0/g, '').replace(/\s/g, '').replace(',', '.').trim();
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function parseRuDateToIso(raw: string | undefined): string | null {
  const s = (raw || '').trim();
  const m = s.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return null;
}

function deriveReportDate(filename: string, metadataDate: string | null, firstOpDate: string | null): string {
  const isoMatch = (filename || '').match(/(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  const compactMatch = (filename || '').match(/(\d{4})(\d{2})(\d{2})\.csv$/i);
  if (compactMatch) return `${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}`;
  if (metadataDate) return metadataDate;
  if (firstOpDate) return firstOpDate;
  return new Date().toISOString().slice(0, 10);
}

/** Parse a T-Kassa acquiring register CSV into daily totals and sanitized order rows. */
export function parseTbankRegisterCsv(text: string, filename: string): ParsedTbankRegister {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  let headerIdx = lines.findIndex((l) => l.includes('Номер заказа') && l.includes('Сумма операции'));
  if (headerIdx === -1) {
    return {
      reportDate: deriveReportDate(filename, null, null),
      transferDate: null,
      monthKey: deriveReportDate(filename, null, null).slice(0, 7),
      orderCount: 0,
      refundCount: 0,
      grossAmount: 0,
      bankCommission: 0,
      fiscalCommission: 0,
      totalCommission: 0,
      netPayout: 0,
      rows: [],
    };
  }

  let metadataDate: string | null = null;
  if (headerIdx > 0) {
    const metaCols = lines[0]!.split(';');
    metadataDate = parseRuDateToIso(metaCols[1]);
  }

  const headers = lines[headerIdx]!.split(';').map((h) => h.trim());
  const colIdx = (namePart: string, fallback: number): number => {
    const found = headers.findIndex((h) => h.toLowerCase().includes(namePart.toLowerCase()));
    return found >= 0 ? found : fallback;
  };

  const idxPs = colIdx('ПС', 2);
  const idxOrder = colIdx('Номер заказа', 3);
  const idxOpDate = colIdx('Дата операции', 4);
  const idxTransferDate = colIdx('Дата перечисления', 10);
  const idxGross = colIdx('Сумма операции', 11);
  const idxBankFee = colIdx('Комиссия Банка', 12);
  const idxFiscalFee = colIdx('Комиссия за фискализацию', 13);
  const idxNet = colIdx('К перечислению', 14);
  const idxOpType = colIdx('Тип операции', 15);
  const idxRrn = colIdx('RRN', 16);
  const idxPaymentId = colIdx('Payment ID', 17);

  const rows: TbankRegisterRow[] = [];
  let orderCount = 0;
  let refundCount = 0;
  let grossAmount = 0;
  let bankCommission = 0;
  let fiscalCommission = 0;
  let netPayout = 0;
  let firstOpDate: string | null = null;
  let firstTransferDate: string | null = null;

  for (const line of lines.slice(headerIdx + 1)) {
    const cols = line.split(';');
    if (cols.length < 15) continue;

    const orderNumber = (cols[idxOrder] || '').trim();
    if (!orderNumber) continue;

    const opType = (cols[idxOpType] || 'Debit').trim();
    const opDate = parseRuDateToIso(cols[idxOpDate]);
    const transferDate = parseRuDateToIso(cols[idxTransferDate]);
    if (!firstOpDate && opDate) firstOpDate = opDate;
    if (!firstTransferDate && transferDate) firstTransferDate = transferDate;

    const gross = round2(parseRuNumber(cols[idxGross]));
    const bankFee = round2(parseRuNumber(cols[idxBankFee]));
    const fiscalFee = round2(parseRuNumber(cols[idxFiscalFee]));
    const net = round2(parseRuNumber(cols[idxNet]));

    const isRefund = /refund|credit|reverse|возврат/i.test(opType);
    if (isRefund) {
      refundCount += 1;
    } else {
      orderCount += 1;
    }

    grossAmount += gross;
    bankCommission += bankFee;
    fiscalCommission += fiscalFee;
    netPayout += net;

    rows.push({
      orderNumber,
      paymentId: (cols[idxPaymentId] || '').trim() || null,
      rrn: (cols[idxRrn] || '').trim() || null,
      paymentSystem: (cols[idxPs] || '').trim() || null,
      opType,
      opDate,
      transferDate,
      grossAmount: gross,
      bankCommission: bankFee,
      fiscalCommission: fiscalFee,
      netAmount: net,
    });
  }

  const reportDate = deriveReportDate(filename, metadataDate, firstOpDate);
  const roundedBankFee = round2(bankCommission);
  const roundedFiscalFee = round2(fiscalCommission);

  return {
    reportDate,
    transferDate: firstTransferDate,
    monthKey: reportDate.slice(0, 7),
    orderCount,
    refundCount,
    grossAmount: round2(grossAmount),
    bankCommission: roundedBankFee,
    fiscalCommission: roundedFiscalFee,
    totalCommission: round2(roundedBankFee + roundedFiscalFee),
    netPayout: round2(netPayout),
    rows,
  };
}

async function matchTbankBankInflow(
  env: Env,
  operationId: string | null,
  netPayout: number,
  anchorDate: string,
): Promise<string | null> {
  if (!operationId || netPayout <= 0) return null;

  const netCents = Math.round(netPayout * 100);
  const lo = Math.floor(netCents * (1 - BANK_MATCH_TOLERANCE));
  const hi = Math.ceil(netCents * (1 + BANK_MATCH_TOLERANCE));
  const anchorTs = Math.floor(new Date(`${anchorDate}T00:00:00Z`).getTime() / 1000);
  const tsMin = anchorTs - BANK_MATCH_WINDOW_SEC;
  const tsMax = anchorTs + BANK_MATCH_WINDOW_SEC;

  const tx = await env.DB.prepare(
    `SELECT id
       FROM bank_transactions
      WHERE contragent_inn = ? AND direction = 'incoming'
        AND deleted_at IS NULL AND matched_operation_id IS NULL
        AND amount BETWEEN ? AND ?
        AND executed_at BETWEEN ? AND ?
      ORDER BY ABS(amount - ?) ASC, ABS(executed_at - ?) ASC
      LIMIT 1`
  ).bind(TBANK_INN, lo, hi, tsMin, tsMax, netCents, anchorTs).first<{ id: string }>();

  if (!tx) return null;

  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `UPDATE bank_transactions
        SET matched_operation_id = ?, matched_at = ?,
            match_method = 'matched_by_tbank_register', matched_by = 'system_auto', updated_at = ?
      WHERE id = ? AND matched_operation_id IS NULL`
  ).bind(operationId, now, now, tx.id).run();

  return tx.id;
}

/** Parse the daily summary directly from an oplata@tbank.ru email subject + body/snippet. */
export function parseTbankEmailSummary(
  subject: string,
  bodyPlain: string,
  filename?: string,
): ParsedTbankRegister | null {
  const subjDate = (subject || '').match(/(\d{2})\.(\d{2})\.(\d{4})/);
  const fnDate = (filename || '').match(/(\d{4})(\d{2})(\d{2})\.csv$/i);
  const reportDate = subjDate
    ? `${subjDate[3]}-${subjDate[2]}-${subjDate[1]}`
    : fnDate
      ? `${fnDate[1]}-${fnDate[2]}-${fnDate[3]}`
      : null;
  if (!reportDate) return null;

  const body = bodyPlain || '';
  const grossMatch = body.match(/Сумма всех операций:\s*([\d\s.,]+)\s*руб/i);
  const feeMatch = body.match(/Комиссия банка:\s*([\d\s.,]+)\s*руб/i);
  const dedMatch = body.match(/Удержания[^:]*:\s*([\d\s.,]+)\s*руб/i);
  if (!grossMatch && !feeMatch) return null;

  const grossAmount = round2(parseRuNumber(grossMatch?.[1]));
  const totalCommission = round2(parseRuNumber(feeMatch?.[1]));
  const deductions = round2(parseRuNumber(dedMatch?.[1]));
  const netPayout = round2(grossAmount - totalCommission - deductions);

  return {
    reportDate,
    transferDate: null,
    monthKey: reportDate.slice(0, 7),
    orderCount: 0,
    refundCount: deductions > 0 ? 1 : 0,
    grossAmount,
    bankCommission: totalCommission,
    fiscalCommission: 0,
    totalCommission,
    netPayout,
    rows: [],
  };
}

async function persistTbankRegister(
  env: Env,
  invId: string,
  parsed: ParsedTbankRegister,
  filename: string,
  meta?: { threadId?: string; r2Key?: string },
): Promise<TbankRegisterIngestResult> {
  const now = Math.floor(Date.now() / 1000);
  const operationReference = `TBANK-${parsed.monthKey.replace('-', '')}`;
  const op = await env.DB.prepare(
    `SELECT id FROM operations WHERE reference = ? AND deleted_at IS NULL LIMIT 1`
  ).bind(operationReference).first<{ id: string }>();
  const operationId = op?.id ?? null;

  const existingReg = await env.DB.prepare(
    `SELECT id, matched_bank_tx_id FROM tbank_acquiring_registers WHERE report_date = ? LIMIT 1`
  ).bind(parsed.reportDate).first<{ id: string; matched_bank_tx_id: string | null }>();

  const registerId = existingReg?.id ?? `tbreg_${parsed.reportDate.replace(/-/g, '')}`;

  if (existingReg) {
    await env.DB.prepare(
      `UPDATE tbank_acquiring_registers
          SET transfer_date = COALESCE(?, transfer_date),
              month_key = ?,
              filename = ?,
              gmail_thread_id = COALESCE(?, gmail_thread_id),
              invoice_inbox_id = ?,
              r2_key = COALESCE(?, r2_key),
              order_count = CASE WHEN ? > 0 THEN ? ELSE order_count END,
              refund_count = CASE WHEN ? > 0 THEN ? ELSE refund_count END,
              gross_amount = ?, bank_commission = ?, fiscal_commission = ?,
              total_commission = ?, net_payout = ?,
              operation_id = COALESCE(?, operation_id),
              updated_at = ?
        WHERE id = ?`
    ).bind(
      parsed.transferDate, parsed.monthKey, filename,
      meta?.threadId ?? null, invId, meta?.r2Key ?? null,
      parsed.orderCount, parsed.orderCount,
      parsed.refundCount, parsed.refundCount,
      parsed.grossAmount, parsed.bankCommission, parsed.fiscalCommission,
      parsed.totalCommission, parsed.netPayout,
      operationId, now, registerId,
    ).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO tbank_acquiring_registers (
         id, report_date, transfer_date, month_key, filename,
         gmail_thread_id, invoice_inbox_id, r2_key,
         order_count, refund_count, gross_amount, bank_commission,
         fiscal_commission, total_commission, net_payout, currency,
         operation_id, matched_bank_tx_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RUB', ?, NULL, ?, ?)`
    ).bind(
      registerId, parsed.reportDate, parsed.transferDate, parsed.monthKey, filename,
      meta?.threadId ?? null, invId, meta?.r2Key ?? null,
      parsed.orderCount, parsed.refundCount, parsed.grossAmount, parsed.bankCommission,
      parsed.fiscalCommission, parsed.totalCommission, parsed.netPayout,
      operationId, now, now,
    ).run();
  }

  if (parsed.rows.length > 0) {
    await env.DB.prepare(`DELETE FROM tbank_acquiring_rows WHERE register_id = ?`).bind(registerId).run();

    const rowStmts = parsed.rows.map((r, idx) => env.DB.prepare(
      `INSERT INTO tbank_acquiring_rows (
         id, register_id, report_date, month_key, order_number,
         payment_id, rrn, payment_system, op_type, op_date, transfer_date,
         gross_amount, bank_commission, fiscal_commission, net_amount, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      `tbrow_${registerId}_${idx}`, registerId, parsed.reportDate, parsed.monthKey, r.orderNumber,
      r.paymentId, r.rrn, r.paymentSystem, r.opType, r.opDate, r.transferDate,
      r.grossAmount, r.bankCommission, r.fiscalCommission, r.netAmount, now,
    ));
    for (let i = 0; i < rowStmts.length; i += 50) {
      await env.DB.batch(rowStmts.slice(i, i + 50));
    }
  }

  let matchedBankTxId = existingReg?.matched_bank_tx_id ?? null;
  if (!matchedBankTxId) {
    try {
      matchedBankTxId = await matchTbankBankInflow(
        env,
        operationId,
        parsed.netPayout,
        parsed.transferDate || parsed.reportDate,
      );
      if (matchedBankTxId) {
        await env.DB.prepare(
          `UPDATE tbank_acquiring_registers SET matched_bank_tx_id = ?, updated_at = ? WHERE id = ?`
        ).bind(matchedBankTxId, now, registerId).run();
      }
    } catch (matchErr) {
      console.error(`[tbank-register] bank match failed for ${parsed.reportDate}:`, matchErr);
    }
  }

  await env.DB.prepare(
    `UPDATE invoice_inbox
        SET status = 'auto_created',
            classification = 'sale_payment',
            matched_partner_id = ?,
            created_operation_id = COALESCE(?, created_operation_id),
            extracted_amount = COALESCE(extracted_amount, ?),
            extracted_currency = COALESCE(extracted_currency, 'RUB'),
            resolved_at = ?
      WHERE id = ?`
  ).bind(TBANK_PARTNER_ID, operationId, parsed.netPayout, now, invId).run();

  console.log(
    `[tbank-register] ingested ${parsed.reportDate}: ${parsed.orderCount} orders, ${parsed.refundCount} refunds, gross ${parsed.grossAmount}, fee ${parsed.totalCommission}, net ${parsed.netPayout} RUB`,
  );

  return {
    registerId,
    reportDate: parsed.reportDate,
    monthKey: parsed.monthKey,
    orderCount: parsed.orderCount,
    refundCount: parsed.refundCount,
    grossAmount: parsed.grossAmount,
    bankCommission: parsed.bankCommission,
    fiscalCommission: parsed.fiscalCommission,
    totalCommission: parsed.totalCommission,
    netPayout: parsed.netPayout,
    operationId,
    operationReference: op ? operationReference : null,
    matchedBankTxId,
  };
}

/** Persist a T-Bank daily acquiring register from CSV and reconcile it against TBANK-YYYYMM + bank_transactions. */
export async function ingestTbankRegisterCsv(
  env: Env,
  invId: string,
  csvText: string,
  filename: string,
  meta?: { threadId?: string; r2Key?: string },
): Promise<TbankRegisterIngestResult | null> {
  const parsed = parseTbankRegisterCsv(csvText, filename);
  if (parsed.rows.length === 0) {
    console.log(`[tbank-register] no rows parsed from ${filename} (inbox ${invId})`);
    return null;
  }
  return persistTbankRegister(env, invId, parsed, filename, meta);
}

/** Persist a T-Bank daily acquiring register from the email subject + plain-text body summary. */
export async function ingestTbankRegisterSummary(
  env: Env,
  invId: string,
  subject: string,
  bodyPlain: string,
  filename: string,
  meta?: { threadId?: string; r2Key?: string },
): Promise<TbankRegisterIngestResult | null> {
  const parsed = parseTbankEmailSummary(subject, bodyPlain, filename);
  if (!parsed) return null;
  return persistTbankRegister(env, invId, parsed, filename, meta);
}

async function callEmailerTB(env: Env, body: Record<string, unknown>): Promise<any> {
  const r = await (env as any).EMAILER.fetch('https://emailer/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  return r.json();
}

async function fetchCsvTextTB(env: Env, r2Url: string): Promise<string | null> {
  const key = r2Url.includes('.r2.dev/') ? r2Url.split('.r2.dev/')[1]! : r2Url;
  try {
    const obj = await env.DOCS.get(key);
    if (obj) {
      const buf = new Uint8Array(await obj.arrayBuffer());
      return decodeCsvBytes(buf);
    }
  } catch { /* fallback to HTTP */ }
  try {
    const r = await fetch(r2Url);
    if (!r.ok) return null;
    const buf = new Uint8Array(await r.arrayBuffer());
    return decodeCsvBytes(buf);
  } catch {
    return null;
  }
}

/** Backfill recent oplata@tbank.ru CSV registries from Gmail into D1. */
export async function backfillTbankRegisters(env: Env, days = 60): Promise<TbankBackfillResult> {
  const find = await callEmailerTB(env, {
    action: 'find',
    query: `from:oplata@tbank.ru has:attachment newer_than:${days}d`,
    max_results: 60,
    skip_attachments: true,
  });
  const threads: any[] = find?.threads || [];

  const result: TbankBackfillResult = {
    threads_found: threads.length,
    reports_found: 0,
    registers_ingested: 0,
    bank_txs_matched: 0,
    details: [],
  };

  const isCsvAtt = (mime: unknown, filename: string): boolean =>
    String(mime || '').toLowerCase().includes('csv') || filename.toLowerCase().endsWith('.csv');

  const recordResult = (reg: TbankRegisterIngestResult) => {
    result.registers_ingested++;
    if (reg.matchedBankTxId) result.bank_txs_matched++;
    result.details.push({
      reportDate: reg.reportDate,
      orders: reg.orderCount,
      refunds: reg.refundCount,
      gross: reg.grossAmount,
      commission: reg.totalCommission,
      net: reg.netPayout,
      matchedBankTxId: reg.matchedBankTxId,
    });
  };

  const ensureInboxRow = async (invId: string, msgId: string, threadId: string, fn: string, r2Key: string, subj: string) => {
    try {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO invoice_inbox
           (id, source_type, gmail_message_id, gmail_thread_id, email_from, email_subject,
            attachment_filename, attachment_r2_key, attachment_content_type,
            classification, status, created_at)
         VALUES (?, 'gmail', ?, ?, 'oplata@tbank.ru', ?,
            ?, ?, 'text/csv', 'sale_payment', 'queued', ?)`
      ).bind(
        invId,
        msgId,
        threadId || msgId,
        subj || 'Реестр платежей',
        fn,
        r2Key,
        Math.floor(Date.now() / 1000),
      ).run();
    } catch { /* exists */ }
  };

  const ingestOneUrl = async (threadId: string, msgId: string, fn: string, r2Url: string, subj: string) => {
    const csvText = await fetchCsvTextTB(env, r2Url);
    if (!csvText) return false;

    const r2Key = r2Url.includes('.r2.dev/') ? r2Url.split('.r2.dev/')[1]! : r2Url;
    const invId = `tbbackfill_${msgId}`;
    await ensureInboxRow(invId, msgId, threadId, fn, r2Key, subj);

    const reg = await ingestTbankRegisterCsv(env, invId, csvText, fn, {
      threadId: threadId || msgId,
      r2Key,
    });
    if (!reg) return false;
    recordResult(reg);
    return true;
  };

  for (const t of threads) {
    const threadId = String(t.thread_id || '');
    const subject = String(t.subject || '');
    const snippet = String(t.last_message_snippet || '');
    if (/реестр пополнений/i.test(subject)) continue;
    if (threadId) {
      const already = await env.DB.prepare(
        `SELECT 1 FROM tbank_acquiring_registers WHERE gmail_thread_id = ? LIMIT 1`
      ).bind(threadId).first();
      if (already) continue;
    }

    // Fast path: if subject + snippet already contain all 3 summary lines, ingest without get_thread.
    if (/реестр платежей/i.test(subject) && /Удержания/i.test(snippet)) {
      const summary = parseTbankEmailSummary(subject, snippet);
      if (summary) {
        result.reports_found++;
        const fn = `000121${summary.reportDate.replace(/-/g, '')}.csv`;
        const invId = `tbbackfill_${threadId}`;
        await ensureInboxRow(invId, threadId, threadId, fn, '', subject);
        const reg = await ingestTbankRegisterSummary(env, invId, subject, snippet, fn, { threadId });
        if (reg) {
          recordResult(reg);
          continue;
        }
      }
    }

    let handledInThread = 0;

    for (const att of (t.attachments_resolved || [])) {
      const fn = String(att?.filename || '');
      if (!att?.r2_url || !fn || !isCsvAtt(att.mime_type, fn)) continue;
      handledInThread++;
      result.reports_found++;
      await ingestOneUrl(threadId, String(att.message_id || threadId), fn, String(att.r2_url), subject);
    }

    for (const meta of (t.attachments_meta || [])) {
      const fn = String(meta?.filename || '');
      if (!fn || !isCsvAtt(meta.mime_type, fn)) continue;
      handledInThread++;
      result.reports_found++;

      let dl: any = null;
      try {
        dl = await callEmailerTB(env, {
          action: 'download_attachment',
          message_id: meta.message_id,
          attachment_name: fn,
        });
      } catch { continue; }
      if (!dl || !dl.success || !dl.r2_url) continue;

      await ingestOneUrl(threadId, String(meta.message_id || threadId), fn, String(dl.r2_url), subject);
    }

    if (handledInThread === 0 && t.has_attachments !== false && threadId) {
      let thr: any = null;
      try {
        thr = await callEmailerTB(env, { action: 'get_thread', thread_id: threadId });
      } catch { continue; }

      const seenInThread = new Set<string>();
      let ingestedFromThr = false;
      const handleItem = async (defaultMsgId: string, item: any) => {
        const fn = typeof item === 'string'
          ? item
          : String(item?.filename || item?.name || '');
        if (!fn) return;
        const mime = typeof item === 'string'
          ? ''
          : (item?.mime_type || item?.contentType || item?.content_type || '');
        if (!isCsvAtt(mime, fn)) return;

        const itemMsgId = typeof item === 'string'
          ? defaultMsgId
          : String(item?.message_id || defaultMsgId || threadId);
        const dedupKey = `${itemMsgId}:${fn}`;
        if (seenInThread.has(dedupKey)) return;
        seenInThread.add(dedupKey);

        let r2Url = typeof item === 'string' ? '' : String(item?.r2_url || '');
        if (!r2Url) {
          try {
            const dl = await callEmailerTB(env, {
              action: 'download_attachment',
              message_id: itemMsgId,
              attachment_name: fn,
            });
            if (dl?.success && dl?.r2_url) r2Url = String(dl.r2_url);
          } catch { /* ignore */ }
        }
        if (!r2Url) return;

        result.reports_found++;
        if (await ingestOneUrl(threadId, itemMsgId, fn, r2Url, subject)) {
          ingestedFromThr = true;
        }
      };

      for (const m of (thr?.messages || [])) {
        const msgId = String(m?.id || m?.message_id || threadId);
        for (const att of (m?.attachments_resolved || [])) await handleItem(msgId, att);
        for (const att of (m?.attachments_meta || [])) await handleItem(msgId, att);
        for (const att of (m?.attachments || [])) await handleItem(msgId, att);
        for (const att of (m?.attachment_names || [])) await handleItem(msgId, att);
      }
      for (const att of (thr?.attachments_meta || [])) await handleItem(threadId, att);
      for (const att of (thr?.attachments || [])) await handleItem(threadId, att);

      // Summary fallback from full message body_plain when bridge couldn't download .csv
      if (!ingestedFromThr && /реестр платежей/i.test(subject)) {
        const firstMsg = thr?.messages?.[0];
        const bodyPlain = String(firstMsg?.body_plain || snippet || '');
        const msgId = String(firstMsg?.message_id || threadId);
        const fn = String(firstMsg?.attachment_names?.[0] || '');
        const invId = `tbbackfill_${msgId}`;
        await ensureInboxRow(invId, msgId, threadId, fn, '', subject);
        const reg = await ingestTbankRegisterSummary(env, invId, subject, bodyPlain, fn || `000121${subject}.csv`, { threadId });
        if (reg) {
          result.reports_found++;
          recordResult(reg);
        }
      }
    }
  }

  return result;
}
