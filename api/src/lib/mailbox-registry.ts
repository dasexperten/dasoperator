// =============================================================================
// Mailbox registry — SSOT for /emailer navigation (Agents + Departments).
// Owner 2026-07-17:
//   · UI groups = Agents accordion + Departments accordion (NOT "pipes")
//   · dr.badalyan@ is Owner personal mail — never listed in ERP agent UI
//   · CF Email Routing: dr.badalyan@ → forward to dasexperten@gmail.com only
//   · All other listed addresses → Worker dasoperator-api → R2 Inbox/
// =============================================================================

export type MailboxKind = 'agent' | 'department' | 'system' | 'owner';

export interface MailboxDef {
  address: string;
  kind: MailboxKind;
  /** Agent slug (organizacia) — for avatars on CDN */
  slug?: string;
  /** Display name (agent full name or department label) */
  label: string;
  /** Short role / department description */
  role?: string;
  /** Show in /emailer left nav (Agents or Departments) */
  showInUi: boolean;
  /** Inbound path: worker archives to R2, or forward-only (Gmail) */
  inbound: 'worker' | 'forward_gmail' | 'none';
  /** Optional aliases that map into this mailbox folder */
  aliases?: string[];
}

// Owner 2026-10-22: the live portrait store. www.dasexperten.com/assets/agents/
// misses every seat added after July (Denis, Magnus, Lisa, Otto…) — never link there.
const AVATAR_BASE = 'https://org.dasexperten.com/assets/agents';

/** Public avatar URL for a rostered agent slug. */
export function agentAvatarUrl(slug: string): string {
  return `${AVATAR_BASE}/${slug}.png`;
}

/**
 * Full registry. Order is stable for UI.
 * Owner (dr.badalyan) is present for routing docs only — showInUi: false.
 */
export const MAILBOX_REGISTRY: MailboxDef[] = [
  // ── Agents (named identities) ───────────────────────────────────────────
  { address: 'retail@dasexperten.ru', kind: 'agent', slug: 'denis-vasilevski', label: 'Denis Vasilevskiy', role: 'Sales Manager · RU Offline Retail', showInUi: true, inbound: 'worker' },
  // Owner 2026-12-03: «либо pro, либо prof@» → pro@. Diana's dentist-scout box (stomatologists on YouTube).
  // Receiving: the .ru apex is a Resend catch-all (see the storefront block below), so no new route.
  { address: 'pro@dasexperten.ru', kind: 'agent', slug: 'diana-helios', label: 'Diana Helios', role: 'Professional community · dentist-scout', showInUi: true, inbound: 'worker' },
  { address: 'sales@dasexperten.com', kind: 'agent', slug: 'lauda-briana', label: 'Lauda Briana', role: 'Head of Commerce', showInUi: true, inbound: 'worker', aliases: ['lauda@dasexperten.com', 'sales@my.dasexperten.com'] },
  { address: 'roberta@dasexperten.com', kind: 'agent', slug: 'roberta-di-maria', label: 'Roberta Di Maria', role: 'Head of Content', showInUi: true, inbound: 'worker' },
  { address: 'support@dasexperten.com', kind: 'agent', slug: 'tamara-haar', label: 'Tamara Haar', role: 'Customer Support', showInUi: true, inbound: 'worker', aliases: ['tamara@dasexperten.com'] },
  // Owner 2026-08-30 (R6): maria@ retired. It was Marika's own older address
  // (CADENCE listed it as her From), it never received a single letter, and its
  // routing rule is now disabled. Dropped from the aliases here and from the
  // explicit HUMAN_SENDERS list in resend-human.ts, so nothing can send from an
  // address whose reply lands nowhere (HARD_RULES §6.0e).
  { address: 'brand@dasexperten.com', kind: 'agent', slug: 'marika-nowicka', label: 'Marika Nowicka', role: 'Head of Brand', showInUi: true, inbound: 'worker', aliases: ['marika@dasexperten.com'] },
  { address: 'legal@dasexperten.com', kind: 'agent', slug: 'valentina-korolyeva', label: 'Valentina Korolyeva', role: 'Head of Legal', showInUi: true, inbound: 'worker', aliases: ['valentina@dasexperten.com'] },
  { address: 'finance@dasexperten.com', kind: 'agent', slug: 'justina-timber', label: 'Justina Timber', role: 'Head of Finance', showInUi: true, inbound: 'worker', aliases: ['justina@dasexperten.com'] },
  { address: 'geo@dasexperten.com', kind: 'agent', slug: 'julian-farah', label: 'Julian Farah', role: 'GEO Specialist', showInUi: true, inbound: 'worker', aliases: ['partnerships@dasexperten.com', 'julian@dasexperten.com'] },
  { address: 'hr@dasexperten.com', kind: 'agent', slug: 'lena-sergeeva', label: 'Lena Sergeeva', role: 'Central Executive Officer', showInUi: true, inbound: 'worker', aliases: ['lena@dasexperten.com'] },
  { address: 'vetrova@dasexperten.com', kind: 'agent', slug: 'alexandra-obnorskaya', label: 'Alexandra Obnorskaya', role: 'Marketplaces', showInUi: true, inbound: 'worker', aliases: ['alexandra@dasexperten.com'] },
  // CDN: mina-rutunya.png (+ alias mina.png). Canonical slug = mina-rutunya.
  // Owner 2026-08-14: sysadmin@ is the primary box; mina@ demoted to alias but
  // kept sending (see HUMAN_SENDERS in resend-human.ts - that set reads
  // m.address only, never aliases, so a demoted address loses From rights
  // unless it is listed explicitly).
  // Owner 2026-10-31: Hotel Olympia seat. Received through Resend, like dasexperten.ru.
  { address: 'yeva@olympia-yerevan.com', kind: 'agent', slug: 'yeva-grekova', label: 'Yeva Grekova', role: 'Hotel Olympia Marketing', showInUi: true, inbound: 'worker' },
  { address: 'sysadmin@dasexperten.com', kind: 'agent', slug: 'mina-rutunya', label: 'Mina', role: 'Sysadmin', showInUi: true, inbound: 'worker', aliases: ['mina@dasexperten.com', 'admin@dasexperten.com'] },
  { address: 'logistics@dasexperten.com', kind: 'agent', slug: 'zina-pevtsova', label: 'Zina Pevtsova', role: 'Logistics', showInUi: true, inbound: 'worker', aliases: ['zina@dasexperten.com'] },
  { address: 'maya@dasexperten.com', kind: 'agent', slug: 'maya-krasochkina', label: 'Maya Krasochkina', role: 'Operations', showInUi: true, inbound: 'worker', aliases: ['tech@dasexperten.com'] },
  { address: 'ozon@dasexperten.com', kind: 'agent', slug: 'dasha-kozlovskaya', label: 'Dasha Kozlovskaya', role: 'Ozon Specialist', showInUi: true, inbound: 'worker', aliases: ['dasha@dasexperten.com'] },
  { address: 'wb@dasexperten.com', kind: 'agent', slug: 'arina-volkova', label: 'Arina Volkova', role: 'WB Specialist', showInUi: true, inbound: 'worker', aliases: ['arina@dasexperten.com'] },

  // ── Seats that received mail but had no row here (Owner 2026-08-30) ──────
  // Every one of these addresses has an enabled Cloudflare rule and has been
  // archiving to R2 all along; without a row the Emailer could not show them,
  // so the mail was stored and invisible. Slugs are the agent_slug values in
  // organizacia/fleet-workers.json — never the worker name.
  { address: 'webmaster@dasexperten.com', kind: 'agent', slug: 'jurgen-witt', label: 'Jurgen Witt', role: 'Webmaster · Technical SEO', showInUi: true, inbound: 'worker', aliases: ['jurgen@dasexperten.com'] },
  { address: 'lisa@dasexperten.com', kind: 'agent', slug: 'lisa', label: 'Lisa', role: 'Brand Studio', showInUi: true, inbound: 'worker' },
  // Owner 2026-10-02: image@ is a shared Brand Studio box, its own row (no
  // longer Lisa's alias) so it can join the Workspace staged ingress on its
  // own. Lisa answers by default; Otto takes infographic letters.
  { address: 'image@dasexperten.com', kind: 'agent', slug: 'lisa', label: 'Image · Lisa + Otto', role: 'Brand Studio shared', showInUi: true, inbound: 'worker' },
  { address: 'taras@dasexperten.com', kind: 'agent', slug: 'taras-ryzhiy', label: 'Taras Ryzhiy', role: 'Video', showInUi: true, inbound: 'worker' },
  // Existing enabled Cloudflare route → dieter-vfx, verified 2026-11-08;
  // matches Dieter's CHARTER. Without this row his real mailbox was invisible
  // and the attended send/archive path rejected his own From address.
  { address: 'reels@dasexperten.com', kind: 'agent', slug: 'dieter-mons', label: 'Dieter Mons', role: 'VFX & 3D Effects', showInUi: true, inbound: 'worker' },
  { address: 'build@dasexperten.com', kind: 'agent', slug: 'alessandro-conti', label: 'Alessandro Conti', role: 'Architecture · Construction', showInUi: true, inbound: 'worker' },
  // Owner 2026-08-30 (R8): social@ is Angela's, and only hers.
  { address: 'social@dasexperten.com', kind: 'agent', slug: 'angela', label: 'Angela', role: 'Social Media', showInUi: true, inbound: 'worker' },
  // Owner 2026-08-30 (R9): Viktor Palich's box is validation@, not viktor@.
  // viktor@ has no routing rule and stays dead; it is deliberately not an alias.
  { address: 'validation@dasexperten.com', kind: 'agent', slug: 'viktor-palich', label: 'Viktor Palich', role: 'General Director · quality gate', showInUi: true, inbound: 'worker' },

  // ── Owner (NOT in Agents UI) ────────────────────────────────────────────
  {
    address: 'dr.badalyan@dasexperten.com',
    kind: 'owner',
    label: 'Dr. Badalyan (Owner)',
    role: 'Owner personal — read in Gmail only',
    showInUi: false,
    inbound: 'forward_gmail',
  },

  // ── Departments (functional mailboxes — not "pipes") ────────────────────
  { address: 'eurasia@dasexperten.com', kind: 'department', label: 'Eurasia', role: 'RU / CIS hub', showInUi: true, inbound: 'worker' },
  { address: 'emea@dasexperten.com', kind: 'department', label: 'EMEA', role: 'EN/DE/IT/ES/AR hub', showInUi: true, inbound: 'worker' },
  { address: 'asean@dasexperten.com', kind: 'department', label: 'ASEAN', role: 'SE Asia hub', showInUi: true, inbound: 'worker' },
  { address: 'marketing@dasexperten.com', kind: 'department', label: 'Marketing', role: 'UGC / brand collabs', showInUi: true, inbound: 'worker' },
  { address: 'hello@dasexperten.com', kind: 'department', label: 'Hello', role: 'Warm brand front', showInUi: true, inbound: 'worker' },
  { address: 'orders@dasexperten.com', kind: 'department', label: 'Orders', role: 'Order notifications', aliases: ['orders@notify.dasexperten.com'], showInUi: true, inbound: 'worker' },
  // Owner 2026-08-30: system box, no reader — same class as orders@. Its rule
  // is enabled in Cloudflare and it is in the org registry
  // (fleet/shared/mailboxes.json, kind "system"); without a row here its mail
  // archived to R2 and the Emailer had nowhere to show it.
  { address: 'delivery@dasexperten.com', kind: 'department', label: 'Delivery', role: 'Shipping notifications', aliases: ['delivery@notify.dasexperten.com'], showInUi: true, inbound: 'worker' },

  // ── Витрина dasexperten.ru (Owner 2026-08-27) ───────────────────────────
  // Отправка: домен verified в Resend с 17.08.2026.
  // Приём: включён 27.08.2026 через Resend Receiving. Апекс держит
  // MX inbound-smtp.eu-west-1.amazonaws.com (приоритет 10, verified), письмо
  // приходит вебхуком email.received на /api/email/inbound/resend и ложится
  // тем же archiveEmail, что и .com. Проверено живым письмом 27.08.2026:
  // Inbox/zakaz@dasexperten.ru/received/ — запись с телом на месте.
  // Поэтому inbound: 'worker' здесь такая же правда, как у .com — путь другой
  // (вебхук, не Cloudflare Email Routing), назначение одно.
  // ВНИМАНИЕ: апекс теперь catch-all Resend. Любой второй MX на домене уведёт
  // приём себе. Ящик reg.ru на этом домене несовместим с этой схемой.
  // От-права продублированы явным списком в lib/resend-human.ts — фильтр по
  // inbound их теперь и так поднимает, но список переживёт смену inbound.
  { address: 'zakaz@dasexperten.ru', kind: 'department', label: 'Заказ', role: 'dasexperten.ru — приём заказа', showInUi: true, inbound: 'worker' },
  { address: 'oplata@dasexperten.ru', kind: 'department', label: 'Оплата', role: 'dasexperten.ru — подтверждение оплаты', showInUi: true, inbound: 'worker' },
  { address: 'dostavka@dasexperten.ru', kind: 'department', label: 'Доставка', role: 'dasexperten.ru — отправка, трек, ПВЗ', showInUi: true, inbound: 'worker' },
  // Owner 2026-09-18: stock lists by mail (Saransk, no API) → worker erp-inventory → inventory session.
  { address: 'inventory@dasexperten.com', kind: 'department', label: 'Инвентаризация', role: 'остатки складов письмом → инвентаризация в ERP', showInUi: true, inbound: 'worker' },
  // Фактический отправитель витрины (mail.php → cfg.from). Сюда приходят
  // ответы покупателей на «ответьте на это письмо» (Owner 2026-08-31).
  { address: 'shop@dasexperten.ru', kind: 'department', label: 'Магазин', role: 'dasexperten.ru — письма заказа и ответы на них', showInUi: true, inbound: 'worker' },
];

export const OWNER_GMAIL_FORWARD = 'dasexperten@gmail.com';
export const OWNER_PERSONAL_ADDRESS = 'dr.badalyan@dasexperten.com';

export function agentsForUi(): MailboxDef[] {
  return MAILBOX_REGISTRY.filter((m) => m.kind === 'agent' && m.showInUi);
}

export function departmentsForUi(): MailboxDef[] {
  return MAILBOX_REGISTRY.filter((m) => m.kind === 'department' && m.showInUi);
}

export function findMailbox(address: string): MailboxDef | undefined {
  const a = address.trim().toLowerCase();
  return MAILBOX_REGISTRY.find(
    (m) => m.address === a || (m.aliases || []).some((al) => al.toLowerCase() === a),
  );
}

/**
 * Owner 2026-11-05 (Magnit letters lost): a reply to a tagged Reply-To
 * (eurasia+t9spx8@) matches no literal Cloudflare rule, falls into the
 * catch-all and reaches this Worker with the tag still on the address.
 * Every registry lookup must therefore run on the BASE address, otherwise a
 * tagged letter to a real box looks like an unknown address.
 *
 *   owner_only   - Owner personal box (with or without tag): Gmail only, no R2.
 *   archive      - a company box we own (base address or alias is in the
 *                  registry, inbound "worker"): copy to Gmail AND archive,
 *                  attachments included.
 *   forward_only - an address nobody owns (junk, retired, no seat): Gmail only,
 *                  as the catch-all always did (Owner 2026-10-03).
 */
export type InboundAction = 'owner_only' | 'archive' | 'forward_only';

export function routeInboundRecipient(address: string): { base: string; tag?: string; action: InboundAction } {
  const addr = (address || '').trim().toLowerCase();
  const at = addr.lastIndexOf('@');
  let base = addr;
  let tag: string | undefined;
  if (at > 0) {
    const local = addr.slice(0, at);
    const plus = local.indexOf('+');
    if (plus > 0) {
      base = `${local.slice(0, plus)}@${addr.slice(at + 1)}`;
      tag = local.slice(plus + 1).trim() || undefined;
    }
  }
  const def = findMailbox(base);
  if (base === OWNER_PERSONAL_ADDRESS || def?.inbound === 'forward_gmail') return { base, tag, action: 'owner_only' };
  if (def && def.inbound === 'worker') return { base, tag, action: 'archive' };
  return { base, tag, action: 'forward_only' };
}

/** True when inbound must not land in R2 (Owner Gmail-only path). */
export function isOwnerGmailOnly(address: string): boolean {
  const def = findMailbox(address);
  return def?.inbound === 'forward_gmail' || address.trim().toLowerCase() === OWNER_PERSONAL_ADDRESS;
}

function extractEmail(raw?: string): string {
  if (!raw) return '';
  const m = /<([^>]+)>/.exec(raw);
  return (m ? m[1] : raw).trim().toLowerCase();
}

/** Company mailbox — agents, departments, notify/my subdomains. Not Gmail. */
export function isHouseAddress(raw?: string): boolean {
  const a = extractEmail(raw);
  if (!a || !a.includes('@')) return false;
  return a.endsWith('@dasexperten.com') || a.endsWith('.dasexperten.com');
}

/** Letter is only agents/departments talking to each other — not shown in Emailer.
 *  Do not guess `to` from the mailbox: every inbound letter's mailbox is house,
 *  and that guess wiped the inbox. */
export function isAgentToAgentMail(e: {
  from?: string;
  to?: string | string[];
  mailbox?: string;
  direction?: string;
}): boolean {
  const from = extractEmail(e.from) || (e.direction === 'sent' ? extractEmail(e.mailbox) : '');
  const tos = (Array.isArray(e.to) ? e.to : e.to ? [e.to] : [])
    .map(extractEmail)
    .filter(Boolean);
  if (!from || !tos.length) return false;
  if (!isHouseAddress(from)) return false;
  return tos.every((addr) => isHouseAddress(addr));
}
