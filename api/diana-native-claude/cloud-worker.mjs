import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';

const PORT = 8080;
const IDLE_MS = 10 * 60_000;
const response = (status, error) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function isInference(request) {
  return request.method === 'POST' && new URL(request.url).pathname === '/infer';
}

// Reached only through the ERP service binding; the Worker has no public route.
export class ClaudeDirectService extends WorkerEntrypoint {
  async fetch(request) {
    if (!isInference(request)) return response(404, 'not_found');
    // A new deploy gets a fresh container: a warm one never keeps serving old runner code.
    const version = this.env.CF_VERSION_METADATA?.id ?? 'unversioned';
    // One container answers one request at a time. ERP work has its own, so it never makes Diana or a seat wait.
    const lane = request.headers.get('X-Claude-Lane') === 'erp' ? 'erp-claude' : 'diana-claude';
    return this.env.DIANA_CLAUDE.getByName(`${lane}:${version}`).fetch(request);
  }
}

export class DianaClaudeContainer extends DurableObject {
  async readyPort(container, headers, signal) {
    const port = container.getTcpPort(PORT);
    for (const delay of [0, 2_000, 4_000, 8_000, 16_000]) {
      if (delay) await pause(delay);
      if (!container.running || signal.aborted) break;
      try {
        const check = await port.fetch('http://container/health', {
          headers, signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
        });
        if (check.ok && (await check.json()).ready === true) return port;
      } catch { /* the container may still be starting */ }
    }
    throw Error('native_container_not_ready');
  }

  async fetch(request) {
    if (!isInference(request)) return response(404, 'not_found');
    const key = this.env.DIANA_CLAUDE_INGRESS_KEY;
    const token = this.env.CLAUDE_CODE_OAUTH_TOKEN;
    const container = this.ctx.container;
    if (!container || typeof key !== 'string' || key.length < 32 || typeof token !== 'string' || !token) {
      return response(503, 'native_workspace_not_configured');
    }
    const credentials = { Authorization: `Bearer ${key}` };
    let port;
    try {
      if (!container.running) {
        container.start({
          image: container.images.base, instance: 'basic', enableInternet: true,
          env: { DIANA_CLAUDE_INGRESS_KEY: key, CLAUDE_CODE_OAUTH_TOKEN: token },
        });
      }
      await container.setInactivityTimeout(IDLE_MS);
      port = await this.readyPort(container, credentials, request.signal);
    } catch {
      return response(503, 'native_workspace_not_ready');
    }
    try {
      return await port.fetch(new Request('http://container/infer', {
        method: 'POST', headers: { ...credentials, 'Content-Type': request.headers.get('Content-Type') ?? '' },
        body: request.body, duplex: 'half', signal: request.signal,
      }));
    } catch {
      return response(502, 'native_inference_connection_failed');
    }
  }
}

export default { fetch() { return response(404, 'not_found'); } };
