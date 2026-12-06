import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readFile, stat} from 'node:fs/promises';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {createNativeCodexInference, establishWorkspaceLogin} from './native.mjs';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/DsAAAAASUVORK5CYII=';
const OUTPUT = {
  type: 'object', required: ['items'], additionalProperties: false,
  properties: {items: {type: 'array', items: {
    type: 'object', required: ['color', 'comment'], additionalProperties: false,
    properties: {color: {enum: ['red', 'blue']}, comment: {type: ['string', 'null']}},
  }}},
};
const RESULT = {items: [{color: 'red', comment: null}]};
const REQUEST = {
  requestId: 'event-check', operation: 'image', model: 'gpt-6.1-terra', schema: OUTPUT,
  messages: [{role: 'system', content: 'Classify the swatch.'}, {
    role: 'user', content: 'Synthetic private marker',
    images: [{mediaType: 'image/png', data: PNG, label: 'Test swatch'}],
  }],
};
const receipt = {
  transport: 'codex-native', auth: 'subscription', model: 'gpt-6.1-terra',
  requestId: 'event-check', operation: 'image',
};
const complete = {type: 'turn.completed', usage: {input_tokens: 1, output_tokens: 1}};
const answer = (text = JSON.stringify(RESULT)) => ({type: 'item.completed', item: {type: 'agent_message', text}});
const DEFAULT_EVENTS = [{type: 'thread.started'}, {type: 'turn.started'}, answer(), complete];

function fakeCli({login = 'Logged in using ChatGPT', events = DEFAULT_EVENTS, exit = 0, stalled = false} = {}) {
  const calls = [];
  const start = (binary, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = options.stdio[2] === 'pipe' ? new PassThrough() : null;
    child.kill = signal => { child.emit('close', null, signal); };
    const call = {binary, args, options, input: '', images: []};
    calls.push(call);
    child.stdin.on('data', chunk => { call.input += chunk.toString('utf8'); });
    child.stdin.on('end', async () => {
      if (args.at(-1) === 'status') {
        child.stderr.end(login + '\n');
        child.emit('close', 0);
        return;
      }
      if (args.at(-1) === '--with-access-token') {
        child.stdout.end();
        child.emit('close', exit);
        return;
      }
      if (stalled) return;
      for (const [index, arg] of args.entries()) {
        if (arg === '--image') call.images.push(await readFile(args[index + 1]));
        if (arg === '--output-schema') call.schema = JSON.parse(await readFile(args[index + 1], 'utf8'));
      }
      child.stdout.end(events.map(event => typeof event === 'string' ? event : JSON.stringify(event)).join('\n'));
      child.emit('close', exit);
    });
    return child;
  };
  return {calls, start};
}

test('restarts can use an official workspace login through stdin without exporting its credential to inference', async () => {
  const cli = fakeCli({login: 'Logged in using access token'});
  const accessToken = 'synthetic workspace credential';
  const codexHome = '/synthetic-private-codex-home';
  await establishWorkspaceLogin({accessToken, codexHome, start: cli.start});
  await createNativeCodexInference({start: cli.start, codexHome})(REQUEST);
  const [login, check, nextCheck, inference] = cli.calls;
  assert.deepEqual(login.args.slice(-2), ['login', '--with-access-token']);
  assert.equal(login.input, accessToken + '\n');
  for (const call of [login, check, nextCheck, inference]) {
    assert.equal(call.options.env.CODEX_HOME, codexHome);
    assert.equal(Object.values(call.options.env).includes(accessToken), false);
    assert.equal(call.args.includes(accessToken), false);
  }
  assert.doesNotMatch(inference.input, /synthetic workspace credential/);
  const wrongLogin = fakeCli({login: 'Logged in using an API key'});
  await assert.rejects(establishWorkspaceLogin({accessToken, codexHome, start: wrongLogin.start}), /native_subscription_required/);
  assert.equal(wrongLogin.calls.length, 2);
});

test('runs subscription-only CLI with task inputs in stdin and returns the legacy receipt', async () => {
  const f = fakeCli();
  const infer = createNativeCodexInference({start: f.start});
  assert.deepEqual(await infer(REQUEST), {text: JSON.stringify(RESULT), receipt});
  const [status, run] = f.calls;
  assert.deepEqual(status.args.slice(-2), ['login', 'status']);
  assert.equal(status.input, '');
  assert.equal(run.binary, 'codex');
  for (const flag of ['--ephemeral', '--ignore-user-config', '--ignore-rules', '--json',
    'forced_login_method="chatgpt"', 'model_provider="openai"', 'web_search="disabled"',
    'read-only', 'hooks', 'shell_tool', 'unified_exec', 'plugins', 'apps']) assert.ok(run.args.includes(flag), flag);
  assert.deepEqual(run.args.slice(-2), ['--', '-']);
  assert.equal(run.args.includes(REQUEST.messages[1].content), false);
  assert.equal(run.args.includes(PNG), false);
  assert.doesNotMatch(run.input, /iVBOR/);
  assert.match(run.input, /Synthetic private marker/);
  assert.match(run.input, /Test swatch/);
  assert.deepEqual(run.schema, OUTPUT);
  assert.deepEqual(run.images, [Buffer.from(PNG, 'base64')]);
  assert.equal(run.options.stdio[2], 'ignore');
  await assert.rejects(stat(run.options.cwd), {code: 'ENOENT'});
});

test('ignores inherited API, auth and endpoint overrides, including in login probe', async () => {
  const names = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL',
    'CHATGPT_BASE_URL', 'HTTP_PROXY', 'HTTPS_PROXY', 'CODEX_WORKLOAD_IDENTITY_TOKEN'];
  const old = new Map(names.map(name => [name, process.env[name]]));
  try {
    for (const name of names) process.env[name] = 'DUMMY_VALUE';
    const f = fakeCli();
    await createNativeCodexInference({start: f.start})(REQUEST);
    for (const call of f.calls) for (const name of names) assert.equal(Object.hasOwn(call.options.env, name), false);
  } finally {
    for (const [name, value] of old) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('refuses an API login before showing the request to the CLI', async () => {
  const f = fakeCli({login: 'API key configured - never expose this'});
  await assert.rejects(createNativeCodexInference({start: f.start})(REQUEST), {message: 'native_subscription_required'});
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].input, '');
});

test('accepts the host’s stored Codex enterprise access-token login without a child env token', async () => {
  const f = fakeCli({login: 'Logged in using access token'});
  await createNativeCodexInference({start: f.start})(REQUEST);
  assert.equal(f.calls[1].options.env.CODEX_ACCESS_TOKEN, undefined);
});

test('supports text without a schema with the default Luna model and rejects unknown request types', async () => {
  const f = fakeCli({events: [answer('Text only'), complete]});
  const infer = createNativeCodexInference({start: f.start});
  const request = {requestId: 'context-check', operation: 'context', messages: [{role: 'user', content: 'Test'}]};
  assert.deepEqual(await infer(request), {text: 'Text only', receipt: {...receipt,
    model: 'gpt-6-luna', requestId: 'context-check', operation: 'context'}});
  assert.equal(f.calls.at(-1).args.includes('--output-schema'), false);
  await assert.rejects(infer({...request, operation: 'send'}), {message: 'native_invalid_operation'});
  await assert.rejects(infer({...request, model: 'custom'}), {message: 'native_invalid_model'});
  await assert.rejects(infer({...request, requestId: ''}), {message: 'native_invalid_request_id'});
  await assert.rejects(infer({...request, messages: [{role: 'developer', content: 'Test'}]}), {message: 'native_invalid_messages'});
  await assert.rejects(infer({...request, schema: {...OUTPUT, unknownKeyword: true}}), {message: 'native_invalid_schema'});
  await assert.rejects(infer({...REQUEST, messages: [{role: 'user', content: 'Test', images: [
    {mediaType: 'image/jpeg', data: PNG},
  ]}]}), {message: 'native_invalid_image'});
  assert.equal(f.calls.length, 2);
});

test('requires success, a terminal event and a final answer and rejects attempted tool calls', async () => {
  for (const [options, message] of [
    [{exit: 1}, 'native_cli_failed'],
    [{events: [answer()]}, 'native_incomplete_answer'],
    [{events: [complete]}, 'native_incomplete_answer'],
    [{events: [answer(), {type: 'turn.failed', error: 'PRIVATE'}]}, 'native_turn_failed'],
    [{events: [answer(), {type: 'error', message: 'PRIVATE'}, complete]}, 'native_turn_failed'],
    [{events: [answer(), complete, complete]}, 'native_invalid_event'],
    [{events: ['Not JSON and may hold PRIVATE input']}, 'native_invalid_event'],
    [{events: [{type: 'item.started', item: {type: 'command_execution'}}, answer(), complete]}, 'native_unexpected_tool'],
  ]) {
    const f = fakeCli(options);
    await assert.rejects(createNativeCodexInference({start: f.start})(REQUEST), {message});
    await assert.rejects(stat(f.calls.at(-1).options.cwd), {code: 'ENOENT'});
  }
});

test('validates structured model output against nested fields, enums and nullable values', async () => {
  for (const text of [
    'Plain text',
    JSON.stringify({items: [], extra: true}),
    JSON.stringify({items: [{color: 'green', comment: null}]}),
    JSON.stringify({items: [{color: 'red', comment: 4}]}),
    JSON.stringify({items: [{color: 'red'}]}),
  ]) {
    const f = fakeCli({events: [answer(text), complete]});
    await assert.rejects(createNativeCodexInference({start: f.start})(REQUEST), {message: 'native_output_schema_mismatch'});
  }
});

test('kills an overdue CLI and removes its image and schema workspace', async () => {
  const f = fakeCli({stalled: true});
  await assert.rejects(createNativeCodexInference({start: f.start, timeout: 30})(REQUEST), {message: 'native_cli_timeout'});
  await assert.rejects(stat(f.calls.at(-1).options.cwd), {code: 'ENOENT'});
});
