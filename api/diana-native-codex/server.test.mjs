import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { directThink } from '../src/lib/diana-direct-think.mjs';
import { createNativeCodexServer } from './server.mjs';

const key = 'test fixture for the private ERP ingress credential';

async function fixture(t, infer) {
  const server = createNativeCodexServer({ key, infer });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
  });
  const localOrigin = `http://127.0.0.1:${server.address().port}`;
  return {
    localOrigin,
    authorized(url, init) {
      const headers = new Headers(init?.headers);
      headers.set('Authorization', `Bearer ${key}`);
      return fetch(localOrigin + new URL(url).pathname, { ...init, headers });
    },
  };
}

test('the exact ERP request crosses the private ingress and verifies the subscription receipt', async t => {
  const messages = [{ role: 'user', content: 'Name the color', images: [{ mediaType: 'image/png', data: 'fixture' }] }];
  const { authorized, localOrigin } = await fixture(t, async ({ requestId, operation, model, messages: passed }) => {
    assert.deepEqual(passed, messages);
    return { text: 'red', receipt: { transport: 'codex-native', auth: 'subscription', requestId, operation, model } };
  });
  const response = await fetch(`${localOrigin}/infer`, { method: 'POST' });
  assert.equal(response.status, 404);
  const result = await directThink({ DIANA_NATIVE_CODEX: { fetch: authorized } }, 'image', { probeNative: true })(messages);
  assert.equal(result.text, 'red');
  assert.equal(result.receipt.model, 'gpt-6-luna');
});

test('a concurrent request does not start another Codex process and raw errors stay private', async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let calls = 0;
  const { authorized } = await fixture(t, async () => {
    calls++;
    started.resolve();
    await finish.promise;
    throw Error('private model prompt or credential error');
  });
  const url = 'https://subscription.internal/infer';
  const request = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
  const first = authorized(url, request);
  await started.promise;
  try {
    assert.equal((await authorized(url, request)).status, 409);
  } finally {
    finish.resolve();
  }
  const response = await first;
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'native_inference_failed' });
  assert.equal(calls, 1);
});
