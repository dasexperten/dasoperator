// Входящая почта ящиков на dasexperten.ru приходит через Resend и мимо Cloudflare
// Email Routing, где письма .com копируются в Gmail Владельца сами собой.
// Владелец 25.12.2026: «все emailы, отправляющие и принимающие от retail@, были в
// моём ящике, наряду с logistics, legal и остальными». Здесь — входящая половина;
// исходящую закрывает OWNER_BCC_FROMS в resend-human.ts.
import type { RawAttachment } from './inbox-archive';

const OWNER_GMAIL = 'dasexperten@gmail.com';
export const OWNER_COPY_MAILBOXES = new Set(['retail@dasexperten.ru']);

export interface OwnerCopyInput {
  emailId: string;
  mailbox: string;
  from?: string | undefined;
  to?: unknown;
  cc?: unknown;
  subject: string;
  text?: string | undefined;
  html?: string | undefined;
  /** RFC Message-ID исходного письма — чтобы Gmail поставил копию в ту же ветку. */
  messageId?: string | undefined;
  references?: string | undefined;
  attachments?: RawAttachment[] | undefined;
}
export type OwnerCopyResult = 'sent' | 'sent_without_files' | 'not_needed' | 'rejected';

const bare = (raw: string): string => (/<([^>]+)>/.exec(raw)?.[1] ?? raw).trim().toLowerCase();
const list = (v: unknown): string[] => (Array.isArray(v) ? v : v ? [v] : []).map(String);
const untagged = (addr: string): string => addr.replace(/\+[^@]*@/, '@');
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function needsOwnerCopy(m: Pick<OwnerCopyInput, 'mailbox' | 'from' | 'to' | 'cc'>): boolean {
  if (!OWNER_COPY_MAILBOXES.has(untagged(bare(m.mailbox)))) return false;
  // Своё исходящее Владелец получает скрытой копией, адресованное ему — напрямую.
  const from = untagged(bare(m.from ?? ''));
  if (OWNER_COPY_MAILBOXES.has(from) || from === OWNER_GMAIL) return false;
  return ![...list(m.to), ...list(m.cc)].some((a) => bare(a) === OWNER_GMAIL);
}

function toBase64(content: ArrayBuffer): string {
  const bytes = new Uint8Array(content);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Бросает исключение только на временном сбое: вебхук ответит 503 и Resend повторит. */
export async function copyToOwner(apiKey: string, m: OwnerCopyInput): Promise<OwnerCopyResult> {
  if (!needsOwnerCopy(m)) return 'not_needed';
  const box = untagged(bare(m.mailbox));
  const sender = m.from ?? '';
  const name = sender.replace(/<[^>]*>/, '').replace(/["\\\r\n<>]/g, '').trim() || bare(sender);
  const head = [`От: ${sender}`, `Кому: ${list(m.to).join(', ')}`, ...(list(m.cc).length ? [`Копия: ${list(m.cc).join(', ')}`] : [])];
  const refs = [...(m.references ?? '').match(/<[^<>\s]+>/g) ?? [], ...(m.messageId ? [m.messageId] : [])];
  const files = (m.attachments ?? []).flatMap((a) => a.content instanceof ArrayBuffer
    ? [{ filename: a.filename || 'file', content: toBase64(a.content), ...(a.mimeType ? { content_type: a.mimeType } : {}), ...(a.contentId ? { content_id: a.contentId.replace(/^<|>$/g, '') } : {}) }]
    : []);

  const send = async (withFiles: boolean): Promise<boolean> => {
    const note = withFiles ? [] : ['Вложения не поместились в копию, они лежат в ERP.'];
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json',
        'Idempotency-Key': `owner-copy-${m.emailId}${withFiles ? '' : '-nofiles'}`,
      },
      body: JSON.stringify({
        from: `"${name} (${box.split('@')[0]}@)" <${box}>`,
        to: [OWNER_GMAIL],
        ...(bare(sender).includes('@') ? { reply_to: bare(sender) } : {}),
        subject: m.subject,
        text: [...head, ...note, '', m.text || '(текст письма в HTML)'].join('\n'),
        ...(m.html ? { html: `<div style="font:13px Arial,sans-serif;color:#555;border-bottom:1px solid #ddd;padding-bottom:8px;margin-bottom:12px">${[...head, ...note].map(esc).join('<br>')}</div>${m.html}` } : {}),
        ...(refs.length ? { headers: { 'In-Reply-To': refs.at(-1), References: refs.join(' ') } } : {}),
        ...(withFiles && files.length ? { attachments: files } : {}),
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) return true;
    if (res.status === 429 || res.status >= 500) throw new Error(`owner_copy_unavailable_${res.status}`);
    console.error(JSON.stringify({ scope: 'owner-copy', email_id: m.emailId, status: res.status, with_files: withFiles }));
    return false;
  };

  if (await send(true)) return 'sent';
  if (files.length && (await send(false))) return 'sent_without_files';
  return 'rejected';
}
