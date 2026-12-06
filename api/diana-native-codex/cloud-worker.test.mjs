import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const shim = `export class DurableObject { constructor(ctx, env) { Object.assign(this, {ctx, env}); } };
export class WorkerEntrypoint extends DurableObject {}`;
const hook = registerHooks({resolve(specifier, context, nextResolve) {
  if (specifier === 'cloudflare:workers') {
    return {url: 'data:text/javascript,' + encodeURIComponent(shim), shortCircuit: true};
  }
  return nextResolve(specifier, context);
}});
const {default: publicWorker, DianaCodexContainer, NativeCodexService} = await import('./cloud-worker.mjs');
hook.deregister();

const key = 'fixture private service credential 261206';
const access = 'fixture official workspace credential 261206';
const env = {DIANA_CODEX_INGRESS_KEY: key, DIANA_CODEX_WORKSPACE_ACCESS_TOKEN: access};
const request = () => new Request('https://subscription.internal/infer', {
  method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{"requestId":"fixture"}',
});

test('only the named private service reaches inference, and an unprovisioned workspace never starts', async () => {
  let reached = 0;
  const runner = {fetch() { reached++; return new Response(null, {status: 204}); }};
  const service = new NativeCodexService({}, {NATIVE_CODEX: {getByName(name) {
    assert.equal(name, 'workspace-holder'); return runner;
  }}});
  assert.equal(publicWorker.fetch(request()).status, 404);
  assert.equal((await service.fetch(new Request('https://subscription.internal/health'))).status, 404);
  assert.equal((await service.fetch(request())).status, 204);
  assert.equal(reached, 1);
  const ctx = {container: {running: false, start() { assert.fail('missing workspace token started a container'); }}};
  const unprovisioned = new DianaCodexContainer(ctx, {DIANA_CODEX_INGRESS_KEY: key});
  assert.equal((await unprovisioned.fetch(request())).status, 503);
});

test('startup after each replacement reuses the workspace login and authenticates exactly one inference', async () => {
  let starts = 0;
  let fetched = 0;
  const container = {
    running: false,
    images: {base: 'fixture-image'},
    start(options) {
      assert.equal(options.env.DIANA_CODEX_WORKSPACE_ACCESS_TOKEN, access);
      assert.equal(options.image, 'fixture-image');
      this.running = true;
      starts++;
    },
    async setInactivityTimeout(timeout) { assert.equal(timeout, 30_000); },
    getTcpPort(port) {
      assert.equal(port, 8080);
      return {async fetch(target, init) {
        if (target === 'http://container/health') {
          assert.equal(init.headers.Authorization, `Bearer ${key}`);
          return Response.json({ready: true});
        }
        assert.equal(target.url, 'http://container/infer');
        assert.equal(target.headers.get('Authorization'), `Bearer ${key}`);
        assert.equal(target.headers.get('DIANA_CODEX_WORKSPACE_ACCESS_TOKEN'), null);
        assert.deepEqual(await target.json(), {requestId: 'fixture'});
        fetched++;
        return Response.json({text: 'fixture'});
      }};
    },
  };
  const ctx = {container, blockConcurrencyWhile(task) { return task(); }};
  const runner = new DianaCodexContainer(ctx, env);
  assert.equal((await runner.fetch(request())).status, 200);
  container.running = false;
  assert.equal((await runner.fetch(request())).status, 200);
  assert.equal(starts, 2);
  assert.equal(fetched, 2);
});
