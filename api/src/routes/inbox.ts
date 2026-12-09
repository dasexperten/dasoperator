import { Hono } from 'hono';
import { findExistingPartnerByName, isBankProviderName, generateReadablePartnerId } from '../lib/partner-dedup';
import type { Env } from '../types';
import { ok, fail } from '../lib/responses';
import { runInboxIngestion, classifyViaClaude, deepseekClassify, fetchPdf, insertInbox } from '../lib/inbox-ingestion';
import { findMatchingOperation, thresholdFor, applyMatchToInbox } from '../lib/inbox-auto-match';
import { allocateAwaitingTxToOperation } from '../lib/bank-tx-allocator';
import { reconcileInboxRowAgainstBankTx } from '../lib/invoice-amount-reconcile';
import { serveInboxFile } from '../lib/inbox-file';

import { backfillYandexReports } from '../lib/yandex-pay-sale';
import { backfillTbankRegisters } from '../lib/tbank-register';
import { backfillFinanceFeeds } from '../lib/email-finance-feeds';

const inbox = new Hono<{ Bindings: Env }>();

inbox.get('/:id/file', (c) => serveInboxFile(c.env, c.req.param('id')));

// POST /api/inbox/backfill-yandex — build a sale op per Yandex Pay report.
inbox.post('/backfill-yandex', async (c) => {
  try {
    const body = await c.req.json<{ days?: number }>().catch(() => ({}));
    const res = await backfillYandexReports(c.env, body?.days ?? 60);
    return ok(c, res);
  } catch (e) {
    return fail(c, 500, [{ code: 'backfill_error', message: e instanceof Error ? e.message : String(e) }]);
  }
});

// POST /api/inbox/backfill-tbank — ingest daily oplata@tbank.ru CSV registers.
inbox.post('/backfill-tbank', async (c) => {
  try {
    const body = await c.req.json<{ days?: number }>().catch(() => ({}));
    const res = await backfillTbankRegisters(c.env, body?.days ?? 60);
    return ok(c, res);
  } catch (e) {
    return fail(c, 500, [{ code: 'backfill_tbank_error', message: e instanceof Error ? e.message : String(e) }]);
  }
});

// GET /api/inbox/tbank-registers — list ingested T-Bank daily acquiring registers.
inbox.get('/tbank-registers', async (c) => {
  try {
    const month = c.req.query('month')?.trim();
    const sql = month
      ? `SELECT * FROM tbank_acquiring_registers WHERE month_key = ? ORDER BY report_date DESC LIMIT 90`
      : `SELECT * FROM tbank_acquiring_registers ORDER BY report_date DESC LIMIT 90`;
    const res = month
      ? await c.env.DB.prepare(sql).bind(month).all()
      : await c.env.DB.prepare(sql).all();
    return ok(c, { registers: res.results ?? [] });
  } catch (e) {
    return fail(c, 500, [{ code: 'tbank_registers_error', message: e instanceof Error ? e.message : String(e) }]);
  }
});

// POST /api/inbox/backfill-finance-feeds — ingest Detmir, Wio VAT, and VN e-invoice/SPX feeds.
inbox.post('/backfill-finance-feeds', async (c) => {
  try {
    const body = await c.req.json<{ days?: number }>().catch(() => ({}));
    const res = await backfillFinanceFeeds(c.env, body?.days ?? 60);
    return ok(c, res);
  } catch (e) {
    return fail(c, 500, [{ code: 'backfill_finance_feeds_error', message: e instanceof Error ? e.message : String(e) }]);
  }
});

// GET /api/inbox/finance-feeds — list ingested Detmir / Wio VAT / VN finance feeds.
inbox.get('/finance-feeds', async (c) => {
  try {
    const entity = c.req.query('entity')?.trim().toUpperCase();
    const source = c.req.query('source')?.trim();
    const conds: string[] = [];
    const binds: string[] = [];
    if (entity) { conds.push('entity_code = ?'); binds.push(entity); }
    if (source) { conds.push('source_key = ?'); binds.push(source); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const rowsRes = await c.env.DB.prepare(
      `SELECT * FROM email_finance_feeds ${where} ORDER BY email_date DESC, created_at DESC LIMIT 100`
    ).bind(...binds).all();
    const countsRes = await c.env.DB.prepare(
      `SELECT source_key, entity_code, COUNT(*) AS cnt FROM email_finance_feeds GROUP BY source_key, entity_code`
    ).all();
    return ok(c, {
      feeds: rowsRes.results ?? [],
      counts_by_source: countsRes.results ?? [],
    });
  } catch (e) {
    return fail(c, 500, [{ code: 'finance_feeds_error', message: e instanceof Error ? e.message : String(e) }]);
  }
});

// =============================================================================
// GET /api/inbox/_diag — diagnostic: test if Worker can reach emailer-bridge
// =============================================================================
inbox.get('/_diag', async (c) => {
  const start = Date.now();
  const result: any = { steps: [] };
  try {
    const r = await c.env.EMAILER.fetch('https://emailer/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'find', query: 'has:attachment newer_than:1d invoice', max_results: 1 }),
    });
    result.steps.push({ stage: 'fetch_emailer', ok: r.ok, status: r.status, ms: Date.now() - start });
    const data: any = await r.json();
    result.steps.push({ stage: 'parse_json', success: data?.success, total: data?.total_found, error: data?.error });
  } catch (e: any) {
    result.steps.push({ stage: 'exception', message: String(e?.message || e), name: e?.name });
  }
  result.total_ms = Date.now() - start;
  result.has_deepseek_key = !!c.env.DEEPSEEK_API_KEY;
  result.has_emailer_binding = !!c.env.EMAILER;
  return ok(c, result);
});

// =============================================================================
// POST /api/inbox/run-ingestion — manually trigger the daily cron ingestion

// =============================================================================
// POST /api/inbox/find-debug  — diagnostic: raw Gmail search via emailer-bridge
// Body: { query: string, max_results?: number }
// Returns whatever emailer-bridge returns. No DB writes, no DeepSeek calls.
// Used to debug "is this email even reaching dasexperten@gmail.com?"
// =============================================================================
inbox.post('/find-debug', async (c) => {
  try {
    const body = await c.req.json<{ query: string; max_results?: number }>();
    if (!body?.query) return fail(c, 400, [{ code: 'bad_request', message: 'query required' }]);
    const r = await (c.env as any).EMAILER.fetch('https://emailer/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'find', query: body.query, max_results: body.max_results ?? 20 }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await r.text();
    let parsed: any; try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    return ok(c, { http_status: r.status, query: body.query, response: parsed });
  } catch (e) {
    return fail(c, 500, [{ code: 'find_debug_error', message: e instanceof Error ? e.message : String(e) }]);
  }
});

// =============================================================================
// Same code path the cron uses (03:00 МСК daily). Useful for:
//   - Testing pipeline changes without waiting for next cron tick
//   - Forcing a fresh check after a known invoice arrived in Gmail
//   - End-to-end smoke test from /inbox UI "Refresh from Gmail" button
inbox.post('/run-ingestion', async (c) => {
  // Run in background via waitUntil — long Claude vision calls per PDF
  // exceed the synchronous HTTP response budget. Caller gets immediate ack;
  // results land in invoice_inbox table for polling.
  c.executionCtx.waitUntil(
    runInboxIngestion(c.env).then(
      (stats) => console.log('[inbox-cron:async] done:', JSON.stringify(stats)),
      (e) => console.error('[inbox-cron:async] failed:', e),
    ),
  );
  return ok(c, { started: true, message: 'Ingestion running in background — poll invoice_inbox table for results' });
});

// Sync diagnostic: runs the full ingestion inline + returns stats. Caps at the
// regular SOFT_BUDGET_MS so it can return within HTTP response window.
inbox.post('/run-ingestion-sync', async (c) => {
  try {
    const t0 = Date.now();
    const stats = await runInboxIngestion(c.env);
    return ok(c, { duration_ms: Date.now() - t0, stats });
  } catch (e) {
    return fail(c, 500, [{ code: 'ingestion_error', message: e instanceof Error ? e.message : String(e), stack: (e as any)?.stack?.slice(0,500) }]);
  }
});

// =============================================================================
// POST /api/inbox/ingest-one — diagnostic: synchronously process ONE PDF.
// Body: { message_id: string, attachment_name: string }
// Pipeline: download_attachment via bridge → fetchPdf from R2 → classifyViaClaude
// (with deepseek fallback). Returns FULL trace inline — no DB writes. Useful
// for pinpointing whether Claude vision is extracting amounts correctly.
// =============================================================================
inbox.post('/ingest-one', async (c) => {
  try {
    const body = await c.req.json<{ message_id: string; attachment_name: string }>();
    if (!body?.message_id || !body?.attachment_name) {
      return fail(c, 400, [{ code: 'bad_request', message: 'message_id + attachment_name required' }]);
    }
    const trace: any = { steps: [] };

    // Step 1: download_attachment via EMAILER service binding (direct fetch to
    // worker URL fails with Cloudflare error 1042 — same-account Worker hops
    // must use service bindings, not public URLs)
    trace.steps.push('1: calling bridge download_attachment via EMAILER binding');
    const dlResp = await c.env.EMAILER.fetch('https://emailer/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'download_attachment', message_id: body.message_id, attachment_name: body.attachment_name }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!dlResp.ok) {
      const txt = await dlResp.text();
      trace.bridge_error = { http: dlResp.status, body: txt.slice(0, 500) };
      return ok(c, trace);
    }
    const dl: any = await dlResp.json();
    trace.bridge_result = { success: dl.success, r2_url: dl.r2_url, sha256: dl.sha256, size: dl.size_bytes };
    if (!dl.r2_url) return ok(c, trace);

    // Step 2: fetch the PDF from R2
    trace.steps.push('2: fetching PDF buffer from R2');
    const buf = await fetchPdf(dl.r2_url);
    if (!buf) {
      trace.r2_fetch_failed = true;
      return ok(c, trace);
    }
    trace.pdf_size_bytes = buf.byteLength;

    // Step 3: classifyViaClaude
    const ctx = { from: '', subject: '', filename: body.attachment_name, snippet: '' };
    trace.steps.push('3: calling classifyViaClaude');
    const t0 = Date.now();
    let claudeOut: any = null;
    let claudeErr: string | null = null;
    try {
      claudeOut = await classifyViaClaude(c.env, buf, ctx);
    } catch (e) {
      claudeErr = e instanceof Error ? e.message : String(e);
    }
    trace.claude = { duration_ms: Date.now() - t0, result: claudeOut, error: claudeErr };

    // Step 4: also try DeepSeek for comparison (with empty text since we can't extract)
    if (!claudeOut) {
      trace.steps.push('4: falling back to deepseek (no text extraction)');
      const t1 = Date.now();
      let dsOut: any = null;
      let dsErr: string | null = null;
      try {
        dsOut = await deepseekClassify(c.env, '(no extraction, classify by filename)', ctx);
      } catch (e) {
        dsErr = e instanceof Error ? e.message : String(e);
      }
      trace.deepseek = { duration_ms: Date.now() - t1, result: dsOut, error: dsErr };
    }

    // Step 5 (if dryRun !== true): actually insert into invoice_inbox to test
    // the full write path. Defaults to true so casual calls don't pollute DB.
    const dryRun = body.dryRun !== false;
    trace.dry_run = dryRun;
    const extracted = claudeOut || trace.deepseek?.result;
    if (!dryRun && extracted) {
      trace.steps.push('5: inserting into invoice_inbox');
      const r2Key = dl.r2_url.includes('.r2.dev/') ? dl.r2_url.split('.r2.dev/')[1] : dl.r2_url;
      const candidate = {
        thread_id: dl.sha256 || body.message_id,  // placeholder so dedup doesn't kill it
        subject: '',
        from: 'buh2@inter-freight.ru',
        snippet: '',
        filename: body.attachment_name,
        r2_url: dl.r2_url,
        r2_key: r2Key,
        mime_type: 'application/pdf',
        is_watchlist: true,
        watchlist_sender: 'buh2@inter-freight.ru',
      };
      try {
        // Inline insert via raw SQL to avoid pulling in private insertInbox
        const id = `iib_${Math.random().toString(36).slice(2, 14)}`;
        const now = Math.floor(Date.now() / 1000);
        await c.env.DB.prepare(`
          INSERT INTO invoice_inbox (
            id, source_type, gmail_message_id, gmail_thread_id, email_subject, email_from, email_received_at,
            attachment_filename, attachment_r2_key, attachment_content_type, attachment_text_extracted,
            classification, classification_confidence, status,
            extracted_vendor_name, extracted_vendor_inn, extracted_vendor_country, extracted_vendor_address,
            extracted_invoice_no, extracted_invoice_date,
            extracted_amount, extracted_currency,
            extracted_buyer_entity, extracted_service_category, extracted_service_subtype, extracted_shipment_ref,
            notes, created_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        `).bind(
          id, 'gmail', body.message_id, dl.sha256 || body.message_id, '', 'buh2@inter-freight.ru', now,
          body.attachment_name, r2Key, 'application/pdf', '',
          (extracted.classification === 'unclear' ? 'pending' : extracted.classification) || 'pending',
          extracted.confidence || null, 'needs_review',
          extracted.vendor_name || null, extracted.vendor_tax_id || null, extracted.vendor_country || null, extracted.vendor_address || null,
          extracted.invoice_no || null, extracted.invoice_date || null,
          extracted.amount_total || null, extracted.currency || null,
          extracted.buyer_entity || null, extracted.service_category || null, extracted.service_subtype || null, extracted.shipment_ref || null,
          `[WATCHLIST: buh2@inter-freight.ru] ${extracted.notes || ''}`.slice(0, 1000),
          now,
        ).run();
        trace.inserted_id = id;
      } catch (insErr) {
        trace.insert_error = insErr instanceof Error ? insErr.message : String(insErr);
      }
    }

    return ok(c, trace);
  } catch (e) {
    return fail(c, 500, [{ code: 'ingest_one_error', message: e instanceof Error ? e.message : String(e) }]);
  }
});

// =============================================================================
// POST /api/inbox/telegram/run-once — manually trigger Telegram inbox ingestion
// =============================================================================
// Same code path the */15 cron uses. Useful for testing the pipeline without
// waiting for the next tick. Pulls media from registered telegram_contact
// sources, classifies via DeepSeek, inserts into invoice_inbox.
inbox.post('/telegram/run-once', async (c) => {
  // Optional ?offset_id=N — pull older messages starting before this tg_msg_id.
  // Useful for backfilling history (the cron path uses HWM auto-tracking).
  const offsetParam = c.req.query('offset_id');
  const opts = offsetParam
    ? { offsetId: parseInt(offsetParam, 10), ignoreHwm: true }
    : undefined;
  try {
    const { runInboxIngestionTelegram } = await import('../lib/inbox-ingestion-telegram');
    const stats = await runInboxIngestionTelegram(c.env, opts);
    return ok(c, stats);
  } catch (e) {
    return fail(c, 500, [{ code: 'tg_ingestion_error', message: e instanceof Error ? e.message : String(e) }]);
  }
});

// =============================================================================
// GET /api/inbox/:id/match-preview
// Runs the auto-matcher on a single inbox row and returns the suggested
// operation + confidence WITHOUT attaching. Diagnostic/preview only.
// =============================================================================
inbox.get('/:id/match-preview', async (c) => {
  const id = c.req.param('id');
  try {
    const row = await c.env.DB.prepare(
      `SELECT id, classification, extracted_vendor_name, extracted_vendor_inn,
              extracted_vendor_email, extracted_invoice_no, extracted_invoice_date,
              extracted_our_invoice_ref, extracted_currency, extracted_amount,
              extracted_buyer_entity, attachment_text_extracted, matched_partner_id
         FROM invoice_inbox
        WHERE id = ? AND deleted_at IS NULL`
    ).bind(id).first<any>();
    if (!row) return fail(c, 404, [{ code: 'inbox_not_found', message: `Inbox row ${id} not found` }]);

    const match = await findMatchingOperation(row, c.env);
    return ok(c, {
      inbox_id: id,
      classification: row.classification,
      threshold: thresholdFor(row.classification),
      match,
    });
  } catch (e) {
    return fail(c, 500, [{ code: 'match_preview_error', message: e instanceof Error ? e.message : String(e) }]);
  }
});

// =============================================================================
// GET /api/inbox — list invoice_inbox rows
// =============================================================================
// Query params:
//   status — filter by status (default: not_resolved → all except auto_created/manual_confirmed/manual_rejected)
//   limit  — default 50
inbox.get('/', async (c) => {
  const statusFilter = c.req.query('status') ?? 'open';
  const limit = Math.min(200, Number(c.req.query('limit') ?? 50));

  let where = 'WHERE deleted_at IS NULL';
  const params: (string | number)[] = [];

  if (statusFilter === 'open') {
    where += " AND status IN ('queued','processed','needs_partner_link','needs_review')";
  } else if (statusFilter === 'resolved') {
    where += " AND status IN ('auto_created','auto_attached','manual_confirmed','manual_rejected')";
  } else if (statusFilter && statusFilter !== 'all') {
    where += ' AND status = ?';
    params.push(statusFilter);
  }

  try {
    const rows = await c.env.DB.prepare(
      `SELECT i.id, i.source_type,
              i.gmail_message_id, i.email_from, i.email_subject, i.email_received_at, i.email_snippet,
              i.telegram_chat_id, i.telegram_msg_id, i.telegram_topic_id,
              i.telegram_sender_username, i.telegram_received_at, i.telegram_source_ref_id,
              i.attachment_filename, i.attachment_r2_key, i.attachment_content_type,
              i.classification, i.classification_confidence,
              i.extracted_vendor_name, i.extracted_vendor_inn, i.extracted_invoice_no,
              i.extracted_invoice_date, i.extracted_period, i.extracted_currency,
              i.extracted_amount, i.extracted_line_items_json,
              i.extracted_vendor_email, i.extracted_vendor_country, i.extracted_vendor_address,
              i.extracted_bank_name, i.extracted_bank_account, i.extracted_iban, i.extracted_swift,
              i.extracted_service_category, i.extracted_buyer_entity,
              i.status, i.matched_partner_id, i.created_operation_id, i.created_payment_id, i.notes,
              i.suggested_operation_id, i.suggested_match_confidence, i.suggested_match_reason,
              i.created_at, i.processed_at, i.resolved_at,
              co.reference AS created_operation_reference,
              so.reference AS suggested_operation_reference
       FROM invoice_inbox i
       LEFT JOIN operations co ON co.id = i.created_operation_id
       LEFT JOIN operations so ON so.id = i.suggested_operation_id
       ${where.replace(/WHERE deleted_at/g, 'WHERE i.deleted_at').replace(/AND status/g, 'AND i.status')}
       ORDER BY COALESCE(i.email_received_at, i.telegram_received_at) DESC, i.created_at DESC
       LIMIT ?`
    ).bind(...params, limit).all();

    return ok(c, {
      total_count: rows.results?.length ?? 0,
      filter: statusFilter,
      items: (rows.results ?? []).map((r: any) => ({
        ...r,
        line_items: (() => {
          try { return r.extracted_line_items_json ? JSON.parse(r.extracted_line_items_json) : null; }
          catch { return null; }
        })(),
      })),
    });
  } catch (e) {
    return fail(c, 500, [{ code: 'inbox_db_error', message: e instanceof Error ? e.message : 'Unknown error' }]);
  }
});

// =============================================================================
// POST /api/inbox/:id/confirm — Yes button: create partner (if needed) + operation
// =============================================================================
// Body (optional overrides):
//   { partner_legal_name?: string, partner_country?: string, partner_tax_id?: string,
//     amount?: number, currency?: string, vendor_entity?: 'DEE'|'DEI'|'DEASEAN'|'DEC' }
// Default values come from extracted_* fields.
inbox.post('/:id/confirm', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));

  try {
    const row = await c.env.DB.prepare(
      'SELECT * FROM invoice_inbox WHERE id = ? AND deleted_at IS NULL'
    ).bind(id).first<any>();

    if (!row) return fail(c, 404, [{ code: 'inbox_not_found', message: 'Inbox row not found' }]);
    if (row.status === 'manual_confirmed' || row.status === 'auto_created') {
      return fail(c, 400, [{ code: 'already_resolved', message: `Already resolved as ${row.status}` }]);
    }

    const now = Math.floor(Date.now() / 1000);

    // Resolve target partner — either matched, or create one
    let partnerId: string = row.matched_partner_id;
    let partnerCreated = false;
    let partnerKind: string = 'service_provider';

    if (!partnerId) {
      // Need to create a service vendor partner
      const legalName = String(body.partner_legal_name ?? row.extracted_vendor_name ?? 'Unknown vendor');
      const country = String(body.partner_country ?? row.extracted_vendor_country ?? '').trim();
      const taxId = String(body.partner_tax_id ?? row.extracted_vendor_inn ?? '').trim();
      const email = String(row.extracted_vendor_email ?? '').trim();
      const city = String(row.extracted_vendor_address ?? '').trim();
      const bankName = String(row.extracted_bank_name ?? '').trim();
      const iban = String(row.extracted_iban ?? '').trim();
      const swift = String(row.extracted_swift ?? '').trim();
      const bankAccount = String(row.extracted_bank_account ?? '').trim();
      const serviceCategory = String(row.extracted_service_category ?? '').trim();

      // Pre-check 1: reject bank names that leaked through as vendor names
      // (LLM parser sometimes pulls the receiving bank's name from the
      // payment-instructions block of an invoice). Banks belong in
      // bank_providers, never in partners.
      if (await isBankProviderName(c.env.DB, legalName)) {
        return fail(c, 422, [{
          code: 'extracted_vendor_is_bank',
          message: `Extracted vendor name "${legalName}" matches a registered bank provider. ` +
            `This is a payment-routing artefact from the invoice. ` +
            `Please re-check the parsed data and supply the actual vendor name or partner_id.`,
        }]);
      }

      // Pre-check 2: dedup by name. If a partner with this name already
      // exists (live, any kind), reuse it. Prevents 4-Accuvat-rows-in-2-min
      // incidents from repeated invoice confirms.
      const existing = await findExistingPartnerByName(c.env.DB, legalName);
      if (existing) {
        partnerId = existing.id;
        partnerKind = existing.kind || 'service_provider';
      } else {
        // Brand new vendor — readable id, never opaque prt_${uuid16}.
        const newId = await generateReadablePartnerId(c.env.DB, legalName);
        partnerId = newId;
        const slug = newId; // mirror id for consistency
        const tradeName = legalName.length > 60 ? legalName.slice(0, 60) : legalName;

        await c.env.DB.prepare(
          `INSERT INTO partners (
          id, trade_name, legal_name, country, city, tax_id, slug, email,
          partner_type, role, status, kind,
          currency, modes,
          bank_name, iban, swift_bic, bank_notes,
          notes,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'other', 'vendor', 'active', 'service_provider',
                  ?, '["service"]',
                  ?, ?, ?, ?,
                  ?, ?, ?)`
      ).bind(
        partnerId, tradeName, legalName,
        country || null, city || null,
        taxId || null, slug,
        email || null,
        row.extracted_currency || null,
        bankName || null,
        iban || null,
        swift || null,
        bankAccount ? `A/C ${bankAccount}` : null,
        serviceCategory ? `Service category: ${serviceCategory}` : null,
        now, now,
      ).run();
        partnerCreated = true;
        partnerKind = 'service_provider';
      }
    }

    // Create service operation
    const operationId = `op_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const amount = Number(body.amount ?? row.extracted_amount);
    const currency = String(body.currency ?? row.extracted_currency ?? 'USD');
    const opDate = row.extracted_invoice_date
      ? Math.floor(new Date(row.extracted_invoice_date).getTime() / 1000)
      : now;

    // Discover operations columns dynamically — schema may have evolved
    const cols = await c.env.DB.prepare(
      "SELECT name FROM pragma_table_info('operations')"
    ).all<{name: string}>();
    const colSet = new Set((cols.results ?? []).map((c) => c.name));

    // Determine which entity (DEE/DEI/DEASEAN/DEC) is the buyer.
    //
    // RAIL 4 (2026-05-27) priority chain:
    //   1. operation_document_sources.buyer_entity_id — source-bound override.
    //      The chat itself knows its entity (F4 Lyubertsy chat → DEE).
    //   2. body.our_company_id — explicit caller override.
    //   3. row.extracted_buyer_entity — LLM-extracted hint.
    //   4. 'dei' — final fallback.
    //
    // Previously priority started at (2), which meant every confirm of a
    // source-bound chat had to pass our_company_id by hand or risk landing
    // the operation in the wrong entity.
    let sourceEntity: string | null = null;
    const sourceRefId = row.telegram_source_ref_id || row.gmail_thread_id;
    if (row.telegram_source_ref_id) {
      const src = await c.env.DB.prepare(
        `SELECT buyer_entity_id FROM operation_document_sources WHERE id = ?`
      ).bind(row.telegram_source_ref_id).first<{ buyer_entity_id: string | null }>();
      if (src?.buyer_entity_id) sourceEntity = src.buyer_entity_id;
    }
    const buyerHint = (
      sourceEntity ??
      body.our_company_id ??
      row.extracted_buyer_entity ??
      'DEI'
    ).toString().toLowerCase();
    const validEntities = ['dee', 'dei', 'dasean', 'dec'];
    const ourCompanyId = validEntities.includes(buyerHint) ? buyerHint : 'dei';

    // operation_type: this inbox path only ever creates SERVICE vendor invoices
    // (the partner is created/matched as a service provider, and the note below
    // is hardcoded "Service vendor invoice"). The schema CHECK now allows
    // 'service' (operations.operation_type IN sale/purchase/transfer/service/tax),
    // so we record these as 'service' — not 'purchase'. A DB trigger
    // (trg_operations_track_sync_*) then auto-sets operation_track='service'.
    // Earlier this was hardcoded 'purchase' only because the old CHECK lacked
    // 'service'; that misclassified non-'service_provider' kinds such as 3PL
    // logistics partners (e.g. F4 Lyubertsy) as goods purchases.
    const opType = 'service';

    // Reference format for service operations from inbox:
    //   {PARTNER_ABBR}-{YYYYMMDD}-{INVOICE_NO}
    // Example: AK-20260521-986 (Alfa Klass, 21 May 2026, invoice 986).
    // This makes a service operation self-describing — who issued the bill,
    // when, and which paper. PARTNER_ABBR comes from partners.abbreviation.
    // The standard ENTITY-YYMMDDXX format (DEE-26052101) is for our outbound
    // sales/transfers, not for inbound vendor service invoices.
    //
    // Fallback chain:
    //   1. Partner.abbreviation + invoice date + invoice no — preferred
    //   2. Partner.abbreviation + invoice date + sequential counter — no inv #
    //   3. PARTNER_ID-YYYYMMDD-N — partner has no abbreviation
    //   4. INBOX-{8 chars} — final safety net
    let reference: string;
    const partnerRow = await c.env.DB.prepare(
      'SELECT abbreviation FROM partners WHERE id = ?'
    ).bind(partnerId).first<{ abbreviation: string | null }>();
    const partnerAbbr = (partnerRow?.abbreviation || partnerId).toUpperCase();
    const yyyymmdd = (() => {
      const d = new Date(opDate * 1000);
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(d.getUTCDate()).padStart(2, '0');
      return `${y}${m}${dd}`;
    })();
    const invoiceNo = (row.extracted_invoice_no || '').toString().trim();
    if (invoiceNo) {
      const candidate = `${partnerAbbr}-${yyyymmdd}-${invoiceNo}`;
      // Avoid collision: append -A/-B/-C... if reference is taken.
      const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      const existingHit = await c.env.DB.prepare(
        'SELECT reference FROM operations WHERE reference = ? AND deleted_at IS NULL'
      ).bind(candidate).first();
      if (!existingHit) {
        reference = candidate;
      } else {
        let suffixIdx = 0;
        let probe = `${candidate}-${ALPHABET[suffixIdx]}`;
        while (await c.env.DB.prepare(
          'SELECT reference FROM operations WHERE reference = ? AND deleted_at IS NULL'
        ).bind(probe).first() && suffixIdx < 25) {
          suffixIdx += 1;
          probe = `${candidate}-${ALPHABET[suffixIdx]}`;
        }
        reference = probe;
      }
    } else {
      reference = `${partnerAbbr}-${yyyymmdd}-${id.slice(-6)}`;
    }

    // Build minimal valid INSERT — only columns we know exist
    const fields: string[] = ['id', 'partner_id', 'operation_type', 'our_company_id', 'operation_date', 'status', 'currency', 'total_amount', 'created_at', 'updated_at'];
    const values: any[] = [operationId, partnerId, opType, ourCompanyId, opDate, 'issued', currency, amount, now, now];

    if (colSet.has('reference'))         { fields.push('reference');         values.push(reference); }
    if (colSet.has('notes'))             { fields.push('notes');             values.push(`Service vendor invoice from invoice_inbox ${id}: ${row.email_subject || ''}`.slice(0, 500)); }

    const placeholders = fields.map(() => '?').join(',');
    await c.env.DB.prepare(
      `INSERT INTO operations (${fields.join(',')}) VALUES (${placeholders})`
    ).bind(...values).run();

    // Create operation_attachment for the invoice PDF (so chips light up).
    // Without this row, has_invoice_attachment = false and the Service /
    // Documents chips stay grey even though the PDF lives in R2.
    // For partners with partner_acceptance_required=0 (subscription model:
    // accounting, rent, hosting, banking), this single attachment also
    // satisfies the Service-provided chip — see service-status-bar.tsx.
    const R2_PUBLIC_BASE = 'https://pub-0e2fb2d28ea9408bbaa1bdd64b3bf256.r2.dev/';
    const fileUrl = row.attachment_r2_key ? `${R2_PUBLIC_BASE}${row.attachment_r2_key}` : null;
    const docDate = row.extracted_invoice_date
      ? Math.floor(new Date(row.extracted_invoice_date).getTime() / 1000)
      : null;
    const attachmentId = `att_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    try {
      await c.env.DB.prepare(
        `INSERT INTO operation_attachments (
           id, operation_id, direction, kind,
           doc_number, doc_date, amount, currency, issuer,
           file_url, parsed_from, source_ref_id, notes,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        attachmentId,
        operationId,
        'incoming',
        'invoice',
        row.extracted_invoice_no || null,
        docDate,
        row.extracted_amount || null,
        row.extracted_currency || null,
        row.extracted_vendor_name || null,
        fileUrl,
        'inbox',
        id,
        `Auto-attached on operation create from inbox ${id}`,
        now,
        now,
      ).run();
    } catch (e) {
      console.error('[inbox] attachment insert failed (non-fatal):', e);
    }

    // Update invoice_inbox row → manual_confirmed
    await c.env.DB.prepare(
      `UPDATE invoice_inbox
       SET status = 'manual_confirmed',
           matched_partner_id = ?,
           created_operation_id = ?,
           resolved_at = ?
       WHERE id = ?`
    ).bind(partnerId, operationId, now, id).run();

    // Auto-allocate any awaiting bank_tx that match this new operation
    // (forward trigger: invoice arrived → attach parked payments)
    let allocatedCount = 0;
    try {
      const alloc = await allocateAwaitingTxToOperation(c.env, operationId);
      allocatedCount = alloc.attached_count;
    } catch (e) {
      console.error('[inbox] allocator failed (non-fatal):', e);
    }

    // Reverse-link sibling PDFs from inbox (e.g. сёт/акт/УПД bundles).
    // Same invoice number often appears as 3 separate PDFs in F4 chat.
    // This pulls the missing siblings in one go.
    let siblingCount = 0;
    try {
      const { attachRelatedInboxPdfsToOperation } = await import('../lib/inbox-auto-match');
      const r = await attachRelatedInboxPdfsToOperation(c.env, operationId);
      siblingCount = r.attached_count;
    } catch (e) {
      console.error('[inbox] reverse-link siblings failed (non-fatal):', e);
    }

    return ok(c, {
      id,
      partner_id: partnerId,
      partner_created: partnerCreated,
      operation_id: operationId,
      reference,
      amount,
      currency,
      attachment_id: attachmentId,
      auto_allocated_bank_tx: allocatedCount,
      auto_attached_sibling_pdfs: siblingCount,
    });
  } catch (e) {
    return fail(c, 500, [{ code: 'inbox_confirm_error', message: e instanceof Error ? e.message : String(e) }]);
  }
});

// =============================================================================
// POST /api/inbox/:id/reject — No button: mark as not relevant, no operation
// =============================================================================
inbox.post('/:id/reject', async (c) => {
  const id = c.req.param('id');
  const now = Math.floor(Date.now() / 1000);

  try {
    const row = await c.env.DB.prepare(
      'SELECT id, status FROM invoice_inbox WHERE id = ? AND deleted_at IS NULL'
    ).bind(id).first<any>();
    if (!row) return fail(c, 404, [{ code: 'inbox_not_found', message: 'Inbox row not found' }]);

    await c.env.DB.prepare(
      `UPDATE invoice_inbox
       SET status = 'manual_rejected', resolved_at = ?
       WHERE id = ?`
    ).bind(now, id).run();

    return ok(c, { id, status: 'manual_rejected' });
  } catch (e) {
    return fail(c, 500, [{ code: 'inbox_reject_error', message: e instanceof Error ? e.message : String(e) }]);
  }
});

// =============================================================================
// POST /api/inbox/:id/attach-to-operation
// Attaches the inbox attachment (PDF in R2) to an EXISTING operation as an
// operation_attachment row. Unlike /confirm, this does NOT create a new
// operation or partner — it just links the incoming document to an op the
// user already has.
//
// Body:
//   operation_id (required) — target operation
//   direction (optional, default 'incoming') — 'incoming' | 'outgoing'
//   kind (optional) — defaults to inbox classification (commercial_invoice,
//                     packing_list, certificate, contract, freight_invoice, other)
//   notes (optional) — free-text override
// =============================================================================
inbox.post('/:id/attach-to-operation', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const now = Math.floor(Date.now() / 1000);

  if (!body.operation_id || typeof body.operation_id !== 'string') {
    return fail(c, 400, [{ code: 'missing_operation_id', message: 'operation_id is required' }]);
  }

  try {
    // 1. Load the inbox row.
    const row = await c.env.DB.prepare(
      `SELECT id, status, attachment_filename, attachment_r2_key, attachment_content_type,
              email_subject, email_from, classification, extracted_vendor_name,
              extracted_invoice_no, extracted_invoice_date, extracted_amount,
              extracted_currency, matched_partner_id, created_operation_id
         FROM invoice_inbox
        WHERE id = ? AND deleted_at IS NULL`
    ).bind(id).first<any>();

    if (!row) return fail(c, 404, [{ code: 'inbox_not_found', message: 'Inbox row not found' }]);
    if (row.status === 'manual_confirmed' || row.status === 'auto_created') {
      return fail(c, 409, [{
        code: 'already_resolved',
        message: `Inbox row already resolved as ${row.status} (operation ${row.created_operation_id ?? '—'})`,
      }]);
    }

    // 2. Verify the target operation exists and is not deleted.
    const op = await c.env.DB.prepare(
      'SELECT id, reference, status FROM operations WHERE id = ? AND deleted_at IS NULL'
    ).bind(body.operation_id).first<{ id: string; reference: string | null; status: string }>();
    if (!op) {
      return fail(c, 404, [{ code: 'operation_not_found', message: `Operation ${body.operation_id} not found` }]);
    }

    // 3. Map inbox classification → operation_attachments.kind.
    // Allowed kinds: commercial_invoice, packing_list, certificate, contract,
    // freight_invoice, service_invoice, customs_declaration, payment_proof, other.
    const KIND_MAP: Record<string, string> = {
      commercial_invoice: 'commercial_invoice',
      packing_list: 'packing_list',
      certificate: 'certificate',
      contract: 'contract',
      freight_invoice: 'freight_invoice',
      service_invoice: 'service_invoice',
      customs_declaration: 'customs_declaration',
      payment_proof: 'payment_proof',
    };
    const kind = (body.kind && typeof body.kind === 'string')
      ? body.kind
      : (KIND_MAP[row.classification] ?? 'other');
    const direction = (body.direction === 'outgoing') ? 'outgoing' : 'incoming';

    // 4. Build the public R2 URL for the file (R2 public bucket).
    const R2_PUBLIC_BASE = 'https://pub-0e2fb2d28ea9408bbaa1bdd64b3bf256.r2.dev/';
    const fileUrl = row.attachment_r2_key ? `${R2_PUBLIC_BASE}${row.attachment_r2_key}` : null;

    // 5. Insert the attachment row.
    const attachmentId = `att_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const docDate = row.extracted_invoice_date
      ? Math.floor(new Date(row.extracted_invoice_date).getTime() / 1000)
      : null;
    const notes = (typeof body.notes === 'string' && body.notes.trim())
      ? body.notes.trim()
      : `From email: ${row.email_subject || '(no subject)'} · ${row.email_from || ''}`.slice(0, 500);

    await c.env.DB.prepare(
      `INSERT INTO operation_attachments (
         id, operation_id, direction, kind,
         doc_number, doc_date, amount, currency, issuer,
         file_url, parsed_from, source_ref_id, notes,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      attachmentId,
      body.operation_id,
      direction,
      kind,
      row.extracted_invoice_no || null,
      docDate,
      row.extracted_amount || null,
      row.extracted_currency || null,
      row.extracted_vendor_name || null,
      fileUrl,
      'inbox',
      id,
      notes,
      now,
      now,
    ).run();

    // 6. Mark inbox as resolved — link to the existing operation.
    await c.env.DB.prepare(
      `UPDATE invoice_inbox
         SET status = 'manual_confirmed',
             created_operation_id = ?,
             resolved_at = ?
       WHERE id = ?`
    ).bind(body.operation_id, now, id).run();

    return ok(c, {
      id,
      attachment_id: attachmentId,
      operation_id: body.operation_id,
      operation_reference: op.reference,
      kind,
      direction,
      file_url: fileUrl,
      status: 'manual_confirmed',
    });
  } catch (e) {
    return fail(c, 500, [{
      code: 'inbox_attach_error',
      message: e instanceof Error ? e.message : String(e),
    }]);
  }
});

// =============================================================================
// POST /api/inbox/:id/reclassify — re-run Claude Vision on R2 attachment to
// refresh extracted_* fields. Use when initial classification ran with empty
// text (image-only PDFs that returned nothing from regex stripper, leaving
// vendor_inn/amount NULL and the row stuck in needs_partner_link).
// =============================================================================
inbox.post('/:id/reclassify', async (c) => {
  const id = c.req.param('id');
  const now = Math.floor(Date.now() / 1000);

  try {
    const row = await c.env.DB.prepare(
      `SELECT id, source_type, status, attachment_filename, attachment_r2_key, attachment_content_type,
              telegram_sender_username, email_from, email_subject, email_snippet
         FROM invoice_inbox
        WHERE id = ? AND deleted_at IS NULL`
    ).bind(id).first<any>();

    if (!row) return fail(c, 404, [{ code: 'inbox_not_found', message: 'Inbox row not found' }]);
    if (!row.attachment_r2_key) {
      return fail(c, 400, [{ code: 'no_attachment', message: 'No R2 attachment to reclassify' }]);
    }

    // Fetch PDF from R2
    const obj = await c.env.DOCS.get(row.attachment_r2_key);
    if (!obj) {
      return fail(c, 404, [{ code: 'r2_object_missing', message: `R2 key not found: ${row.attachment_r2_key}` }]);
    }
    const buf = await obj.arrayBuffer();

    const isPdf = (row.attachment_content_type || '').includes('pdf') ||
                  (row.attachment_filename || '').toLowerCase().endsWith('.pdf');
    if (!isPdf) {
      return fail(c, 400, [{ code: 'not_pdf', message: 'Reclassify only supports PDFs' }]);
    }

    const extracted = await classifyViaClaude(c.env, buf, {
      from: row.telegram_sender_username || row.email_from || '',
      subject: row.email_subject || '',
      filename: row.attachment_filename || '',
      snippet: row.email_snippet || '',
    });

    if (!extracted) {
      return fail(c, 502, [{ code: 'claude_failed', message: 'Claude Vision returned null' }]);
    }

    let cls = extracted.classification;
    if (cls === 'unclear') cls = 'pending';

    const lineItemsJson = extracted.line_items ? JSON.stringify(extracted.line_items) : null;
    const reclassifyNote = extracted.notes
      ? `[reclassified ${new Date().toISOString().slice(0, 10)}] ${extracted.notes}`
      : `[reclassified ${new Date().toISOString().slice(0, 10)}]`;

    await c.env.DB.prepare(
      `UPDATE invoice_inbox
          SET classification = ?,
              classification_confidence = ?,
              extracted_vendor_name      = COALESCE(?, extracted_vendor_name),
              extracted_vendor_inn       = COALESCE(?, extracted_vendor_inn),
              extracted_invoice_no       = COALESCE(?, extracted_invoice_no),
              extracted_invoice_date     = COALESCE(?, extracted_invoice_date),
              extracted_period           = COALESCE(?, extracted_period),
              extracted_currency         = COALESCE(?, extracted_currency),
              extracted_amount           = COALESCE(?, extracted_amount),
              extracted_line_items_json  = COALESCE(?, extracted_line_items_json),
              extracted_vendor_email     = COALESCE(?, extracted_vendor_email),
              extracted_vendor_country   = COALESCE(?, extracted_vendor_country),
              extracted_vendor_address   = COALESCE(?, extracted_vendor_address),
              extracted_bank_name        = COALESCE(?, extracted_bank_name),
              extracted_bank_account     = COALESCE(?, extracted_bank_account),
              extracted_iban             = COALESCE(?, extracted_iban),
              extracted_swift            = COALESCE(?, extracted_swift),
              extracted_service_category = COALESCE(?, extracted_service_category),
              extracted_buyer_entity     = COALESCE(?, extracted_buyer_entity),
              notes = ?,
              processed_at = ?
       WHERE id = ?`
    ).bind(
      cls,
      extracted.confidence ?? null,
      extracted.vendor_name || null,
      extracted.vendor_tax_id || null,
      extracted.invoice_no || null,
      extracted.invoice_date || null,
      extracted.period || null,
      extracted.currency || null,
      extracted.amount_total ?? null,
      lineItemsJson,
      extracted.vendor_email || null,
      extracted.vendor_country || null,
      extracted.vendor_address || null,
      extracted.bank_name || null,
      extracted.bank_account || null,
      extracted.iban || null,
      extracted.swift || null,
      extracted.service_category || null,
      extracted.buyer_entity || null,
      reclassifyNote,
      now,
      id,
    ).run();

    // RAIL 2 (2026-05-27): now that we've refreshed extracted_amount via Claude
    // Vision, see if a bank tx already exists for this invoice_no — if its
    // amount disagrees, bank wins, we overwrite extracted_amount silently.
    let reconciled: any = null;
    try {
      reconciled = await reconcileInboxRowAgainstBankTx(c.env, id);
    } catch (e) {
      console.error('[reclassify] rail2 reconcile failed (non-fatal):', e);
    }

    return ok(c, {
      id,
      classification: cls,
      extracted: {
        vendor_name: extracted.vendor_name ?? null,
        vendor_tax_id: extracted.vendor_tax_id ?? null,
        invoice_no: extracted.invoice_no ?? null,
        invoice_date: extracted.invoice_date ?? null,
        currency: extracted.currency ?? null,
        amount_total: reconciled ? reconciled.new : (extracted.amount_total ?? null),
      },
      reconciled_with_bank_tx: reconciled,
    });
  } catch (e) {
    return fail(c, 500, [{
      code: 'reclassify_error',
      message: e instanceof Error ? e.message : String(e),
    }]);
  }
});

// =============================================================================
// POST /api/inbox/ingest-thread — "File" one email's documents into the ERP.
// Body: { thread_id }
// Pulls the thread (the bridge auto-resolves attachments to R2), classifies each
// PDF/CSV with Claude (DeepSeek fallback), inserts into invoice_inbox, then
// auto-matches to an operation — same path the daily cron uses, scoped to one email.
// =============================================================================
inbox.post('/ingest-thread', async (c) => {
  let body: { thread_id?: string };
  try { body = await c.req.json(); } catch { return fail(c, 400, [{ code: 'invalid_json', message: 'JSON body required' }]); }
  const threadId = body?.thread_id;
  if (!threadId) return fail(c, 400, [{ code: 'bad_request', message: 'thread_id required' }]);

  let thr: any;
  try {
    const r = await c.env.EMAILER.fetch('https://emailer/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'get_thread', thread_id: threadId }),
      signal: AbortSignal.timeout(90_000),
    });
    thr = await r.json();
  } catch (e) {
    return fail(c, 502, [{ code: 'bridge_unreachable', message: e instanceof Error ? e.message : String(e) }]);
  }
  if (!thr?.success) return fail(c, 502, [{ code: 'bridge_error', message: thr?.error || 'get_thread failed' }]);

  const subject: string = thr.subject || '';
  const filed: any[] = [];
  const classifiable = (mt: string, name: string) =>
    mt === 'application/pdf' || mt === 'text/plain' || mt === 'text/csv' || mt === 'application/csv' ||
    /\.(pdf|csv|txt)$/i.test(name || '');

  for (const m of thr.messages || []) {
    for (const att of m.attachments_resolved || []) {
      if (!att?.r2_url || !att?.filename) continue;
      const mime = (att.mime_type || '').toLowerCase();
      if (!classifiable(mime, att.filename)) continue;

      const dup = await c.env.DB.prepare(
        'SELECT 1 FROM invoice_inbox WHERE attachment_filename = ? AND gmail_thread_id = ? LIMIT 1'
      ).bind(att.filename, threadId).first();
      if (dup) { filed.push({ filename: att.filename, status: 'already_filed' }); continue; }

      const r2Key = att.r2_url.includes('.r2.dev/') ? att.r2_url.split('.r2.dev/')[1] : att.r2_url;
      const ctx = {
        thread_id: threadId,
        from: m.from || (thr.participants && thr.participants[0]) || '',
        subject,
        snippet: (m.body_plain || '').slice(0, 500),
        filename: att.filename,
        r2_url: att.r2_url,
        r2_key: r2Key,
        mime_type: mime || 'application/pdf',
      };

      const buf = await fetchPdf(ctx.r2_url);
      if (!buf) { filed.push({ filename: att.filename, status: 'download_failed' }); continue; }

      let text = '';
      if (ctx.mime_type === 'text/plain' || ctx.mime_type.includes('csv') || /\.(csv|txt)$/i.test(att.filename)) {
        text = new TextDecoder('utf-8', { fatal: false }).decode(buf).slice(0, 50000);
      }

      let extracted: any = null;
      if (ctx.mime_type === 'application/pdf') {
        try { extracted = await classifyViaClaude(c.env, buf, ctx); } catch { /* fall through to deepseek */ }
      }
      if (!extracted) extracted = await deepseekClassify(c.env, text, ctx);
      if (!extracted) { filed.push({ filename: att.filename, status: 'classify_failed' }); continue; }

      const isAutoReject =
        extracted.classification === 'sale_payment' ||
        extracted.classification === 'not_invoice' ||
        (extracted.classification === 'service' && extracted.service_category === 'Government / Tax' && !extracted.amount_total);
      const status = isAutoReject ? 'manual_rejected' : 'needs_partner_link';
      let cls = extracted.classification;
      if (cls === 'unclear') cls = 'pending';
      const notes = isAutoReject
        ? `Filed from Emailer; auto-rejected: ${extracted.classification}`
        : (extracted.notes || 'Filed from Emailer');

      const invId = await insertInbox(c.env, ctx, extracted, text, cls, status, notes);

      const item: any = {
        filename: att.filename,
        classification: cls,
        confidence: extracted.confidence ?? null,
        vendor: extracted.vendor_name || null,
        amount: extracted.amount_total ?? null,
        currency: extracted.currency || null,
        status: isAutoReject ? 'rejected' : 'filed',
        operation: null as string | null,
      };

      if (!isAutoReject) {
        try {
          const inboxRow = await c.env.DB.prepare(
            `SELECT id, classification, extracted_vendor_name, extracted_vendor_inn,
                    extracted_vendor_email, extracted_invoice_no, extracted_invoice_date,
                    extracted_our_invoice_ref, extracted_currency, extracted_amount,
                    extracted_buyer_entity, attachment_text_extracted, matched_partner_id,
                    extracted_shipment_ref, extracted_service_subtype,
                    attachment_r2_key, attachment_filename, email_subject, email_from
               FROM invoice_inbox WHERE id = ?`
          ).bind(invId).first<any>();
          if (inboxRow) {
            const match = await findMatchingOperation(inboxRow, c.env);
            const outcome = await applyMatchToInbox(inboxRow, match, c.env);
            if (outcome.kind === 'auto_attached') {
              item.status = 'attached';
              item.operation = `${outcome.match.operation_reference} (${Math.round(outcome.match.confidence * 100)}%)`;
            } else if (outcome.kind === 'suggested') {
              item.status = 'suggested';
              item.operation = `${outcome.match.operation_reference} (${Math.round(outcome.match.confidence * 100)}%)`;
            }
          }
        } catch { /* non-fatal — row stays needs_partner_link for manual link */ }
      }
      filed.push(item);
    }
  }

  return ok(c, { thread_id: threadId, count: filed.length, filed }, ['Thread filed into invoice inbox']);
});


export default inbox;


