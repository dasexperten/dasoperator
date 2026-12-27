// =============================================================================
// Claude for the ERP, through the shared subscription runner (Owner 2026-12-27).
//
// The runner `dasoperator-direct-claude` (binding DIANA_CLAUDE) is the official
// Claude Code CLI signed in with the Claude subscription. HARD_RULES 3j-1: no
// Anthropic API key here and no direct call to api.anthropic.com. The ERP has
// its own lane (container) in the runner, so it never makes Diana wait.
//
// The runner has one model, the newest Sonnet, and no token limit or
// temperature to set. Return shape is the same `LlmResult` as the other
// bridges; the router in `./llm.ts` picks the fallback on any failure.
// =============================================================================

/** Label for logs; the model that really answered comes back in `LlmResult.model`. */
export const MODEL_PRO = 'claude-sonnet-5-6';

// For the Claude models on OpenRouter: Claude 5.x thinks by default and thinking counts toward
// max_tokens, so callers' limits stay limits on the visible answer and this room is added on top.
export const THINKING_ROOM = 8000;
export type ClaudeEffort = 'low' | 'medium' | 'high';
export const DEFAULT_EFFORT: ClaudeEffort = 'low';

export interface LlmImage {
  mediaType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
  data: string;
  label?: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  images?: LlmImage[];
  /** PDF files, base64. Only the Claude runner reads them. */
  documents?: Array<{ mediaType: 'application/pdf'; data: string }>;
}

export interface LlmUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  reasoning_tokens?: number;
}

export interface LlmResult {
  text: string;
  usage: LlmUsage;
  model: string;
  /** Which provider actually served the request — for cost analytics later. */
  provider: 'anthropic' | 'deepseek' | 'qwen' | 'openrouter';
}

export interface ClaudeRunnerOptions {
  /** env.DIANA_CLAUDE — service binding to the shared runner. */
  runner: Fetcher | undefined;
  /** Bank statements: up to 280 s in the runner instead of 140. */
  long?: boolean;
  /** Pause before asking a busy runner again. Tests set 0. */
  busyPauseMs?: number;
}

const BUSY_ATTEMPTS = 3;

/** Sonnet on the Claude subscription: text, images and PDF. Every failure reads "HTTP nnn" for the router. */
export async function callPro(messages: ChatMessage[], opts: ClaudeRunnerOptions): Promise<LlmResult> {
  if (typeof opts.runner?.fetch !== 'function') throw new Error('Claude runner failed: HTTP 503 (not configured)');
  const requestId = crypto.randomUUID();
  const operation = opts.long ? 'erp-long' : 'erp';
  const body = JSON.stringify({ requestId, operation, messages });
  let res: Response;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await opts.runner.fetch('https://subscription.internal/infer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Claude-Lane': 'erp' },
        body,
        signal: AbortSignal.timeout(opts.long ? 300_000 : 180_000),
      });
    } catch {
      throw new Error('Claude runner failed: HTTP 504 (no answer)');
    }
    if (res.status !== 409 || attempt >= BUSY_ATTEMPTS) break;
    await res.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, opts.busyPauseMs ?? 5_000));
  }
  const data = await res.json<any>().catch(() => null);
  if (!res.ok) {
    // The runner names its reason with a fixed code, never with content.
    const code = String(data?.reason ?? data?.error ?? '');
    throw new Error(`Claude runner failed: HTTP ${res.status}${/^native_[a-z_]{1,60}$/.test(code) ? ` (${code})` : ''}`);
  }
  const receipt = data?.receipt;
  if (receipt?.transport !== 'claude-code-native' || receipt.auth !== 'subscription' || receipt.requestId !== requestId
    || !/^claude-sonnet-/.test(String(receipt.model)) || typeof data.text !== 'string' || !data.text.trim()) {
    throw new Error('Claude runner failed: HTTP 502 (invalid receipt)');
  }
  // The subscription is not metered per call, so there is no token count to report.
  return { text: data.text, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, model: receipt.model, provider: 'anthropic' };
}
