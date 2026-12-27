import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { completedAnswer, createClaudeInference, hostEnvironment, prepare, verifySubscriptionLogin } from './native.mjs';

const TOKEN = 'sk-ant-oat01-fixture-subscription-token-261206';
const RED = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeUlEQVR4nO3PQQkAMAzAwIqof2UTMxF7HINABFzm7H7dcEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFj12qxUDxeFqrFAAAAABJRU5ErkJggg==';
const init = (over = {}) => JSON.stringify({type: 'system', subtype: 'init', model: 'claude-sonnet-5-6', apiKeySource: 'none', ...over});
const result = (over = {}) => JSON.stringify({type: 'result', subtype: 'success', is_error: false, result: 'OK', ...over});

function fakeSpawn(script) {
  const calls = [];
  const start = (binary, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = () => {};
    let input = '';
    child.stdin.on('data', chunk => { input += chunk; });
    child.stdin.on('finish', () => {
      const call = {binary, args, options, input};
      calls.push(call);
      const {code = 0, out = ''} = script(call);
      child.stdout.end(out);
      setImmediate(() => child.emit('close', code));
    });
    return child;
  };
  return {start, calls};
}

test('system messages become the system prompt; images travel as image blocks', () => {
  const task = prepare({requestId: 'r1', operation: 'image', messages: [
    {role: 'system', content: 'Rules of Diana.'},
    {role: 'user', content: 'What colour?', images: [{mediaType: 'image/png', data: RED, label: 'cart'}]},
  ]});
  assert.match(task.systemText, /Rules of Diana\./);
  const turn = JSON.parse(task.input);
  assert.equal(turn.type, 'user');
  const [text, label, image] = turn.message.content;
  assert.match(text.text, /What colour\?/);
  assert.doesNotMatch(text.text, /Rules of Diana/);
  assert.equal(label.text, 'Attachment 1: cart');
  assert.deepEqual(image.source, {type: 'base64', media_type: 'image/png', data: RED});
});

test('bad input is refused before the CLI starts', () => {
  assert.throws(() => prepare({requestId: '', operation: 'reply', messages: [{role: 'user', content: 'x'}]}), /request_id/);
  assert.throws(() => prepare({requestId: 'a', operation: 'send', messages: [{role: 'user', content: 'x'}]}), /operation/);
  assert.throws(() => prepare({requestId: 'a', operation: 'image', messages: [{role: 'user', content: 'x', images: [{mediaType: 'image/png', data: 'AAAA'}]}]}), /image/);
  assert.throws(() => prepare({requestId: 'a', operation: 'reply', messages: [{role: 'user', content: 'x'}], schema: {type: 'object', properties: {a: {type: 'string'}}, required: ['a']}}), /schema/);
});

test('an ERP request keeps its own words and may carry a PDF; no other operation may', () => {
  const data = Buffer.from('%PDF-1.4 fixture').toString('base64');
  const messages = [{role: 'system', content: 'Read the invoice.'}, {role: 'user', content: 'Total?', documents: [{mediaType: 'application/pdf', data}]}];
  const task = prepare({requestId: 'e1', operation: 'erp', messages});
  assert.match(task.systemText, /Das Experten ERP[^]*Read the invoice\./);
  assert.doesNotMatch(task.systemText, /Diana/);
  assert.deepEqual(JSON.parse(task.input).message.content, [{type: 'text', text: 'Total?'},
    {type: 'document', source: {type: 'base64', media_type: 'application/pdf', data}}]);
  assert.throws(() => prepare({requestId: 'e2', operation: 'reply', messages}), /invalid_document/);
  const fake = [{role: 'user', content: 'x', documents: [{mediaType: 'application/pdf', data: 'AAAA'}]}];
  assert.throws(() => prepare({requestId: 'e3', operation: 'erp', messages: fake}), /invalid_document/);
});

test('only the long ERP operation gets the larger output room', async () => {
  const seen = [];
  const {start} = fakeSpawn(({options}) => { seen.push(options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS); return {out: [init(), result()].join('\n')}; });
  const infer = createClaudeInference({token: TOKEN, start});
  for (const operation of ['erp', 'erp-long', 'reply']) {
    assert.equal((await infer({requestId: 'l1', operation, messages: [{role: 'user', content: 'x'}]})).receipt.operation, operation);
  }
  assert.deepEqual(seen, [undefined, '64000', undefined]);
});

test('only the subscription token reaches the CLI environment', () => {
  process.env.ANTHROPIC_API_KEY = 'must-not-pass';
  process.env.ANTHROPIC_BASE_URL = 'https://elsewhere.invalid';
  const env = hostEnvironment({home: '/tmp/h', token: TOKEN});
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_BASE_URL;
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(env.HOME, '/tmp/h');
});

test('the answer is accepted only from Sonnet on the subscription, with no outside tool', () => {
  assert.deepEqual(completedAnswer([init(), result()].join('\n'), {schema: false}), {text: 'OK', model: 'claude-sonnet-5-6'});
  assert.throws(() => completedAnswer([init({apiKeySource: 'ANTHROPIC_API_KEY'}), result()].join('\n'), {schema: false}), /subscription_required/);
  assert.throws(() => completedAnswer([init({model: 'claude-opus-5-6'}), result()].join('\n'), {schema: false}), /unexpected_model/);
  const tool = JSON.stringify({type: 'assistant', message: {content: [{type: 'tool_use', name: 'Bash', input: {}}]}});
  assert.throws(() => completedAnswer([init(), tool, result()].join('\n'), {schema: false}), /unexpected_tool/);
  assert.throws(() => completedAnswer([init(), result({is_error: true, subtype: 'error_during_execution', result: 'Claude usage limit reached'})].join('\n'), {schema: false}), /subscription_limit/);
  assert.throws(() => completedAnswer(init(), {schema: false}), /incomplete/);
  const structured = completedAnswer([init(), result({structured_output: {color: 'red'}})].join('\n'), {schema: true});
  assert.equal(structured.text, '{"color":"red"}');
});

test('login check demands the subscription token, not an API key', async () => {
  const ok = fakeSpawn(() => ({out: JSON.stringify({loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty'})}));
  await verifySubscriptionLogin({token: TOKEN, start: ok.start});
  assert.deepEqual(ok.calls[0].args, ['auth', 'status', '--json']);
  const key = fakeSpawn(() => ({out: JSON.stringify({loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty'})}));
  await assert.rejects(verifySubscriptionLogin({token: TOKEN, start: key.start}), /subscription_required/);
  await assert.rejects(verifySubscriptionLogin({token: 'sk-ant-api03-x', start: ok.start}), /subscription_required/);
});

test('one inference runs the CLI with no tools and returns a subscription receipt', async () => {
  const fake = fakeSpawn(() => ({out: [init(), result({structured_output: {action: 'reply'}})].join('\n')}));
  const infer = createClaudeInference({token: TOKEN, start: fake.start});
  const out = await infer({requestId: 'r9', operation: 'reply', messages: [{role: 'system', content: 's'}, {role: 'user', content: 'u'}],
    schema: {type: 'object', properties: {action: {type: 'string'}}, required: ['action'], additionalProperties: false}});
  assert.deepEqual(out.receipt, {transport: 'claude-code-native', auth: 'subscription', model: 'claude-sonnet-5-6', requestId: 'r9', operation: 'reply'});
  assert.equal(out.text, '{"action":"reply"}');
  const {args, options} = fake.calls[0];
  assert.deepEqual(args.slice(0, 5), ['-p', '--model', 'sonnet', '--tools', '']);
  assert.ok(args.includes('--strict-mcp-config') && args.includes('--no-session-persistence') && args.includes('--json-schema'));
  assert.equal(options.env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN);
  const wrong = fakeSpawn(() => ({out: [init(), result({structured_output: {action: 7}})].join('\n')}));
  await assert.rejects(createClaudeInference({token: TOKEN, start: wrong.start})({requestId: 'r', operation: 'reply', messages: [{role: 'user', content: 'u'}],
    schema: {type: 'object', properties: {action: {type: 'string'}}, required: ['action'], additionalProperties: false}}), /schema_mismatch/);
});

// Real check against the official CLI. Runs only where a subscription token is provided.
test('live: Sonnet reads the red image through the subscription', {skip: !process.env.DIANA_LIVE_CLAUDE_TOKEN}, async () => {
  const infer = createClaudeInference({token: process.env.DIANA_LIVE_CLAUDE_TOKEN});
  const out = await infer({requestId: 'live-1', operation: 'image', messages: [{role: 'user', content: 'Name the single color of the image in English using one word.', images: [{mediaType: 'image/png', data: RED}]}],
    schema: {type: 'object', properties: {color: {type: 'string'}}, required: ['color'], additionalProperties: false}});
  assert.match(JSON.parse(out.text).color, /red/i);
  assert.equal(out.receipt.auth, 'subscription');
  assert.match(out.receipt.model, /^claude-sonnet-/);
});

test('number, string and array bounds in the schema are accepted and enforced', async () => {
  const schema = {type: 'object', additionalProperties: false, required: ['scores'], properties: {scores: {type: 'object', additionalProperties: false, required: ['c0', 'c1'],
    properties: {c0: {type: 'number', minimum: 0, maximum: 1}, c1: {type: 'number', minimum: 0, maximum: 1}}}}};
  const task = prepare({requestId: 'r', operation: 'context', messages: [{role: 'user', content: 'x'}], schema});
  assert.equal(task.check({scores: {c0: 0.8, c1: 0}}), true);
  assert.equal(task.check({scores: {c0: 1.5, c1: 0}}), false);
  assert.throws(() => prepare({requestId: 'r', operation: 'context', messages: [{role: 'user', content: 'x'}],
    schema: {type: 'object', additionalProperties: false, required: ['a'], properties: {a: {type: 'number', minimum: 'low'}}}}), /schema/);
});
