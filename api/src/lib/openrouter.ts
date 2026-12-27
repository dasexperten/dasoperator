// =============================================================================
// OpenRouter bridge — Anthropic models via OpenRouter (ERP contour).
// =============================================================================
//
// Why this exists alongside ./anthropic.ts (direct OAuth bridge):
//   The direct OAuth bridge occasionally hits HTTP 524 (Cloudflare edge
//   timeout) on slower calls — e.g. the bank-statement parser feeding a
//   multi-page PDF through a 16k-token extraction prompt. OpenRouter proxies
//   the same Anthropic models (routed here via Amazon Bedrock) without the
//   OAuth identity-preamble dance and has proven more reliable for these
//   longer-running calls. Per Aram (2026-07-06): route bank-statement parser
//   + operation-matcher rule suggester through OpenRouter instead.
//
// Key: env.OPENROUTER_ERP — ERP contour secret (see SECRETS/openrouter.md,
// contour `ERP_API`). Same six-contour OpenRouter setup used elsewhere in
// the Worker (see email-draft.ts, email-classify.ts).
//
// Contract matches the other provider bridges (anthropic.ts / deepseek.ts /
// qwen.ts) so it can be dropped straight into the ./llm.ts router.
// =============================================================================

import { DEFAULT_EFFORT, THINKING_ROOM, type ChatMessage, type ClaudeEffort, type LlmResult } from './anthropic';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

// Listed on OpenRouter 2026-12-27; none of the three accepts temperature.
const MODEL_PRO = 'anthropic/claude-sonnet-5.6';
const MODEL_FLASH = 'anthropic/claude-haiku-5.5';
const MODEL_WRITER = 'anthropic/claude-opus-5.6';

export interface OpenRouterCallOptions {
  apiKey: string;
  maxTokens?: number;
  effort?: ClaudeEffort;
}

async function call(
  model: string,
  messages: ChatMessage[],
  opts: OpenRouterCallOptions,
): Promise<LlmResult> {
  if (!opts.apiKey) {
    throw new Error('OpenRouter call failed: OPENROUTER_ERP not configured');
  }

  const res = await fetch(OPENROUTER_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${opts.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages: messages.map(({ role, content, images }) => ({ role, content: images?.length
        ? [{ type: 'text', text: content }, ...images.flatMap((image) => [...(image.label ? [{ type: 'text', text: image.label }] : []), { type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.data}` } }])]
        : content })),
      // Thinking counts toward max_tokens: see THINKING_ROOM in ./anthropic.ts.
      max_tokens: (opts.maxTokens ?? 8000) + THINKING_ROOM,
      reasoning: { effort: opts.effort ?? DEFAULT_EFFORT },
    }),
    // OpenRouter can take a while on long extraction prompts; keep this well
    // under any upstream edge timeout so we get a real error, not a hang.
    signal: AbortSignal.timeout(170_000),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`OpenRouter ${model} failed: HTTP ${res.status} — ${errBody.slice(0, 400)}`);
  }

  const data = await res.json<any>();
  if (data?.choices?.[0]?.finish_reason === 'content_filter' || data?.choices?.[0]?.native_finish_reason === 'refusal') {
    throw new Error(`OpenRouter ${model} refused the request`);
  }
  const text = data?.choices?.[0]?.message?.content;
  if (!text) {
    throw new Error(
      `OpenRouter ${model} returned empty content (finish_reason=${data?.choices?.[0]?.finish_reason ?? 'unknown'})`,
    );
  }

  return {
    text,
    usage: {
      prompt_tokens: data?.usage?.prompt_tokens ?? 0,
      completion_tokens: data?.usage?.completion_tokens ?? 0,
      total_tokens: data?.usage?.total_tokens ?? 0,
    },
    model: data?.model ?? model,
    provider: 'openrouter',
  };
}

export async function callPro(messages: ChatMessage[], opts: OpenRouterCallOptions): Promise<LlmResult> {
  return call(MODEL_PRO, messages, opts);
}

/** Opus — letters written in the Owner's voice (email-draft.ts). */
export async function callWriter(messages: ChatMessage[], opts: OpenRouterCallOptions): Promise<LlmResult> {
  return call(MODEL_WRITER, messages, opts);
}

export async function callFlash(messages: ChatMessage[], opts: OpenRouterCallOptions): Promise<LlmResult> {
  return call(MODEL_FLASH, messages, opts);
}
