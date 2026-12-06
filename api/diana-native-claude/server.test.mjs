import assert from 'node:assert/strict';
import test from 'node:test';
import { createClaudeServer } from './server.mjs';

const key = 'fixture private ingress credential 26120600';
async function listen(infer) {
  const server = createClaudeServer({key, infer});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {server, url: `http://127.0.0.1:${server.address().port}`};
}

test('without the ingress key nothing is reachable; with it one inference runs', async () => {
  const {server, url} = await listen(async input => ({text: 'ok', receipt: {requestId: input.requestId}}));
  try {
    assert.equal((await fetch(`${url}/health`)).status, 404);
    const auth = {Authorization: `Bearer ${key}`};
    assert.equal((await fetch(`${url}/health`, {headers: auth})).status, 200);
    const answer = await fetch(`${url}/infer`, {method: 'POST', headers: {...auth, 'Content-Type': 'application/json'}, body: '{"requestId":"x"}'});
    assert.equal(answer.status, 200);
    assert.equal((await answer.json()).receipt.requestId, 'x');
  } finally { server.close(); }
});

test('a lost subscription answers 503 so ERP keeps the queue waiting', async () => {
  const {server, url} = await listen(async () => { throw Error('native_subscription_limit'); });
  try {
    const answer = await fetch(`${url}/infer`, {method: 'POST', headers: {Authorization: `Bearer ${key}`, 'Content-Type': 'application/json'}, body: '{}'});
    assert.equal(answer.status, 503);
  } finally { server.close(); }
});

test('the exact ERP request crosses the private ingress and the subscription receipt is verified', async () => {
  const { directThink } = await import('../src/lib/diana-direct-think.mjs');
  const messages = [{ role: 'user', content: 'Name the color', images: [{ mediaType: 'image/png', data: 'fixture' }] }];
  const {server, url} = await listen(async ({ requestId, operation, messages: passed }) => {
    assert.deepEqual(passed, messages);
    return { text: 'red', receipt: { transport: 'claude-code-native', auth: 'subscription', model: 'claude-sonnet-5-5', requestId, operation } };
  });
  try {
    const binding = { fetch: (target, init) => fetch(url + new URL(target).pathname, { ...init, headers: { ...init.headers, Authorization: `Bearer ${key}` } }) };
    const result = await directThink({ DIANA_CLAUDE: binding }, 'image', { probeNative: true })(messages);
    assert.equal(result.text, 'red');
    assert.equal(result.receipt.model, 'claude-sonnet-5-5');
  } finally { server.close(); }
});
