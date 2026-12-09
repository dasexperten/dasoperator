// =============================================================================
// Unified Gmail finance/accounting feeds ingestion:
//   1. Detmir (temp@detmir.ru agent reports, bonus@detmir.ru doc debts) -> DEE
//   2. Wio Business VAT statements (vat@wio.io)                         -> DEI
//   3. Vietnam e-invoices & return acts (lazada.vn, adtima.vn, spxexpress) -> DEASEAN
// =============================================================================

import type { Env } from '../types';

export type FinanceFeedSourceKey =
  | 'detmir_agent_report'
  | 'detmir_doc_debt'
  | 'wio_vat_statement'
  | 'lazada_vn_einvoice'
  | 'adtima_vn_einvoice'
  | 'spx_vn_return_act'
  | 'saas_anthropic_receipt'
  | 'saas_stripe_receipt'
  | 'saas_canva_invoice'
  | 'ads_meta_receipt'
  | 'saas_vendor_invoice';

export type FinanceFeedEntity = 'DEE' | 'DEI' | 'DEASEAN';
export type FinanceFeedCurrency = 'RUB' | 'AED' | 'VND' | 'USD' | 'EUR';

export interface ClassifiedFinanceFeed {
  sourceKey: FinanceFeedSourceKey;
  entityCode: FinanceFeedEntity;
  currency: FinanceFeedCurrency;
  periodKey: string | null;
  docNumber: string | null;
  amount: number | null;
  vatAmount: number | null;
}

export interface FinanceFeedsBackfillResult {
  threads_scanned: number;
  matched: number;
  ingested: number;
  pdfs_stored: number;
  by_source: Record<string, number>;
  details: Array<{
    sourceKey: FinanceFeedSourceKey;
    entityCode: FinanceFeedEntity;
    periodKey: string | null;
    docNumber: string | null;
    subject: string;
    pdfStored: boolean;
  }>;
}

const MONTHS: Record<string, string> = {
  january: '01',
  february: '02',
  march: '03',
  april: '04',
  may: '05',
  june: '06',
  july: '07',
  august: '08',
  september: '09',
  october: '10',
  november: '11',
  december: '12',
};

function parseAmountToken(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\u00A0/g, '').replace(/\s/g, '').replace(',', '.').trim();
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function extractAddress(from: string): string {
  const m = (from || '').match(/<([^>]+)>/);
  return (m ? m[1]! : from || '').trim().toLowerCase();
}

function extractMoney(
  text: string,
  defaultCurrency: FinanceFeedCurrency = 'USD',
): { amount: number | null; currency: FinanceFeedCurrency } {
  const t = text || '';
  const usdPrefix = t.match(/(?:US\$|\$|USD\s+)([\d\s,]+(?:\.\d{1,2})?)/i);
  if (usdPrefix) return { amount: parseAmountToken(usdPrefix[1]), currency: 'USD' };

  const eurPrefix = t.match(/(?:€|EUR\s+)([\d\s.,]+)/i);
  if (eurPrefix) return { amount: parseAmountToken(eurPrefix[1]), currency: 'EUR' };

  const eurSuffix = t.match(/([\d\s.,]+)\s*(?:€|EUR)\b/i);
  if (eurSuffix) return { amount: parseAmountToken(eurSuffix[1]), currency: 'EUR' };

  const rubMatch = t.match(/([\d\s.,]+)\s*(?:₽|руб\.?|RUB)\b/i);
  if (rubMatch) return { amount: parseAmountToken(rubMatch[1]), currency: 'RUB' };

  const aedMatch = t.match(/(?:AED\s+([\d\s.,]+)|([\d\s.,]+)\s*AED\b)/i);
  if (aedMatch) return { amount: parseAmountToken(aedMatch[1] || aedMatch[2]), currency: 'AED' };

  return { amount: null, currency: defaultCurrency };
}

function extractOpexDocNumber(subject: string, body: string): string | null {
  const combined = `${subject}\n${body}`;
  const hashMatch = combined.match(/#([0-9A-Z-]*\d[0-9A-Z-]{3,})/i);
  if (hashMatch) return hashMatch[1]!;
  const invMatch = combined.match(/Invoice(?:[ \t]+No\.?|[ \t]*#|[ \t]*:|[ \t]+)([0-9A-Z-]*\d[0-9A-Z-]{3,})/i);
  if (invMatch) return invMatch[1]!;
  return null;
}

/** Classify a Gmail thread/message into one of the 6 finance feeds, or null if non-finance/promo. */
export function classifyFinanceFeedEmail(
  from: string,
  subject: string,
  bodyPlain: string,
  emailDateIso?: string,
): ClassifiedFinanceFeed | null {
  const sender = extractAddress(from);
  const subj = (subject || '').trim();
  const body = bodyPlain || '';
  const fallbackDate = emailDateIso ? emailDateIso.slice(0, 10) : null;

  // 1a. Detmir agent reports (temp@detmir.ru)
  if (sender.includes('temp@detmir.ru') && /отчет агента/i.test(subj)) {
    const pm = subj.match(/c\s+(\d{2})\.(\d{2})\.(\d{4})/i) || subj.match(/(\d{2})\.(\d{2})\.(\d{4})/);
    const periodKey = pm ? `${pm[3]}-${pm[2]}` : (fallbackDate ? fallbackDate.slice(0, 7) : null);
    return {
      sourceKey: 'detmir_agent_report',
      entityCode: 'DEE',
      currency: 'RUB',
      periodKey,
      docNumber: null,
      amount: null,
      vatAmount: null,
    };
  }

  // 1b. Detmir document debts (bonus@detmir.ru)
  if (sender.includes('bonus@detmir.ru') && /долги по документам/i.test(subj)) {
    const dm = body.match(/на\s+(\d{2})\.(\d{2})\.(\d{4})/i);
    const periodKey = dm ? `${dm[3]}-${dm[2]}-${dm[1]}` : fallbackDate;
    return {
      sourceKey: 'detmir_doc_debt',
      entityCode: 'DEE',
      currency: 'RUB',
      periodKey,
      docNumber: null,
      amount: null,
      vatAmount: null,
    };
  }

  // 2. Wio Business VAT statements (vat@wio.io)
  if (sender.includes('vat@wio.io') && /vat statement/i.test(subj)) {
    const mm = body.match(
      /for\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(20\d{2})/i,
    );
    const periodKey = mm
      ? `${mm[2]}-${MONTHS[mm[1]!.toLowerCase()] ?? '01'}`
      : (fallbackDate ? fallbackDate.slice(0, 7) : null);
    return {
      sourceKey: 'wio_vat_statement',
      entityCode: 'DEI',
      currency: 'AED',
      periodKey,
      docNumber: null,
      amount: null,
      vatAmount: null,
    };
  }

  // 3a. Lazada VN e-invoices (exclude Lazada promo/marketing)
  if (sender.includes('support.lazada.vn') && /ho[aá]\s*đơn\s*điện\s*tử/i.test(subj)) {
    const docMatch = subj.match(/ho[aá]\s*đơn\s*điện\s*tử\s+([A-Z0-9]+\s+\d+)/i);
    return {
      sourceKey: 'lazada_vn_einvoice',
      entityCode: 'DEASEAN',
      currency: 'VND',
      periodKey: fallbackDate ? fallbackDate.slice(0, 7) : null,
      docNumber: docMatch ? docMatch[1]!.trim() : null,
      amount: null,
      vatAmount: null,
    };
  }

  // 3b. Adtima / Zalo Ads VN e-invoices
  if (sender.includes('einvoice@adtima.vn') && /h[oó]a\s*đơn\s*điện\s*tử/i.test(subj)) {
    const docMatch = subj.match(/số\s+(\d+)/i);
    const dateMatch = subj.match(/ngày\s+(\d{2})\/(\d{2})\/(\d{4})/i);
    const amtMatch = body.match(/(?:Tổng\s+tiền|Thành\s+tiền)[^:\d]*[:\s]+([\d.,\s]+)\s*(?:VND|đ)/i);
    const vatMatch = body.match(/(?:Thuế\s+GTGT|VAT)[^:\d]*[:\s]+([\d.,\s]+)\s*(?:VND|đ)/i);
    return {
      sourceKey: 'adtima_vn_einvoice',
      entityCode: 'DEASEAN',
      currency: 'VND',
      periodKey: dateMatch ? `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}` : fallbackDate,
      docNumber: docMatch ? docMatch[1]! : null,
      amount: parseAmountToken(amtMatch?.[1]),
      vatAmount: parseAmountToken(vatMatch?.[1]),
    };
  }

  // 3c. SPX Express VN return acts
  if (sender.includes('mail.spxexpress.com') && /biên bản trả hàng/i.test(subj)) {
    const docMatch = subj.match(/\|\s*(AT[A-Z0-9]+)\s*\|/i);
    const dateMatch = subj.match(/(\d{2})-(\d{2})-(\d{4})/);
    return {
      sourceKey: 'spx_vn_return_act',
      entityCode: 'DEASEAN',
      currency: 'VND',
      periodKey: dateMatch ? `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}` : fallbackDate,
      docNumber: docMatch ? docMatch[1]! : null,
      amount: null,
      vatAmount: null,
    };
  }

  // 4. SaaS / AI / Cloud / Ads OPEX receipts & invoices
  const periodMonth = fallbackDate ? fallbackDate.slice(0, 7) : null;
  const combinedText = `${subj}\n${body}`;

  if (sender.includes('invoice+statements@mail.anthropic.com') && /receipt|invoice/i.test(subj)) {
    const money = extractMoney(combinedText, 'USD');
    return {
      sourceKey: 'saas_anthropic_receipt',
      entityCode: 'DEI',
      currency: money.currency,
      periodKey: periodMonth,
      docNumber: extractOpexDocNumber(subj, body),
      amount: money.amount,
      vatAmount: null,
    };
  }

  if (sender.endsWith('@stripe.com') && /receipt|invoice/i.test(subj)) {
    const money = extractMoney(combinedText, 'USD');
    return {
      sourceKey: 'saas_stripe_receipt',
      entityCode: 'DEI',
      currency: money.currency,
      periodKey: periodMonth,
      docNumber: extractOpexDocNumber(subj, body),
      amount: money.amount,
      vatAmount: null,
    };
  }

  if (sender.includes('no-reply@account.canva.com') && /invoice|receipt/i.test(subj)) {
    const money = extractMoney(combinedText, 'USD');
    return {
      sourceKey: 'saas_canva_invoice',
      entityCode: 'DEI',
      currency: money.currency,
      periodKey: periodMonth,
      docNumber: extractOpexDocNumber(subj, body),
      amount: money.amount,
      vatAmount: null,
    };
  }

  if (sender.includes('business-updates.facebook.com') && /квитанция об оплате|payment receipt/i.test(subj)) {
    const money = extractMoney(combinedText, 'USD');
    return {
      sourceKey: 'ads_meta_receipt',
      entityCode: 'DEI',
      currency: money.currency,
      periodKey: periodMonth,
      docNumber: extractOpexDocNumber(subj, body),
      amount: money.amount,
      vatAmount: null,
    };
  }

  const isVendorBilling =
    sender.includes('noreply.billing@hetzner.com') ||
    sender.includes('billing@apify.com') ||
    sender.includes('invoice+statements@suno.com') ||
    sender.includes('noreply@boxc.com') ||
    sender.includes('noreply@github.com');
  if (isVendorBilling && /invoice|receipt/i.test(subj)) {
    const defaultCur: FinanceFeedCurrency = sender.includes('hetzner.com') ? 'EUR' : 'USD';
    const money = extractMoney(combinedText, defaultCur);
    return {
      sourceKey: 'saas_vendor_invoice',
      entityCode: 'DEI',
      currency: money.currency,
      periodKey: periodMonth,
      docNumber: extractOpexDocNumber(subj, body),
      amount: money.amount,
      vatAmount: null,
    };
  }

  return null;
}

async function callEmailerFF(env: Env, body: Record<string, unknown>): Promise<any> {
  const r = await (env as any).EMAILER.fetch('https://emailer/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  return r.json();
}

/** Sync Detmir, Wio VAT, and VN e-invoice/SPX feeds from Gmail into D1. */
export async function backfillFinanceFeeds(env: Env, days = 60): Promise<FinanceFeedsBackfillResult> {
  const queries = [
    `(from:temp@detmir.ru OR from:bonus@detmir.ru) newer_than:${days}d`,
    `from:vat@wio.io newer_than:${Math.max(days, 90)}d`,
    `(from:noreply@support.lazada.vn OR from:einvoice@adtima.vn OR from:info@mail.spxexpress.com) newer_than:${days}d`,
    `(from:no-reply@account.canva.com OR from:noreply@business-updates.facebook.com OR from:invoice+statements@mail.anthropic.com OR from:stripe.com OR from:noreply.billing@hetzner.com OR from:billing@apify.com OR from:invoice+statements@suno.com OR from:noreply@boxc.com OR from:noreply@github.com) newer_than:${days}d`,
  ];

  const threadMap = new Map<string, any>();
  for (const query of queries) {
    try {
      const res = await callEmailerFF(env, {
        action: 'find',
        query,
        max_results: 40,
        skip_attachments: true,
      });
      for (const t of res?.threads || []) {
        if (t?.thread_id && !threadMap.has(t.thread_id)) {
          threadMap.set(t.thread_id, t);
        }
      }
    } catch (e) {
      console.error(`[finance-feeds] find failed for "${query}":`, e);
    }
  }

  const result: FinanceFeedsBackfillResult = {
    threads_scanned: threadMap.size,
    matched: 0,
    ingested: 0,
    pdfs_stored: 0,
    by_source: {},
    details: [],
  };

  for (const [threadId, t] of threadMap) {
    const existing = await env.DB.prepare(
      `SELECT 1 FROM email_finance_feeds WHERE gmail_thread_id = ? LIMIT 1`
    ).bind(threadId).first();
    if (existing) continue;

    const from = String(t.last_message_from || '');
    const subject = String(t.subject || '');
    const snippet = String(t.last_message_snippet || '');
    const emailDateIso = typeof t.last_message_date === 'string' ? t.last_message_date.slice(0, 10) : undefined;

    const classified = classifyFinanceFeedEmail(from, subject, snippet, emailDateIso);
    if (!classified) continue;

    result.matched++;

    let msgId = threadId;
    let bodyPlain = snippet;
    let attachmentNames: string[] = [];
    let pdfR2Key: string | null = null;
    let invoiceInboxId: string | null = null;

    const isOpex = classified.sourceKey.startsWith('saas_') || classified.sourceKey.startsWith('ads_');
    const needsThreadFetch = isOpex
      ? classified.amount === null
      : (t.has_attachments || classified.sourceKey === 'detmir_doc_debt');

    if (needsThreadFetch) {
      try {
        const thr = await callEmailerFF(env, { action: 'get_thread', thread_id: threadId });
        const firstMsg = thr?.messages?.[0];
        if (firstMsg) {
          msgId = String(firstMsg.message_id || threadId);
          if (firstMsg.body_plain) bodyPlain = String(firstMsg.body_plain);
          if (Array.isArray(firstMsg.attachment_names)) {
            attachmentNames = firstMsg.attachment_names.map((n: unknown) => String(n));
          }
          const resolved = Array.isArray(firstMsg.attachments_resolved) ? firstMsg.attachments_resolved : [];
          for (const att of resolved) {
            if (att?.filename && !attachmentNames.includes(String(att.filename))) {
              attachmentNames.push(String(att.filename));
            }
            if (!pdfR2Key && att?.r2_url && String(att.filename || '').toLowerCase().endsWith('.pdf')) {
              pdfR2Key = att.r2_url.includes('.r2.dev/')
                ? att.r2_url.split('.r2.dev/')[1]!
                : String(att.r2_url);
            }
          }
          // Try downloading the first PDF attachment for non-OPEX feeds if not already resolved
          if (!isOpex && !pdfR2Key) {
            const pdfName = attachmentNames.find((n) => n.toLowerCase().endsWith('.pdf'));
            if (pdfName) {
              try {
                const dl = await callEmailerFF(env, {
                  action: 'download_attachment',
                  message_id: msgId,
                  attachment_name: pdfName,
                });
                if (dl?.success && dl?.r2_url) {
                  pdfR2Key = dl.r2_url.includes('.r2.dev/')
                    ? dl.r2_url.split('.r2.dev/')[1]!
                    : String(dl.r2_url);
                }
              } catch { /* ignore */ }
            }
          }
        }
      } catch (e) {
        console.error(`[finance-feeds] get_thread failed for ${threadId}:`, e);
      }
    }

    // Re-classify with full body_plain in case amount/period appeared beyond snippet
    const finalCls = classifyFinanceFeedEmail(from, subject, bodyPlain, emailDateIso) ?? classified;

    const now = Math.floor(Date.now() / 1000);
    if (pdfR2Key) {
      result.pdfs_stored++;
      invoiceInboxId = `ff_${msgId}`;
      const pdfFilename = attachmentNames.find((n) => n.toLowerCase().endsWith('.pdf')) || `${finalCls.sourceKey}.pdf`;
      try {
        await env.DB.prepare(
          `INSERT OR IGNORE INTO invoice_inbox
             (id, source_type, gmail_message_id, gmail_thread_id, email_from, email_subject,
              attachment_filename, attachment_r2_key, attachment_content_type,
              extracted_buyer_entity, extracted_currency, classification, status, created_at)
           VALUES (?, 'gmail', ?, ?, ?, ?, ?, ?, 'application/pdf', ?, ?, 'service', 'needs_review', ?)`
        ).bind(
          invoiceInboxId,
          msgId,
          threadId,
          extractAddress(from),
          subject,
          pdfFilename,
          pdfR2Key,
          finalCls.entityCode,
          finalCls.currency,
          now,
        ).run();
      } catch { /* ignore */ }
    }

    const rowId = `eff_${threadId}`;
    await env.DB.prepare(
      `INSERT INTO email_finance_feeds (
         id, source_key, entity_code, sender, gmail_thread_id, gmail_message_id,
         email_date, period_key, doc_number, subject, summary_text,
         attachment_names, attachment_r2_key, amount, vat_amount, currency,
         invoice_inbox_id, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ingested', ?, ?)
       ON CONFLICT(gmail_thread_id) DO UPDATE SET
         period_key = COALESCE(excluded.period_key, email_finance_feeds.period_key),
         doc_number = COALESCE(excluded.doc_number, email_finance_feeds.doc_number),
         summary_text = COALESCE(excluded.summary_text, email_finance_feeds.summary_text),
         attachment_names = COALESCE(excluded.attachment_names, email_finance_feeds.attachment_names),
         attachment_r2_key = COALESCE(excluded.attachment_r2_key, email_finance_feeds.attachment_r2_key),
         amount = COALESCE(excluded.amount, email_finance_feeds.amount),
         vat_amount = COALESCE(excluded.vat_amount, email_finance_feeds.vat_amount),
         invoice_inbox_id = COALESCE(excluded.invoice_inbox_id, email_finance_feeds.invoice_inbox_id),
         updated_at = excluded.updated_at`
    ).bind(
      rowId,
      finalCls.sourceKey,
      finalCls.entityCode,
      extractAddress(from),
      threadId,
      msgId,
      emailDateIso ?? null,
      finalCls.periodKey,
      finalCls.docNumber,
      subject.slice(0, 500),
      bodyPlain.slice(0, 2000),
      attachmentNames.length ? JSON.stringify(attachmentNames) : null,
      pdfR2Key,
      finalCls.amount,
      finalCls.vatAmount,
      finalCls.currency,
      invoiceInboxId,
      now,
      now,
    ).run();

    result.ingested++;
    result.by_source[finalCls.sourceKey] = (result.by_source[finalCls.sourceKey] ?? 0) + 1;
    result.details.push({
      sourceKey: finalCls.sourceKey,
      entityCode: finalCls.entityCode,
      periodKey: finalCls.periodKey,
      docNumber: finalCls.docNumber,
      subject: subject.slice(0, 120),
      pdfStored: !!pdfR2Key,
    });
  }

  return result;
}
