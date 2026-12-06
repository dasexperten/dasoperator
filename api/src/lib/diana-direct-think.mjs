// Owner 2026-12-06: Diana Direct thinks with Claude Sonnet through the official Claude Code CLI,
// signed in with the Claude subscription. The private runner `dasoperator-direct-claude` is the
// only model route: no API key, no paid fallback. ERP reads Instagram, sends and confirms delivery.
// The light/strong tier names that the Direct code still passes ('gpt-6-luna', 'gpt-6.1-terra')
// are kept as tiers only; both tiers run on Sonnet.
const TIERS = ['gpt-6-luna', 'gpt-6.1-terra'];
const OPERATIONS = ['context', 'image', 'reply'];

export function directSubscriptionConfigured(env) {
  return env.DIANA_CLAUDE_ACTIVE === 'enabled' && typeof env.DIANA_CLAUDE?.fetch === 'function';
}

export async function claudeSubscriptionInference(messages, {binding, requestId, operation, schema}) {
  const response = await binding.fetch('https://subscription.internal/infer', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({requestId, operation, messages, schema}),
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) {
    // The runner names its reason with a fixed code (never content); keep it next to the status.
    const code = await response.json().then(body => body?.reason ?? body?.error).catch(() => null);
    throw Error(`subscription_runner_http_${response.status}${typeof code === 'string' && /^native_[a-z_]{1,60}$/.test(code) ? `:${code}` : ''}`);
  }
  const result = await response.json();
  const receipt = result?.receipt;
  if (receipt?.transport !== 'claude-code-native' || receipt.auth !== 'subscription'
      || typeof receipt.model !== 'string' || !/^claude-sonnet-/.test(receipt.model)
      || receipt.requestId !== requestId || receipt.operation !== operation
      || typeof result.text !== 'string' || !result.text.trim()) throw Error('invalid_subscription_receipt');
  return result;
}

// Real messages go only to the private Claude runner when activation is on.
// The auth-protected synthetic probes can check a configured binding before activation.
export function directThink(env, operation, {probeNative = false} = {}) {
  return async (messages, {model = operation === 'reply' ? 'gpt-6.1-terra' : 'gpt-6-luna', schema} = {}) => {
    if (!OPERATIONS.includes(operation)) throw Error('direct_invalid_operation');
    if (!TIERS.includes(model)) throw Error('direct_invalid_model');
    const binding = env.DIANA_CLAUDE;
    if ((!probeNative && !directSubscriptionConfigured(env)) || typeof binding?.fetch !== 'function') {
      throw Error('direct_subscription_unavailable');
    }
    return claudeSubscriptionInference(messages, {binding, requestId: crypto.randomUUID(), operation, schema});
  };
}
