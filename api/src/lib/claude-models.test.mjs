import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
let build; const require = createRequire(import.meta.url);
try { ({ build } = require('esbuild')); } catch { ({ build } = createRequire(new URL('../../../workers/package.json', import.meta.url))('esbuild')); }
const here = fileURLToPath(new URL('.', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'claude-models-')), outfile = join(dir, 'out.mjs');
await build({ stdin: { resolveDir: here, loader: 'ts', contents:
  `export * as direct from './anthropic';export * as router from './llm';export {checkClaudeModels} from './claude-models-check';export {draftReply} from './email-draft';` },
  outfile, bundle: true, platform: 'node', format: 'esm' });
const { direct, router, checkClaudeModels, draftReply } = await import(pathToFileURL(outfile)); rmSync(dir, { recursive: true });

const env = { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-test', OPENROUTER_ERP: 'test', DEEPSEEK_API_KEY: 'test' };
const ask = [{ role: 'user', content: 'Hi' }];
// Answers like Claude 5.x: thinking first, 400 on sampling parameters and on fixed thinking budgets.
async function withClaude(run, { stop = 'end_turn', finish = 'stop' } = {}) {
  const sent = [], orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body); sent.push({ url: String(url), body });
    const claude = /claude/.test(body.model);
    if (claude && ['temperature', 'top_p', 'top_k'].some(k => k in body)) return new Response('sampling rejected', { status: 400 });
    if (/anthropic\.com/.test(url)) return Response.json({ model: body.model, stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'OK' }] });
    return Response.json({ model: body.model, choices: [{ finish_reason: claude ? finish : 'stop', message: { content: 'OK' } }] });
  };
  try { return { result: await run(), sent }; } finally { globalThis.fetch = orig; }
}

test('every Claude route names a current model, sends no temperature and leaves room to think', async () => {
  const { result, sent } = await withClaude(() => checkClaudeModels(env));
  assert.ok(result.every(r => r.ok), JSON.stringify(result));
  assert.deepEqual(sent.map(s => s.body.model).sort(), ['anthropic/claude-haiku-5.5', 'anthropic/claude-opus-5.6',
    'anthropic/claude-sonnet-5.6', 'claude-haiku-5-5', 'claude-sonnet-5-6']);
  for (const { body } of sent) {
    assert.ok(body.max_tokens > 4000, 'thinking must not eat a small answer limit');
    assert.equal(body.output_config?.effort ?? body.reasoning?.effort, 'low');
  }
});
test('a caller temperature reaches DeepSeek but never Claude', async () => {
  for (const prefer of ['anthropic', 'openrouter', 'auto']) {
    const { result, sent } = await withClaude(() => router.callPro(ask, { env, prefer, temperature: 0.5, maxTokens: 100 }));
    assert.notEqual(result.provider, 'deepseek'); assert.ok(!('temperature' in sent[0].body));
  }
  const { sent } = await withClaude(() => router.callPro(ask, { env, prefer: 'deepseek', temperature: 0.5 }));
  assert.equal(sent[0].body.temperature, 0.5);
});
test('a refusal is a failure, not an answer; auto moves on to DeepSeek', async () => {
  await assert.rejects(withClaude(() => direct.callPro(ask, { oauthToken: 'sk-ant-oat-test' }), { stop: 'refusal' }), /refused/);
  await assert.rejects(withClaude(() => direct.callAnthropicRaw({ oauthToken: 'sk-ant-oat-test', model: 'claude-sonnet-5-6', messages: ask }), { stop: 'refusal' }), /refused/);
  await assert.rejects(withClaude(() => router.callPro(ask, { env, prefer: 'openrouter' }), { finish: 'content_filter' }), /refused/);
  const { result } = await withClaude(() => router.callPro(ask, { env, prefer: 'auto' }), { stop: 'refusal' });
  assert.equal(result.provider, 'deepseek');
});
test('the letter writer uses Opus 5.6 and never saves an error text as a draft', async () => {
  const mail = { sender: 'a', subject: 'b', body: 'c' };
  const e = { ...env, DB: { prepare() { throw Error('none'); } }, ARCHIVE: { get: async () => null } };
  const { sent } = await withClaude(() => draftReply(e, mail));
  const opus = sent.find(s => /claude/.test(s.body.model)).body;
  assert.equal(opus.model, 'anthropic/claude-opus-5.6'); assert.equal(opus.reasoning.effort, 'medium');
  await assert.rejects(withClaude(() => draftReply(e, mail), { finish: 'content_filter' }), /refused/);
});
