// =============================================================================
// Human-facing outbound via Resend + R2 Inbox archive (Owner 2026-07-21).
//
// Boss pays for Resend and looks at Emailer Sent (R2 Inbox/<from>/sent/).
// Never archive to dasexperten@gmail.com. Never require Gmail for visibility.
// =============================================================================

import type { Env } from '../types';
import { archiveEmail, type RawAttachment, type ArchivedAttachment } from './inbox-archive';
import { outgoingAttachments } from './outgoing-attachments';
import { MAILBOX_REGISTRY } from './mailbox-registry';
import { heldRecipients, mailHoldRefusal } from './mail-holds';
import { guardMailImages } from './mail-images.mjs';

/** Apex addresses allowed for human/agent brand mail (Resend-verified). */
export const HUMAN_SENDERS = new Set([
  ...MAILBOX_REGISTRY.filter((m) => m.inbound === 'worker').map((m) => m.address.toLowerCase()),
  // Core human From set (overlap with registry; keep explicit for safety)
  'sales@dasexperten.com',
  'support@dasexperten.com',
  'emea@dasexperten.com',
  'eurasia@dasexperten.com',
  'asean@dasexperten.com',
  'marketing@dasexperten.com',
  'partnerships@dasexperten.com',
  'hello@dasexperten.com',
  'orders@dasexperten.com',
  'roberta@dasexperten.com',
  'julian@dasexperten.com',
  'jurgen@dasexperten.com',
  'lauda@dasexperten.com',
  'marika@dasexperten.com',
  // maria@ removed 2026-08-30 (Owner R6): the address is retired and its
  // routing rule is disabled, so a reply to it would land nowhere (§6.0e).
  // Marika sends from brand@ (her primary) or marika@.
  'valentina@dasexperten.com',
  'justina@dasexperten.com',
  'tamara@dasexperten.com',
  'mina@dasexperten.com',
  // Витрина dasexperten.ru — домен verified в Resend, но inbound: 'none'
  // (нет MX), поэтому фильтр по inbound === 'worker' их не поднимает.
  // Перечислены явно, иначе Emailer откажет в отправке.
  'zakaz@dasexperten.ru',
  'oplata@dasexperten.ru',
  'dostavka@dasexperten.ru',
  // Фактический отправитель всех писем витрины (mail.php, cfg.from) —
  // «принят / оплата получена / отправлен» уходят с него, и покупатели
  // отвечают на него. Нужен для archive_only-копий (Owner 2026-08-31).
  'shop@dasexperten.ru',
]);

export function extractEmailAddr(raw: string): string {
  const m = /<([^>]+)>/.exec(raw);
  const addr = (m?.[1] ?? raw).trim().toLowerCase();
  return addr;
}

export function isAllowedHumanFrom(from: string): boolean {
  const addr = extractEmailAddr(from);
  if (!addr || addr === 'dasexperten@gmail.com' || addr === 'dr.badalyan@dasexperten.com') {
    return false;
  }
  return HUMAN_SENDERS.has(addr) || /@(my\.dasexperten\.com)$/i.test(addr);
}

export const OWNER_GMAIL = 'dasexperten@gmail.com';
/** Ящик, чья переписка всегда идёт Владельцу скрытой копией (Owner 2026-09-17). */
export const OWNER_BCC_FROM = 'support@dasexperten.com';
/** Ящики, чья переписка тоже идёт Владельцу скрытой копией: pro@ — письма врачам dentist-scout (03.12.2026, §6.0d); retail@ — Денис, вся почта ящика (25.12.2026; входящие — owner-copy.ts). */
export const OWNER_BCC_FROMS = new Set([OWNER_BCC_FROM, 'pro@dasexperten.ru', 'retail@dasexperten.ru']);

/** Strip personal Gmail from to/cc/bcc for brand sends (Owner 2026-07-21). */
export function stripPersonalGmail(list: string[] | undefined): string[] | undefined {
  if (!list?.length) return list;
  const filtered = list.filter((a) => extractEmailAddr(a) !== 'dasexperten@gmail.com');
  return filtered.length ? filtered : undefined;
}

export interface HumanSendParams {
  from: string; // may be "Name <sales@dasexperten.com>"
  to: string | string[];
  subject: string;
  text: string;
  html?: string;
  cc?: string | string[];
  bcc?: string | string[];
  in_reply_to?: string;
  /** Full ancestry, oldest first. Gmail and Outlook build the tree from
   *  References, not from In-Reply-To — a chain of one collapses long threads
   *  into loose letters once more than two people answer. */
  references?: string[] | undefined;
  /** A restored, saved Reply-all must not silently lose a historical CC (§6.0k). */
  preserveThreadRecipients?: boolean;
  /** Thread tag to publish in Reply-To as box+<tag>@domain. Their answer comes
   *  back carrying it, which is the only edge that does not depend on what the
   *  provider decides to put in Message-ID. */
  replyToTag?: string | undefined;
  origin?: 'human' | 'auto';
  trigger?: string;
  /** When true, skip Resend and only write R2 archive (backfill). Requires messageId. */
  archive_only?: boolean;
  /** Original provider acceptance time for archive-only recovery. */
  sent_at?: string;
  messageId?: string;
  attachments?: RawAttachment[];
  idempotencyKey?: string;
}

export type HumanSendResult =
  | { success: true; messageId: string; archived: boolean; archiveError?: string }
  | { success: false; error: string };

function asList(v: string | string[] | undefined): string[] {
  if (!v) return [];
  return (Array.isArray(v) ? v : [v]).map((s) => s.trim()).filter(Boolean);
}

/**
 * A body that is empty or a known backfill placeholder. Length is deliberately
 * NOT a factor: "Спасибо, принято" is a real letter, and a human replying from
 * the Emailer reply bar writes short lines by design (Owner 2026-07-29).
 */
export function isPlaceholderText(text: string | undefined): boolean {
  const t = (text || '').trim();
  if (!t) return true;
  if (/Archived into Emailer Sent from Resend id/i.test(t)) return true;
  if (/^\(archived send /i.test(t)) return true;
  if (/Original body was partnership\/education outreach/i.test(t)) return true;
  return false;
}

/**
 * Placeholder, empty, or suspiciously thin. Used ONLY on the archive_only /
 * backfill path, where a short body means the original letter was never stored
 * and we should hydrate it from Resend. Never gate a live send on this — see
 * isPlaceholderText.
 */
export function isThinOrStubText(text: string | undefined): boolean {
  const t = (text || '').trim();
  if (t.length < 40) return true;
  return isPlaceholderText(t);
}

/**
 * Pull body from Resend by id. Attachments stay on Resend — we only need text/html
 * (links in body are enough; no binary attachment storage in Emailer).
 */
export async function fetchResendEmailBody(
  env: Env,
  messageId: string,
): Promise<{ text?: string; html?: string; subject?: string; from?: string; to?: string[] } | null> {
  if (!env.RESEND_API_KEY || !messageId) return null;
  try {
    const res = await fetch(`https://api.resend.com/emails/${messageId}`, {
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        Accept: 'application/json',
        'User-Agent': 'dasoperator-emailer/1.0',
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as {
      text?: string | null;
      html?: string | null;
      subject?: string;
      from?: string;
      to?: string[];
    };
    return {
      ...(j.text ? { text: j.text } : {}),
      ...(j.html ? { html: j.html } : {}),
      ...(j.subject ? { subject: j.subject } : {}),
      ...(j.from ? { from: j.from } : {}),
      ...(j.to ? { to: j.to } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Send human brand mail via Resend and archive under Inbox/<from-addr>/sent/.
 *
 * Emailer retains text, HTML and attachment bytes. A delivery success with
 * archive failure is reported separately so callers do not resend the message.
 */
export async function sendHumanResend(env: Env, params: HumanSendParams): Promise<HumanSendResult> {
  let files: ReturnType<typeof outgoingAttachments>;
  try { files = outgoingAttachments(params.attachments); }
  catch (error) { return { success: false, error: error instanceof Error ? error.message : 'Invalid attachments' }; }
  const archivedFiles: RawAttachment[] = files.map((file) => ({ ...file, encoding: 'base64', disposition: 'attachment' }));
  const fromRaw = params.from.trim();
  if (!isAllowedHumanFrom(fromRaw)) {
    return {
      success: false,
      error: `from not allowed for brand Resend (got ${fromRaw}). Use sales@ / agent@ / department@ — never personal Gmail.`,
    };
  }

  const fromAddr = extractEmailAddr(fromRaw);
  const toList = asList(params.to).filter((a) => extractEmailAddr(a) !== 'dasexperten@gmail.com');
  const ccList = params.preserveThreadRecipients ? asList(params.cc) : stripPersonalGmail(asList(params.cc));
  // Владелец 17.09.2026: «please send support@ correspondence to me as bcc».
  // Всё, что уходит с ящика заботы, получает его Gmail скрытой копией — это
  // автоматическое исключение. Явно запрошенная скрытая копия Владельцу также
  // сохраняется по §6.0d; To/CC по-прежнему не раскрывают его адрес.
  const bccList = OWNER_BCC_FROMS.has(fromAddr) || asList(params.bcc).some((a) => extractEmailAddr(a) === OWNER_GMAIL)
    ? [...(stripPersonalGmail(asList(params.bcc)) || []), OWNER_GMAIL]
    : stripPersonalGmail(asList(params.bcc));

  if (!toList.length) {
    return { success: false, error: '`to` required (and must not be only personal Gmail)' };
  }
  if (!params.subject?.trim()) return { success: false, error: '`subject` required' };
  if (!params.text?.trim() && !params.html?.trim() && !params.archive_only) {
    return { success: false, error: '`text` or `html` required' };
  }

  const outboxId = crypto.randomUUID();
  let messageId = params.messageId;
  let text = params.text || '';
  let html = params.html;

  if (!params.archive_only) {
    // A hold beats every other test. Checked here, at the last door before the
    // letter leaves, because a lock further up is a lock somebody can walk past:
    // the reply route, a seat worker and a fleet job all end in this function.
    // Archiving is untouched — recording a message is not writing to a contact.
    const held = heldRecipients(params.to, params.cc, params.bcc);
    if (held.length) {
      return { success: false, error: `mail hold: ${mailHoldRefusal(held)}` };
    }

    if (!env.RESEND_API_KEY) {
      return { success: false, error: 'RESEND_API_KEY not configured' };
    }
    // Live send requires a real body — empty or placeholder only. A short human
    // reply is a real body and must go out (Owner 2026-07-29).
    if (isPlaceholderText(text) && !html?.trim()) {
      return { success: false, error: '`text` is empty or a placeholder — write the letter body' };
    }
    const resendBody: Record<string, unknown> = {
      from: fromRaw,
      to: toList,
      subject: params.subject,
      text: text || '(see html)',
    };
    // Owner 2026-10-22: no letter leaves with an empty picture. Every image is
    // opened first; one that does not open is removed with its cell. The
    // archived copy below keeps the same, corrected html.
    if (html) {
      const guarded = await guardMailImages(html);
      html = guarded.html;
      if (guarded.removed.length) console.warn('[mail-images] removed, did not open:', guarded.removed.join(', '));
      resendBody.html = html;
    }
    if (files.length) resendBody.attachments = files.map(({ filename, content }) => ({ filename, content }));
    // Reply-To names the thread, not just the box. Sent before the letter
    // leaves, because there is no second chance to label it afterwards.
    if (params.replyToTag) {
      const at = fromAddr.lastIndexOf('@');
      if (at > 0) {
        resendBody.reply_to = `${fromAddr.slice(0, at)}+${params.replyToTag}@${fromAddr.slice(at + 1)}`;
      }
    }
    if (ccList?.length) resendBody.cc = ccList;
    if (bccList?.length) resendBody.bcc = bccList;
    if (params.in_reply_to) {
      // References = every ancestor we know, oldest first, parent last.
      // Deduplicated because a chain that repeats an id makes some clients
      // start a fresh thread — the exact failure we are fixing.
      const chain: string[] = [];
      for (const id of [...(params.references || []), params.in_reply_to]) {
        const trimmed = (id || '').trim();
        if (trimmed && !chain.includes(trimmed)) chain.push(trimmed);
      }
      resendBody.headers = {
        'In-Reply-To': params.in_reply_to,
        References: chain.join(' '),
      };
    }

    try {
      {
        await env.ARCHIVE.put(`MailOutbox/${outboxId}.json`, JSON.stringify({ status: 'prepared', from: fromRaw, payload: resendBody }));
      }
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
          ...(params.idempotencyKey ? { 'Idempotency-Key': params.idempotencyKey } : {}),
        },
        body: JSON.stringify(resendBody),
        signal: AbortSignal.timeout(30_000),
      });
      const json = (await res.json()) as { id?: string; message?: string };
      if (!res.ok || !json.id) {
        return { success: false, error: json.message || `Resend HTTP ${res.status}` };
      }
      messageId = json.id;
      {
        // Delivery already succeeded. A receipt write failure must never tell
        // the caller to send again; the prepared copy remains recoverable.
        await env.ARCHIVE.put(`MailOutbox/${outboxId}.json`, JSON.stringify({ status: 'accepted', messageId, from: fromRaw, payload: resendBody })).catch(() => {});
      }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (!messageId) {
    return { success: false, error: 'messageId required for archive_only' };
  }

  // Backfill / thin stubs: hydrate full body from Resend so Emailer shows real text.
  // Attachments remain on Resend; we only pull text/html.
  if (isThinOrStubText(text) && !html?.trim()) {
    const hydrated = await fetchResendEmailBody(env, messageId);
    if (hydrated?.text) text = hydrated.text;
    if (hydrated?.html) html = hydrated.html;
  }

  // Backfill may still refuse: an archive_only row with no body is worthless.
  // A live send must NEVER be reported as failed here — the letter has already
  // left the building; a thin archive row is a lesser evil than a false error.
  if (params.archive_only && isThinOrStubText(text) && !html?.trim()) {
    return {
      success: false,
      error: `cannot archive ${messageId}: no full body (stub/empty) and Resend hydrate failed`,
    };
  }

  let archived = true;
  let archiveError: string | undefined;
  try {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(messageId));
  const recordId = 'outbox-' + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const previous = await env.ARCHIVE.get(`Inbox/${fromAddr}/sent/${recordId}.json`);
  const previousRecord = previous ? await previous.json<{ timestamp?: string; attachments?: ArchivedAttachment[]; threadId?: string; plusTag?: string }>() : null;
  const timestamp = previousRecord?.timestamp || (params.archive_only && params.sent_at ? new Date(params.sent_at).toISOString() : new Date().toISOString());
  await archiveEmail(env, 'sent', fromAddr, {
    from: fromRaw,
    to: toList,
    cc: ccList,
    bcc: bccList,
    attachments: archivedFiles,
    subject: params.subject,
    text: text || undefined,
    html: html,
    messageId,
    threadId: params.in_reply_to || previousRecord?.threadId,
    ...(params.replyToTag || previousRecord?.plusTag ? { plusTag: params.replyToTag || previousRecord?.plusTag } : {}),
    origin: params.origin ?? 'human',
    trigger: params.trigger,
  }, { strict: true, recordId, timestamp, preservedAttachments: previousRecord?.attachments });

  // Also index under partnerships@ when it was CC'd so GEO team mailbox sees the send.
  if (ccList?.some((a) => extractEmailAddr(a) === 'partnerships@dasexperten.com') && fromAddr !== 'partnerships@dasexperten.com') {
    await archiveEmail(env, 'sent', 'partnerships@dasexperten.com', {
      from: fromRaw,
      to: toList,
      cc: ccList,
      bcc: bccList,
      attachments: archivedFiles,
      subject: params.subject,
      text: text || undefined,
      html: html,
      messageId,
      threadId: params.in_reply_to,
      ...(params.replyToTag ? { plusTag: params.replyToTag } : {}),
      origin: params.origin ?? 'human',
      trigger: (params.trigger || 'emailer') + '+cc-partnerships',
    }, { strict: true, recordId, timestamp });
  }

  } catch (error) {
    archived = false;
    archiveError = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ scope: 'inbox-archive', stage: 'sent', messageId, error: archiveError }));
  }
  if (archived && !params.archive_only) await env.ARCHIVE.delete(`MailOutbox/${outboxId}.json`).catch(() => {});
  return { success: true, messageId, archived, ...(archiveError ? { archiveError } : {}) };
}
