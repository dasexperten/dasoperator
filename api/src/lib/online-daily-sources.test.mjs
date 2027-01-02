import test from 'node:test';
import assert from 'node:assert/strict';
import { readBridgeMail, parseOzonChannel } from './online-daily-sources.mjs';

const since = '2027-01-01T05:00:00.000Z', now = Date.parse('2027-01-03T05:00:00Z');
function emailer(threads, details) {
  const actions = [];
  return { actions, async fetch(_url, init) {
    const b = JSON.parse(init.body); actions.push(b.action);
    return Response.json(b.action === 'find' ? threads : details[b.thread_id] ?? { success: false });
  } };
}
test('bridge mail is read only, windowed by message date and keeps the body', async () => {
  const e = emailer({ success: true, threads: [{ thread_id: 't1', subject: 'Тариф' }] }, { t1: { success: true, messages: [
    { message_id: 'old', date: '2026-12-30T10:00:00Z', from: 'a@ozon.ru', body_plain: 'старое' },
    { message_id: 'new', date: '2027-01-02T10:00:00Z', from: 'a@ozon.ru', body_plain: 'новое' }] } });
  const mails = await readBridgeMail(e, 'q', since);
  assert.deepEqual(mails.map(m => [m.id, m.subject, m.text]), [['new', 'Тариф', 'новое']]);
  assert.deepEqual([...new Set(e.actions)], ['find', 'get_thread']);
});
test('an empty mailbox is a complete read, a broken one is an error', async () => {
  assert.deepEqual(await readBridgeMail(emailer({ success: true, threads: [] }, {}), 'q', since), []);
  await assert.rejects(readBridgeMail(emailer({ success: false }, {}), 'q', since), /bridge_find/);
  await assert.rejects(readBridgeMail(emailer({ threads: [{ thread_id: 'x' }] }, {}), 'q', since), /bridge_thread/);
  await assert.rejects(readBridgeMail(emailer({ threads: Array.from({ length: 50 }, (_, i) => ({ thread_id: `${i}` })) }, {}), 'q', since), /bridge_truncated/);
  await assert.rejects(readBridgeMail(emailer({ threads: [{ thread_id: 'x' }] }, { x: { messages: [{ body: 'no date' }] } }), 'q', since), /bridge_message_date/);
  await assert.rejects(readBridgeMail({ fetch: async () => new Response('', { status: 502 }) }, 'q', since), /bridge_http/);
});
const post = (id, at, text) => `<div data-post="ozonmarketplace/${id}"><div class="tgme_widget_message_text js-message_text" dir="auto">${text}</div><time datetime="${at}" class="time">1</time></div>`;
const page = (...posts) => `<i class="verified-icon"></i>${posts.join('')}`;
test('channel returns only posts inside the window', () => {
  const posts = parseOzonChannel(page(post(1, '2026-12-30T08:00:00+00:00', 'старый'), post(2, '2027-01-02T08:00:00+00:00', 'Тариф <b>15%</b><br/>с 5 января')), since, now);
  assert.deepEqual(posts, [{ id: '2', at: '2027-01-02T08:00:00+00:00', text: 'Тариф 15% с 5 января' }]);
});
test('a quiet living channel is readable; stale, truncated, unverified or empty pages are not', () => {
  const old = post(1, '2026-12-30T08:00:00+00:00', 'старый');
  assert.deepEqual(parseOzonChannel(page(old), since, now), []);
  assert.equal(parseOzonChannel(page(post(1, '2026-11-01T08:00:00+00:00', 'x')), since, now), null);
  assert.equal(parseOzonChannel(page(post(2, '2027-01-02T08:00:00+00:00', 'x')), since, now), null);
  assert.equal(parseOzonChannel(old, since, now), null);
  assert.equal(parseOzonChannel('<html>captcha</html>', since, now), null);
});
