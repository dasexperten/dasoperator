import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const shim = `export class DurableObject { constructor(ctx, env) { Object.assign(this, {ctx, env}); } };
export class WorkerEntrypoint extends DurableObject {}`;
const hook = registerHooks({resolve(specifier, context, nextResolve) {
  if (specifier === 'cloudflare:workers') return {url: 'data:text/javascript,' + encodeURIComponent(shim), shortCircuit: true};
  return nextResolve(specifier, context);
}});
const {default: publicWorker, DianaClaudeContainer, ClaudeDirectService} = await import('./cloud-worker.mjs');
hook.deregister();

const key = 'fixture private ingress credential 26120600';
const token = 'sk-ant-oat01-fixture';
const request = () => new Request('https://subscription.internal/infer', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{"requestId":"fixture"}'});

test('only the private service binding reaches inference; missing secrets never start a container', async () => {
  let reached = 0;
  const service = new ClaudeDirectService({}, {CF_VERSION_METADATA: {id: 'v7'}, DIANA_CLAUDE: {getByName(name) { assert.equal(name, 'diana-claude:v7'); return {fetch() { reached++; return new Response(null, {status: 204}); }}; }}});
  assert.equal(publicWorker.fetch(request()).status, 404);
  assert.equal((await service.fetch(new Request('https://subscription.internal/health'))).status, 404);
  assert.equal((await service.fetch(request())).status, 204);
  assert.equal(reached, 1);
  const ctx = {container: {running: false, start() { assert.fail('started without secrets'); }}};
  assert.equal((await new DianaClaudeContainer(ctx, {DIANA_CLAUDE_INGRESS_KEY: key}).fetch(request())).status, 503);
  assert.equal((await new DianaClaudeContainer(ctx, {CLAUDE_CODE_OAUTH_TOKEN: token}).fetch(request())).status, 503);
});

test('ERP work gets its own container; any other lane name stays in the shared one', async () => {
  const names = [];
  const service = new ClaudeDirectService({}, {CF_VERSION_METADATA: {id: 'v7'}, DIANA_CLAUDE: {getByName(name) { names.push(name); return {fetch: () => new Response(null, {status: 204})}; }}});
  for (const lane of ['erp', 'other']) {
    const call = request();
    call.headers.set('X-Claude-Lane', lane);
    await service.fetch(call);
  }
  assert.deepEqual(names, ['erp-claude:v7', 'diana-claude:v7']);
});

test('a cold start passes the token and key from Worker secrets and forwards the inference', async () => {
  let started;
  const container = {
    running: false, images: {base: 'img'},
    start(options) { started = options; this.running = true; },
    async setInactivityTimeout() {},
    getTcpPort() { return {fetch: async url => String(url).endsWith('/health') ? Response.json({ready: true}) : Response.json({text: 'ok'})}; },
  };
  const out = await new DianaClaudeContainer({container}, {DIANA_CLAUDE_INGRESS_KEY: key, CLAUDE_CODE_OAUTH_TOKEN: token}).fetch(request());
  assert.equal(out.status, 200);
  assert.deepEqual(started.env, {DIANA_CLAUDE_INGRESS_KEY: key, CLAUDE_CODE_OAUTH_TOKEN: token});
  assert.equal(started.image, 'img');
});
