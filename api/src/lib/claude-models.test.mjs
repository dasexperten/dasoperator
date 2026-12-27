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
  `export * as direct from './anthropic';export * as router from './llm';export {checkClaudeModels} from './claude-models-check';export {draftReply} from './email-draft';export {parseStatement} from './bank-statement-parser';export {suggestRuleFromAssignment} from './bank-match-rule-suggest';export {checkDianaVoice} from './diana-voice-check';` },
  outfile, bundle: true, platform: 'node', format: 'esm' });
const { direct, router, checkClaudeModels, draftReply, parseStatement, suggestRuleFromAssignment, checkDianaVoice } = await import(pathToFileURL(outfile)); rmSync(dir, { recursive: true });

const ask = [{ role: 'user', content: 'Hi' }];
const keys = { OPENROUTER_ERP: 'test', DEEPSEEK_API_KEY: 'test' };
// The runner as the ERP sees it: the service binding with its receipt.
function fakeRunner(answer = () => 'OK') {
  const calls = [];
  return { calls, async fetch(_url, init) {
    const body = JSON.parse(init.body); calls.push({ body, lane: new Headers(init.headers).get('X-Claude-Lane') });
    const text = answer(body, calls.length);
    if (text instanceof Response) return text;
    return Response.json({ text, receipt: { transport: 'claude-code-native', auth: 'subscription', model: 'claude-sonnet-5-6', requestId: body.requestId, operation: body.operation } });
  } };
}
// OpenRouter and DeepSeek. Claude 5.x answers 400 to sampling parameters. Nothing may call Anthropic itself.
async function withPaid(run, { finish = 'stop' } = {}) {
  const sent = [], orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.doesNotMatch(String(url), /anthropic\.com/);
    const body = JSON.parse(init.body); sent.push(body);
    const claude = /claude/.test(body.model);
    if (claude && ['temperature', 'top_p', 'top_k'].some(k => k in body)) return new Response('sampling rejected', { status: 400 });
    return Response.json({ model: body.model, choices: [{ finish_reason: claude ? finish : 'stop', message: { content: 'OK' } }] });
  };
  try { return { result: await run(), sent }; } finally { globalThis.fetch = orig; }
}

test('the self-check covers the runner with text and PDF, and the three paid Claude models', async () => {
  const runner = fakeRunner(b => b.messages[0].documents ? '4821' : 'OK');
  const { result, sent } = await withPaid(() => checkClaudeModels({ ...keys, DIANA_CLAUDE: runner }));
  assert.ok(result.every(r => r.ok), JSON.stringify(result)); assert.equal(result.length, 6);
  assert.ok(runner.calls.every(c => c.lane === 'erp' && /^erp(-long)?$/.test(c.body.operation)));
  assert.deepEqual(sent.map(b => b.model).sort(), ['anthropic/claude-haiku-5.5', 'anthropic/claude-opus-5.6', 'anthropic/claude-sonnet-5.6']);
  for (const body of sent) { assert.ok(body.max_tokens > 4000, 'thinking must not eat a small answer limit'); assert.equal(body.reasoning.effort, 'low'); }
  const broken = await withPaid(() => checkClaudeModels({ ...keys, DIANA_CLAUDE: fakeRunner(() => Response.json({ error: 'native_subscription_required' }, { status: 503 })) }));
  assert.equal(broken.result[0].error, 'http_503_native_subscription_required');
});
test('pinned and auto calls go to the runner; the default stays DeepSeek with its temperature', async () => {
  for (const prefer of ['anthropic', 'auto']) for (const call of [router.callPro, router.callFlash]) {
    const runner = fakeRunner();
    const { result, sent } = await withPaid(() => call(ask, { env: { ...keys, DIANA_CLAUDE: runner }, prefer, temperature: 0.5, maxTokens: 100 }));
    assert.equal(result.provider, 'anthropic'); assert.equal(runner.calls.length, 1); assert.equal(sent.length, 0);
  }
  const { sent } = await withPaid(() => router.callPro(ask, { env: { ...keys, DIANA_CLAUDE: fakeRunner() }, temperature: 0.5 }));
  assert.equal(sent[0].temperature, 0.5); assert.doesNotMatch(sent[0].model, /claude/);
});
test('any runner failure moves auto on to DeepSeek and stays a failure when Claude is pinned', async () => {
  const failures = [() => Response.json({ error: 'native_inference_failed', reason: 'native_turn_failed' }, { status: 502 }),
    () => Response.json({ error: 'native_subscription_limit' }, { status: 503 }), () => { throw Error('lost'); }, () => ''];
  for (const failure of failures) {
    const env = { ...keys, DIANA_CLAUDE: fakeRunner(failure) };
    assert.equal((await withPaid(() => router.callPro(ask, { env, prefer: 'auto' }))).result.provider, 'deepseek');
    await assert.rejects(withPaid(() => router.callPro(ask, { env, prefer: 'anthropic' })), /HTTP 50\d/);
  }
});
test('a busy runner is asked again, at most three times', async () => {
  const busy = () => Response.json({ error: 'native_busy' }, { status: 409 });
  const once = fakeRunner((_b, n) => n === 1 ? busy() : 'OK');
  assert.equal((await direct.callPro(ask, { runner: once, busyPauseMs: 0 })).text, 'OK'); assert.equal(once.calls.length, 2);
  const always = fakeRunner(busy);
  await assert.rejects(direct.callPro(ask, { runner: always, busyPauseMs: 0 }), /HTTP 409 \(native_busy\)/); assert.equal(always.calls.length, 3);
});
test('bank statements, match rules and the voice check run on the subscription, paid Claude only in reserve', async () => {
  const statement = '{"transactions":[{"external_id":"1","amount":5}]}';
  const ctx = { tx: { direction: 'outgoing', contragent_name: 'A', contragent_inn: '1', payment_purpose: 'Rent', amount: 100, currency: 'RUB' },
    operation: { reference: 'r', operation_type: 'expense', partner_id: 'p', our_company_id: 'c' }, partner: null };
  const tasks = [
    ['erp-long', '```json\n' + statement + '\n```', env => parseStatement(env, 'text', 'a.csv'), r => r.transactions.length === 1],
    ['erp', '{"should_create_rule":true,"purpose_pattern":"Rent","rationale":"x"}', env => suggestRuleFromAssignment(env, ctx), r => r.purpose_pattern === 'Rent'],
    ['erp', '{"ok":false,"why":"soft"}', env => checkDianaVoice(env, 'v', 'reply', 'in'), r => r.ok === false],
  ];
  for (const [operation, answer, run, good] of tasks) {
    const runner = fakeRunner(() => answer);
    const { result, sent } = await withPaid(() => run({ ...keys, DIANA_CLAUDE: runner }));
    assert.ok(good(result)); assert.equal(runner.calls[0].body.operation, operation); assert.equal(sent.length, 0);
    const down = { ...keys, DIANA_CLAUDE: fakeRunner(() => Response.json({ error: 'native_cli_timeout' }, { status: 504 })) };
    const reserve = await withPaid(() => run(down).catch(() => null));
    assert.deepEqual(reserve.sent.map(b => /^anthropic\/claude-/.test(b.model)), [true]);
  }
});
test('a PDF never reaches a model that cannot read it', async () => {
  const pdf = [{ role: 'user', content: 'x', documents: [{ mediaType: 'application/pdf', data: 'JVBERi0=' }] }];
  await assert.rejects(router.callPro(pdf, { env: { ...keys, DIANA_CLAUDE: fakeRunner() }, prefer: 'auto' }), /PDF/);
});
test('the letter writer uses the subscription, Opus 5.6 in reserve, and never saves an error text as a draft', async () => {
  const mail = { sender: 'a', subject: 'b', body: 'c' };
  const e = { ...keys, DB: { prepare() { throw Error('none'); } }, ARCHIVE: { get: async () => null } };
  const runner = fakeRunner(() => 'Dear partner');
  const normal = await withPaid(() => draftReply({ ...e, DIANA_CLAUDE: runner }, mail));
  assert.equal(normal.result.draft, 'Dear partner'); assert.ok(!normal.sent.some(b => /claude/.test(b.model)));
  const { sent } = await withPaid(() => draftReply(e, mail));
  const opus = sent.find(b => /claude/.test(b.model));
  assert.equal(opus.model, 'anthropic/claude-opus-5.6'); assert.equal(opus.reasoning.effort, 'medium');
  await assert.rejects(withPaid(() => draftReply(e, mail), { finish: 'content_filter' }), /refused/);
});
