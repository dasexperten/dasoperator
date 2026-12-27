// =============================================================================
// LLM router — single entrypoint for ERP business logic that needs reasoning.
//
// ROUTING POLICY (2026-06-10, per Aram): DEFAULT is now DeepSeek V4-Pro for
//   ALL ERP business logic. Sonnet removed from the default path. Reviews
//   ride this default (DeepSeek) on an interim basis until the dedicated
//   Qwen review-provider lands. Anthropic remains callable only via an
//   explicit prefer:'anthropic' (no current callers).
//
// ROUTING POLICY (2026-05-27, superseded):
//   1. PRIMARY: Claude Sonnet (PRO and FLASH) on the Claude subscription
//      through the shared runner env.DIANA_CLAUDE, never an API key.
//   2. FALLBACK: DeepSeek V4-Pro via env.DEEPSEEK_API_KEY — kicks in when:
//        a) the runner binding is not configured on this Worker,
//        b) Anthropic call returns a hard failure (HTTP 429 rate limit,
//           5xx server error, or any thrown exception).
//
// The router never silently degrades on success — it always reports which
// provider actually served the request via `result.provider`. Call sites can
// log this for cost tracking; nothing else needs to change.
//
// ALL new ERP code that needs an LLM SHOULD import from this file, NOT from
// './deepseek' or './anthropic' directly. The two underlying bridges remain
// usable for the rare cases where a caller specifically needs to pin one
// provider (e.g. running side-by-side comparison evals).
// =============================================================================

import type { Env } from '../types';
import { callPro as claudeSonnet } from './anthropic';
import { callPro as deepseekPro, callFlash as deepseekFlash } from './deepseek';
import { callPro as qwenPro, callFlash as qwenFlash } from './qwen';
import { callPro as openrouterPro, callFlash as openrouterFlash } from './openrouter';

// Re-export the shared message + result types so call sites import everything
// from a single module.
export type { ChatMessage, LlmImage, LlmResult, LlmUsage } from './anthropic';
import type { ChatMessage, LlmResult } from './anthropic';

export interface LlmCallOptions {
  /** Cloudflare Worker env binding — gives the router access to both keys. */
  env: Env;
  /** Cap output tokens. Default 8000 for PRO, 2000 for FLASH. */
  maxTokens?: number;
  /** Sampling temperature for DeepSeek and Qwen. Claude 5.x rejects it, so it never reaches Claude. */
  temperature?: number;
  /**
   * Force a specific provider. Defaults to 'auto' (Anthropic with DeepSeek
   * fallback). Set 'deepseek' to skip Anthropic entirely — useful for the
   * occasional caller that wants the cheaper provider regardless.
   * 'subscription' (Owner 2026-12-27): the Claude runner first, the paid Claude
   * on OpenRouter only as the reserve. Never a non-Claude model.
   */
  prefer?: 'auto' | 'anthropic' | 'subscription' | 'deepseek' | 'qwen' | 'openrouter';
  /** A long answer (bank statements): the Claude runner allows it more time. */
  long?: boolean;
}

function shouldFallbackOn(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  // Fall back on rate limit, server error, auth issues, or any thrown error.
  // Empty content from Anthropic also falls back (different prompt sensitivity).
  return /HTTP (4(?:00|01|03|09|13|29)|5\d\d)|empty content|refused the request|fetch failed|network/i.test(msg);
}

async function route(
  messages: ChatMessage[],
  opts: LlmCallOptions,
  variant: 'pro' | 'flash',
): Promise<LlmResult> {
  if (messages.some((m) => m.images?.length)) throw new Error('Images require callVision; text-only fallback would lose the screenshot');
  const { env, maxTokens, temperature, prefer = 'deepseek' } = opts;

  if (messages.some((m) => m.documents?.length)) throw new Error('PDF needs the Claude runner directly; a text-only fallback would lose the document');

  const anthropicAvailable = !!env.DIANA_CLAUDE;
  const deepseekAvailable = !!env.DEEPSEEK_API_KEY;

  if (!anthropicAvailable && !deepseekAvailable) {
    throw new Error('LLM router: no provider configured — both the Claude runner and DEEPSEEK_API_KEY are missing');
  }

  // Build opts objects without inserting `undefined` values — keeps the
  // exactOptionalPropertyTypes TS check happy on Cloudflare Workers.
  const dsOpts = {
    apiKey: env.DEEPSEEK_API_KEY,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
  };
  const anOpts = { runner: env.DIANA_CLAUDE, ...(opts.long ? { long: true } : {}) };

  if (prefer === 'subscription') {
    try {
      return await claudeSonnet(messages, anOpts);
    } catch (err) {
      console.warn(`[llm-router] Claude runner ${variant} failed, using the paid reserve: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Claude models on OpenRouter: pinned by the caller, or the reserve of 'subscription'.
  // No DeepSeek fallback: this path keeps Claude in the loop for financial documents.
  if (prefer === 'openrouter' || prefer === 'subscription') {
    const orOpts = {
      apiKey: env.OPENROUTER_ERP ?? '',
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    };
    const r = variant === 'pro' ? await openrouterPro(messages, orOpts) : await openrouterFlash(messages, orOpts);
    return r;
  }

  // Caller asked for Qwen (rating-only review answers) — qwen-max primary,
  // DeepSeek V4-Pro fallback on hard failure. Sonnet is never used here.
  if (prefer === 'qwen') {
    const qwenAvailable = !!env.DASHSCOPE_API_KEY;
    if (!qwenAvailable) {
      if (!deepseekAvailable) {
        throw new Error('LLM router: Qwen requested but DASHSCOPE_API_KEY and DEEPSEEK_API_KEY are both missing');
      }
      const r = variant === 'pro' ? await deepseekPro(messages, dsOpts) : await deepseekFlash(messages, dsOpts);
      return { ...r, provider: 'deepseek' };
    }
    const qwOpts = {
      apiKey: env.DASHSCOPE_API_KEY as string,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
    };
    try {
      const r = variant === 'pro' ? await qwenPro(messages, qwOpts) : await qwenFlash(messages, qwOpts);
      return { ...r, provider: 'qwen' };
    } catch (err) {
      if (!deepseekAvailable || !shouldFallbackOn(err)) throw err;
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(`[llm-router] Qwen ${variant} failed, falling back to DeepSeek: ${errMsg.slice(0, 200)}`);
      const r = variant === 'pro' ? await deepseekPro(messages, dsOpts) : await deepseekFlash(messages, dsOpts);
      return { ...r, provider: 'deepseek' };
    }
  }

  // Caller explicitly asked for DeepSeek — skip Anthropic.
  if (prefer === 'deepseek' || !anthropicAvailable) {
    if (!deepseekAvailable) {
      throw new Error('LLM router: DeepSeek requested but DEEPSEEK_API_KEY is not set');
    }
    const r = variant === 'pro'
      ? await deepseekPro(messages, dsOpts)
      : await deepseekFlash(messages, dsOpts);
    return { ...r, provider: 'deepseek' };
  }

  // Caller pinned Anthropic — no fallback.
  if (prefer === 'anthropic') {
    return await claudeSonnet(messages, anOpts);
  }

  // AUTO: try Anthropic first, fall back to DeepSeek on hard failures.
  try {
    return await claudeSonnet(messages, anOpts);
  } catch (err) {
    if (!deepseekAvailable || !shouldFallbackOn(err)) {
      throw err;
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn(`[llm-router] Anthropic ${variant} failed, falling back to DeepSeek: ${errMsg.slice(0, 200)}`);
    const r = variant === 'pro'
      ? await deepseekPro(messages, dsOpts)
      : await deepseekFlash(messages, dsOpts);
    return { ...r, provider: 'deepseek' };
  }
}

// =============================================================================
// PRO — Sonnet 5.6 (primary) / DeepSeek V4-Pro (fallback).
// Use for document generation, legal analysis, long-form reasoning, contracts.
// =============================================================================
export async function callPro(
  messages: ChatMessage[],
  opts: LlmCallOptions,
): Promise<LlmResult> {
  return route(messages, opts, 'pro');
}

// =============================================================================
// FLASH — Sonnet on the runner (primary) / DeepSeek V4-Pro (fallback).
// Use for classification, parsing, short summaries, light reasoning.
// =============================================================================
export async function callFlash(
  messages: ChatMessage[],
  opts: LlmCallOptions,
): Promise<LlmResult> {
  return route(messages, opts, 'flash');
}

/** Images stay on a vision-capable provider, including on fallback. */
export async function callVision(messages: ChatMessage[], opts: LlmCallOptions): Promise<LlmResult> {
  if (!messages.some((m) => m.images?.length)) throw new Error('Vision request has no images');
  const shared = { maxTokens: opts.maxTokens ?? 1400 };
  if (opts.env.DIANA_CLAUDE) {
    try { return await claudeSonnet(messages, { runner: opts.env.DIANA_CLAUDE }); }
    catch { if (!opts.env.OPENROUTER_ERP) throw new Error('Vision provider unavailable'); }
  }
  if (opts.env.OPENROUTER_ERP) return openrouterPro(messages, { apiKey: opts.env.OPENROUTER_ERP, ...shared });
  throw new Error('No vision-capable provider configured');
}
