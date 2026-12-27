// =============================================================================
// Bank statement parser — extract transactions from CSV/XLSX/PDF
// =============================================================================
//
// Used by:
//   1. /api/bank-statements/upload         — manual upload from /finance UI
//   2. runBankStatementIngestion (cron)    — auto-fetch from bank_statement_sources
//
// Pipeline:
//   1. Read file bytes (CSV/XLSX → text, PDF → Sonnet vision/text)
//   2. Send to Sonnet 5.6 (Claude subscription, OpenRouter in reserve) with a strict extraction prompt — pinned,
//      no DeepSeek fallback (financial documents, see CLAUDE.md rule 0d)
//   3. Validate & insert into bank_transactions
//      Idempotent via UNIQUE (company_bank_account_id, external_id)
//
// =============================================================================

import type { Env } from '../types';
import { autoMatchBankTransaction } from './bank-auto-match';
import { callPro } from './llm';


const EXTRACTION_PROMPT = `You are a bank statement parser. Extract every transaction into JSON.
Source may be a multi-line statement OR a single payment confirmation (e.g. Wio Transfer copy, Swift copy, payment advice) — in that case the result has exactly one transaction.

Output ONLY valid JSON, no prose, no markdown fences:
{
  "account_number": string | null,
  "currency": "RUB" | "USD" | "EUR" | "AED" | "CNY" | "VND" | "AMD" | "GBP",
  "period_from": "YYYY-MM-DD" | null,
  "period_to": "YYYY-MM-DD" | null,
  "transactions": [
    {
      "executed_at": "YYYY-MM-DD",
      "direction": "incoming" | "outgoing",
      "amount": number,
      "currency": string,
      "contragent_name": string | null,
      "contragent_inn": string | null,
      "contragent_account": string | null,
      "contragent_bank_name": string | null,
      "contragent_bank_bic": string | null,
      "payment_purpose": string | null,
      "external_doc_number": string | null,
      "external_id": string
    }
  ]
}

Rules:
- amount in MAJOR units (decimal numbers as-is, e.g. 272423.80 not 27242380). Do NOT multiply by 100.
- direction "incoming" = money received (credit). "outgoing" = money sent (debit).
- external_id MUST be unique within the file (use docNumber, transaction id, or hash of date+amount+name+purpose).
- payment_purpose: full text "Назначение платежа" or "Description" field.
- For VTB/Sberbank/Modulbank CSV/PDF: detect Дебет/Кредит, Сумма списания/Сумма зачисления.
- VTB PDF specifics: rows wrap across many physical lines. A new transaction begins where column 1 has a date. Use the foreign-currency column (CNY/USD/EUR) for amount when the account currency is non-RUB.
- For SWIFT MT103 routed through correspondent: contragent_name is the bank itself (БАНК ВТБ); the real beneficiary appears inside payment_purpose. Leave contragent_name as-is — narration-based matching handles the rest downstream.
- For UAE/international: detect IBAN, SWIFT, debit/credit, balance columns.
- Skip header/footer/balance lines — only real transaction rows.
- If currency mixed in file, set top-level currency to null and per-tx currency.`;

export interface ParsedTx {
  executed_at: string;
  direction: 'incoming' | 'outgoing';
  amount: number;
  currency: string;
  contragent_name: string | null;
  contragent_inn: string | null;
  contragent_account: string | null;
  contragent_bank_name: string | null;
  contragent_bank_bic: string | null;
  payment_purpose: string | null;
  external_doc_number: string | null;
  external_id: string;
}

export interface ParsedStatement {
  account_number: string | null;
  currency: string | null;
  period_from: string | null;
  period_to: string | null;
  transactions: ParsedTx[];
}

// =============================================================================
// Parse statement — sends text content to DeepSeek
// =============================================================================
export async function parseStatement(
  env: Env,
  fileText: string,
  filename: string
): Promise<ParsedStatement> {
  if (!env.DEEPSEEK_API_KEY) {
    throw new Error('DEEPSEEK_API_KEY not configured');
  }

  // Trim very long inputs to ~80KB (comfortable context margin)
  const trimmed = fileText.length > 80_000 ? fileText.slice(0, 80_000) : fileText;

  let content: string;
  try {
    const res = await callPro(
      [
        { role: 'system', content: EXTRACTION_PROMPT },
        { role: 'user', content: `Filename: ${filename}\n\nContents:\n${trimmed}` },
      ],
      { env, maxTokens: 16000, prefer: 'subscription', long: true },
    );
    content = res.text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '') || '{}';
  } catch (e) {
    throw new Error(`LLM call failed: ${e instanceof Error ? e.message : 'unknown'}`);
  }

  try {
    const parsed = JSON.parse(content) as ParsedStatement;
    parsed.transactions = parsed.transactions ?? [];
    return parsed;
  } catch (e) {
    // Salvage attempt: the model sometimes truncates output mid-transaction
    // when output exceeds max_tokens. Try cutting at the last complete `}` in
    // the `transactions` array, then closing the JSON cleanly.
    try {
      // Find the start of the transactions array
      const arrStart = content.indexOf('"transactions"');
      if (arrStart > 0) {
        const bracketStart = content.indexOf('[', arrStart);
        // Walk forward, tracking depth; collect complete top-level tx objects
        let depth = 0;
        let lastCompleteEnd = bracketStart;
        for (let i = bracketStart + 1; i < content.length; i++) {
          const ch = content[i];
          if (ch === '{') depth++;
          else if (ch === '}') {
            depth--;
            if (depth === 0) lastCompleteEnd = i;
          }
        }
        if (lastCompleteEnd > bracketStart) {
          const salvaged = content.slice(0, lastCompleteEnd + 1) + ']}';
          const parsed = JSON.parse(salvaged) as ParsedStatement;
          parsed.transactions = parsed.transactions ?? [];
          // Log how many we salvaged for visibility
          console.warn(`[bank-statement-parser] truncated response salvaged — recovered ${parsed.transactions.length} transactions`);
          return parsed;
        }
      }
    } catch {
      // fall through to throw original
    }
    const preview = content.slice(0, 500);
    const totalLen = content.length;
    throw new Error(`Bank statement parser returned invalid JSON (length=${totalLen}, preview): ${preview}`);
  }
}

// =============================================================================
// Insert parsed transactions into bank_transactions table
// =============================================================================
export interface InsertSummary {
  total: number;
  inserted: number;
  skipped: number;
  matched: number;   // statement line that a deposit entered earlier from e-mail already covers
  errors: number;
  account_id: string | null;
  account_match_method: 'exact' | 'currency_only' | 'none';
}

export async function insertTransactions(
  env: Env,
  parsed: ParsedStatement,
  options: { company_id?: string }
): Promise<InsertSummary> {
  const summary: InsertSummary = {
    total: parsed.transactions.length,
    inserted: 0,
    skipped: 0,
    matched: 0,
    errors: 0,
    account_id: null,
    account_match_method: 'none',
  };

  if (parsed.transactions.length === 0) return summary;

  // Find matching company_bank_account
  const accountId = await findMatchingAccount(env, parsed, options.company_id);
  if (!accountId) {
    summary.errors = parsed.transactions.length;
    summary.account_match_method = 'none';
    return summary;
  }

  summary.account_id = accountId.id;
  summary.account_match_method = accountId.method;

  const now = Math.floor(Date.now() / 1000);

  for (const tx of parsed.transactions) {
    try {
      const txId = `bt_${crypto.randomUUID()}`;
      const executedAt = Math.floor(new Date(tx.executed_at + 'T12:00:00Z').getTime() / 1000);

      // Owner 2026-10-07: a deposit already written from e-mail (e.g. a Stripe payout
      // notice) is matched, never written twice — only a payment that does not exist
      // yet becomes a new row. Same account, direction, amount and currency, within
      // 3 days; the closest one wins and takes the statement's own details.
      const emailRow = await env.DB.prepare(
        `SELECT id FROM bank_transactions
          WHERE company_bank_account_id = ? AND source_type = 'email_inbox'
            AND direction = ? AND amount = ? AND currency = ? AND deleted_at IS NULL
            AND ABS(executed_at - ?) <= 3 * 86400
          ORDER BY ABS(executed_at - ?) LIMIT 1`
      ).bind(accountId.id, tx.direction, tx.amount, tx.currency, executedAt, executedAt)
        .first<{ id: string }>();
      if (emailRow) {
        await env.DB.prepare(
          `UPDATE bank_transactions
              SET source_type = 'manual_upload',
                  external_doc_number = COALESCE(?, external_doc_number),
                  payment_purpose = COALESCE(?, payment_purpose),
                  contragent_name = COALESCE(?, contragent_name),
                  executed_at = ?, updated_at = ?
            WHERE id = ?`
        ).bind(
          tx.external_doc_number ?? null, tx.payment_purpose ?? null, tx.contragent_name ?? null,
          executedAt, now, emailRow.id
        ).run();
        summary.matched++;
        continue;
      }

      // Insert with INSERT OR IGNORE — UNIQUE constraint handles dedup
      const result = await env.DB.prepare(
        `INSERT OR IGNORE INTO bank_transactions
           (id, company_bank_account_id, external_id, external_doc_number,
            direction, status, amount, currency,
            executed_at, created_at_bank,
            contragent_name, contragent_inn, contragent_account,
            contragent_bank_name, contragent_bank_bic,
            payment_purpose, raw_payload, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        txId,
        accountId.id,
        tx.external_id,
        tx.external_doc_number ?? null,
        tx.direction,
        tx.direction === 'incoming' ? 'Received' : 'Executed',
        tx.amount,
        tx.currency,
        executedAt,
        executedAt,
        tx.contragent_name ?? null,
        tx.contragent_inn ?? null,
        tx.contragent_account ?? null,
        tx.contragent_bank_name ?? null,
        tx.contragent_bank_bic ?? null,
        tx.payment_purpose ?? null,
        JSON.stringify(tx),
        now,
        now
      ).run();

      if (result.meta.changes > 0) {
        summary.inserted++;
        // Run auto-match cascade: partner lookup by INN → service keyword fallback → close op
        try {
          await autoMatchBankTransaction(env, txId);
        } catch (mErr) {
          console.error('[bank-statement-parser] autoMatch failed for', txId, mErr);
        }
      } else {
        summary.skipped++;
      }
    } catch (e) {
      console.error('[bank-statement-parser] insert error:', e);
      summary.errors++;
    }
  }

  return summary;
}

// =============================================================================
// Match statement account_number → company_bank_accounts row
// =============================================================================
async function findMatchingAccount(
  env: Env,
  parsed: ParsedStatement,
  companyId: string | undefined
): Promise<{ id: string; method: 'exact' | 'currency_only' } | null> {
  // Strategy 1: exact account_number match
  if (parsed.account_number) {
    const normalized = parsed.account_number.replace(/\s+/g, '');
    const row = await env.DB.prepare(
      `SELECT id FROM company_bank_accounts
         WHERE REPLACE(account_number, ' ', '') = ?
           AND deleted_at IS NULL
         LIMIT 1`
    ).bind(normalized).first<{ id: string }>();
    if (row) return { id: row.id, method: 'exact' };
  }

  // Strategy 2: company_id + currency (less precise — first match wins)
  const txCurrency = parsed.currency ?? parsed.transactions[0]?.currency;
  if (companyId && txCurrency) {
    const row = await env.DB.prepare(
      `SELECT id FROM company_bank_accounts
         WHERE company_id = ? AND currency = ? AND deleted_at IS NULL
         ORDER BY is_default DESC, created_at ASC
         LIMIT 1`
    ).bind(companyId, txCurrency).first<{ id: string }>();
    if (row) return { id: row.id, method: 'currency_only' };
  }

  return null;
}

// =============================================================================
// Extract text from binary file (CSV passes through, XLSX/PDF best-effort)
// =============================================================================
export async function extractTextFromFile(
  bytes: Uint8Array,
  mimeType: string,
  filename: string
): Promise<string> {
  const lower = filename.toLowerCase();

  // CSV / TSV / plain text — decode directly
  if (lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.txt') ||
      mimeType.startsWith('text/')) {
    return decodeWithFallback(bytes);
  }

  // PDF — use unpdf (PDF.js wrapper) for proper text extraction
  if (lower.endsWith('.pdf') || mimeType === 'application/pdf') {
    try {
      const { extractText, getDocumentProxy } = await import('unpdf');
      const pdf = await getDocumentProxy(bytes);
      const { text } = await extractText(pdf, { mergePages: true });
      if (text && text.length > 50) {
        return text.slice(0, 100_000);
      }
    } catch (e) {
      console.error('[bank-parser] unpdf failed, falling back to strings:', e);
    }
    return extractPdfText(bytes);
  }

  // XLSX/XLS — use SheetJS to convert all sheets to CSV-like text
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls') ||
      mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
      mimeType === 'application/vnd.ms-excel') {
    try {
      const XLSX = await import('xlsx');
      const wb = XLSX.read(bytes, { type: 'array' });
      const parts: string[] = [];
      for (const sheetName of wb.SheetNames) {
        const sheet = wb.Sheets[sheetName];
        if (!sheet) continue;
        parts.push(`=== Sheet: ${sheetName} ===`);
        parts.push(XLSX.utils.sheet_to_csv(sheet, { FS: ';', RS: '\n', blankrows: false }));
      }
      const text = parts.join('\n');
      if (text.length > 50) return text.slice(0, 100_000);
    } catch (e) {
      console.error('[bank-parser] xlsx parse failed, falling back to strings:', e);
    }
    return extractPdfText(bytes);
  }

  return decodeWithFallback(bytes);
}

function decodeWithFallback(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1251').decode(bytes);
  }
}

function extractPdfText(bytes: Uint8Array): string {
  // Naive: grab any printable runs of ≥2 chars (UTF-8 latin/cyrillic)
  const decoded = decodeWithFallback(bytes);
  const chunks = decoded.match(/[\x20-\x7E\u0400-\u04FF\u00A0-\u00FF\n\r\t]{2,}/g) ?? [];
  return chunks.join('\n').slice(0, 100_000);
}
