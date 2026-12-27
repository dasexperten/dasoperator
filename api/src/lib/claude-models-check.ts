// One constant question to every Claude route the ERP calls by model name.
// Read-only: no customer data goes in, provider error bodies never come out.
import type { Env } from '../types';
import * as direct from './anthropic';
import * as openrouter from './openrouter';

export interface ClaudeRouteCheck { route: string; ok: boolean; model: string | null; error?: string; ms: number }

export async function checkClaudeModels(env: Pick<Env, 'CLAUDE_CODE_OAUTH_TOKEN' | 'OPENROUTER_ERP'>): Promise<ClaudeRouteCheck[]> {
  const ask: direct.ChatMessage[] = [{ role: 'user', content: 'Reply with the single word OK.' }];
  const sub = { oauthToken: env.CLAUDE_CODE_OAUTH_TOKEN ?? '', maxTokens: 50 };
  const paid = { apiKey: env.OPENROUTER_ERP ?? '', maxTokens: 50 };
  const routes: Array<[string, () => Promise<direct.LlmResult>]> = [
    ['subscription sonnet', () => direct.callPro(ask, sub)],
    ['subscription haiku', () => direct.callFlash(ask, sub)],
    ['openrouter sonnet', () => openrouter.callPro(ask, paid)],
    ['openrouter haiku', () => openrouter.callFlash(ask, paid)],
    ['openrouter opus', () => openrouter.callWriter(ask, paid)],
  ];
  return Promise.all(routes.map(async ([route, run]) => {
    const started = Date.now();
    try {
      const r = await run();
      return { route, ok: /^ok/i.test(r.text.trim()), model: r.model, ms: Date.now() - started };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const code = message.match(/HTTP (\d{3})/)?.[1];
      return { route, ok: false, model: null, ms: Date.now() - started,
        error: code ? `http_${code}` : /refused/.test(message) ? 'refused' : /empty content/.test(message) ? 'empty' : 'failed' };
    }
  }));
}
