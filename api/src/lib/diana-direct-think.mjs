import { subscriptionInference } from './diana-subscription-transport.mjs';

export function directSubscriptionConfigured(env) {
  return env.DIANA_NATIVE_CODEX_ACTIVE === 'enabled' && typeof env.DIANA_NATIVE_CODEX?.fetch === 'function';
}

// Real messages can go only to the private official Codex CLI with subscription login.
// The auth-protected synthetic probes can check a configured binding before activation.
export function directThink(env, operation, {probeNative = false} = {}) {
  return async (messages, {model = operation === 'reply' ? 'gpt-6.1-terra' : 'gpt-6-luna', schema} = {}) => {
    if (!['context', 'image', 'reply'].includes(operation)) throw Error('direct_invalid_operation');
    if (!['gpt-6-luna', 'gpt-6.1-terra'].includes(model)) throw Error('direct_invalid_model');
    const binding = env.DIANA_NATIVE_CODEX;
    if ((!probeNative && !directSubscriptionConfigured(env)) || typeof binding?.fetch !== 'function') {
      throw Error('direct_subscription_unavailable');
    }
    return subscriptionInference(messages, {binding, requestId: crypto.randomUUID(), operation, model, schema});
  };
}
