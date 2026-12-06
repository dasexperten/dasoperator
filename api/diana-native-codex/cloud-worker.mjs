import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';

const PORT = 8080;
const IDLE_MS = 30_000;
const response = (status, error) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function isInference(request) {
  return request.method === 'POST' && new URL(request.url).pathname === '/infer';
}

export class NativeCodexService extends WorkerEntrypoint {
  async fetch(request) {
    if (!isInference(request)) return response(404, 'not_found');
    return this.env.NATIVE_CODEX.getByName('workspace-holder').fetch(request);
  }
}

export class DianaCodexContainer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    if (ctx.container?.running) {
      void ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(IDLE_MS));
    }
  }

  async readyPort(container, headers, signal) {
    const port = container.getTcpPort(PORT);
    for (const delay of [0, 5_000, 15_000]) {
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
    const key = this.env.DIANA_CODEX_INGRESS_KEY;
    const accessToken = this.env.DIANA_CODEX_WORKSPACE_ACCESS_TOKEN;
    const container = this.ctx.container;
    if (!container || typeof key !== 'string' || key.length < 32 || !accessToken?.trim()) {
      return response(503, 'native_workspace_not_configured');
    }
    const credentials = { Authorization: `Bearer ${key}` };
    let port;
    try {
      if (!container.running) {
        container.start({
          image: container.images.base, instance: 'basic', enableInternet: true,
          env: { DIANA_CODEX_WORKSPACE_ACCESS_TOKEN: accessToken, DIANA_CODEX_INGRESS_KEY: key },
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
