import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeCodexInference, establishWorkspaceLogin } from './native.mjs';
import { createNativeCodexServer } from './server.mjs';

async function main() {
  const accessToken = process.env.DIANA_CODEX_WORKSPACE_ACCESS_TOKEN;
  delete process.env.DIANA_CODEX_WORKSPACE_ACCESS_TOKEN;
  if (!accessToken?.trim()) throw Error('workspace_access_required');
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-workspace-'));
  try {
    const infer = createNativeCodexInference({ codexHome, timeout: 115_000 });
    const server = createNativeCodexServer({ key: process.env.DIANA_CODEX_INGRESS_KEY, infer });
    await establishWorkspaceLogin({ accessToken, codexHome });
    server.listen(8080, '0.0.0.0');
    process.once('SIGTERM', () => server.close(() => {
      void rm(codexHome, { recursive: true, force: true }).catch(() => undefined);
    }));
  } catch (error) {
    await rm(codexHome, { recursive: true, force: true });
    throw error;
  }
}

main().catch(() => {
  console.error('Diana Codex workspace startup failed');
  process.exitCode = 1;
});
