// Sources of the 09:00 online-daily report that have no Workspace OAuth grant or open portal page.
// Read only: the bridge is called with find and get_thread, never with send or modify.
const FIND_LIMIT = 50;
export const OZON_CHANNEL = 'https://t.me/s/ozonmarketplace';
const CHANNEL_STALE_MS = 14 * 86400000;

const strip = html => String(html ?? '')
  .replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ' ')
  .replace(/&nbsp;|&#160;/gi, ' ').replace(/&quot;/gi, '"').replace(/&#0?39;/g, "'")
  .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/gi, '&')
  .replace(/\s+/g, ' ').trim();

async function bridge(emailer, body, ms) {
  const r = await emailer.fetch('https://emailer/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, skip_attachments: true }), signal: AbortSignal.timeout(ms),
  });
  if (!r.ok) throw new Error('bridge_http');
  return r.json();
}

/** Letters of the work Gmail since `since` (ISO). Throws on any incomplete read: a gap is never "no mail". */
export async function readBridgeMail(emailer, query, since) {
  const found = await bridge(emailer, { action: 'find', query, max_results: FIND_LIMIT }, 120_000);
  if (!found || found.success === false || !Array.isArray(found.threads)) throw new Error('bridge_find');
  if (found.threads.length >= FIND_LIMIT) throw new Error('bridge_truncated');
  const mails = [];
  for (let i = 0; i < found.threads.length; i += 4) {
    const threads = await Promise.all(found.threads.slice(i, i + 4).map(async row => {
      const id = row.thread_id || row.id;
      if (!id) throw new Error('bridge_thread_id');
      const thread = await bridge(emailer, { action: 'get_thread', thread_id: id }, 90_000);
      if (!thread || thread.success === false || !Array.isArray(thread.messages)) throw new Error('bridge_thread');
      return { id, subject: row.subject, ...thread };
    }));
    for (const thread of threads) for (const m of thread.messages) {
      const at = new Date(m.date || m.received_at || thread.last_message_date || NaN);
      if (isNaN(at.getTime())) throw new Error('bridge_message_date');
      if (at.toISOString() < since) continue;
      mails.push({
        id: String(m.message_id || m.id || thread.id), from: String(m.from || ''), to: String(m.to || ''),
        subject: String(m.subject || thread.subject || ''), at: at.toISOString(),
        text: String(m.body_plain || m.body || m.plain || ''),
        attachments: (m.attachments_meta || m.attachments || []).length || 0,
      });
    }
  }
  return mails;
}

/** Posts of Ozon's own verified channel for sellers. Null when the page is not a readable, living feed. */
export function parseOzonChannel(html, since, now) {
  if (!/verified-icon/.test(html)) return null;
  const posts = String(html).split(/data-post="ozonmarketplace\//).slice(1).map(block => ({
    id: block.match(/^\d+/)?.[0],
    at: block.match(/<time[^>]*datetime="([^"]+)"/)?.[1],
    text: strip(block.match(/js-message_text"[^>]*>([\s\S]*?)<\/div>/)?.[1]),
  })).filter(p => p.id && p.at && !isNaN(Date.parse(p.at)));
  if (!posts.length) return null;
  const times = posts.map(p => Date.parse(p.at));
  if (now - Math.max(...times) > CHANNEL_STALE_MS) return null;
  // The page holds about 20 posts; if all of them are newer than the window, older ones are missing.
  if (Math.min(...times) > Date.parse(since)) return null;
  return posts.filter(p => Date.parse(p.at) >= Date.parse(since));
}
