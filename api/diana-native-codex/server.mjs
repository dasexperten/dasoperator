import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createNativeCodexInference } from './native.mjs';

const MAX_REQUEST_BYTES = 34 * 1024 * 1024;
const INPUT_ERRORS = new Set([
  'native_invalid_request_id', 'native_invalid_operation', 'native_invalid_model',
  'native_invalid_messages', 'native_invalid_image', 'native_invalid_schema', 'native_input_limit',
]);

function send(response, status, body) {
  if (response.destroyed) return;
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

export function createNativeCodexServer({ key, infer = createNativeCodexInference() } = {}) {
  if (typeof key !== 'string' || Buffer.byteLength(key) < 32) throw Error('native_ingress_key_required');
  const authorization = Buffer.from(`Bearer ${key}`);
  let running = false;
  return createServer({ requestTimeout: 20_000, headersTimeout: 10_000 }, async (request, response) => {
    response.on('error', () => {});
    const health = request.method === 'GET' && request.url === '/health';
    const inference = request.method === 'POST' && request.url === '/infer';
    if (!health && !inference) return send(response, 404, { error: 'not_found' });
    const supplied = Buffer.from(request.headers.authorization ?? '');
    if (supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) {
      return send(response, 404, { error: 'not_found' });
    }
    if (health) return send(response, 200, { ready: true });
    if (request.headers['content-type']?.split(';', 1)[0] !== 'application/json') {
      return send(response, 415, { error: 'json_required' });
    }
    if (running) return send(response, 409, { error: 'native_busy' });
    if (Number(request.headers['content-length']) > MAX_REQUEST_BYTES) {
      return send(response, 413, { error: 'request_too_large' });
    }

    running = true;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > MAX_REQUEST_BYTES) {
          response.setHeader('Connection', 'close');
          return send(response, 413, { error: 'request_too_large' });
        }
        chunks.push(chunk);
      }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks, size)); } catch {
        return send(response, 400, { error: 'invalid_json' });
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return send(response, 400, { error: 'invalid_request' });
      }
      const result = await infer(input);
      send(response, 200, result);
    } catch (error) {
      const code = error?.message;
      if (INPUT_ERRORS.has(code)) send(response, 400, { error: code });
      else if (code === 'native_subscription_required') send(response, 503, { error: code });
      else if (code === 'native_cli_timeout') send(response, 504, { error: code });
      else send(response, 502, { error: 'native_inference_failed' });
    } finally {
      running = false;
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  createNativeCodexServer({ key: process.env.DIANA_CODEX_INGRESS_KEY }).listen(8080, '127.0.0.1');
}
