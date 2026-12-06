import { createClaudeInference, verifySubscriptionLogin } from './native.mjs';
import { createClaudeServer } from './server.mjs';

// The token arrives from the Worker secret at every container start, so a restart needs no person.
async function main() {
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const key = process.env.DIANA_CLAUDE_INGRESS_KEY;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.DIANA_CLAUDE_INGRESS_KEY;
  await verifySubscriptionLogin({ token });
  const server = createClaudeServer({ key, infer: createClaudeInference({ token, timeout: 140_000 }) });
  server.listen(8080, '0.0.0.0');
  process.once('SIGTERM', () => server.close());
}

main().catch(() => {
  console.error('Diana Claude requires the subscription sign-in token');
  process.exitCode = 1;
});
