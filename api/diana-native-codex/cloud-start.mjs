import { createNativeCodexInference, verifyNativeChatGPTLogin } from './native.mjs';
import { createNativeCodexServer } from './server.mjs';

async function main() {
  const codexHome = process.env.CODEX_HOME;
  if (!codexHome) throw Error('native_subscription_required');
  const infer = createNativeCodexInference({ codexHome, timeout: 115_000 });
  const server = createNativeCodexServer({ key: process.env.DIANA_CODEX_INGRESS_KEY, infer });
  await verifyNativeChatGPTLogin({ codexHome });
  server.listen(8080, '0.0.0.0');
  process.once('SIGTERM', () => server.close());
}

main().catch(() => {
  console.error('Diana Codex requires an active browser sign-in to ChatGPT');
  process.exitCode = 1;
});
