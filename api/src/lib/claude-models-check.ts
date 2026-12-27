// One constant question to every Claude route the ERP calls.
// Read-only: no customer data goes in, provider error bodies never come out.
import type { Env } from '../types';
import * as claude from './anthropic';
import * as openrouter from './openrouter';

export interface ClaudeRouteCheck { route: string; ok: boolean; model: string | null; error?: string; ms: number }

// A one-line PDF that says "Invoice total 4821 USD".
const PDF = 'JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAzMDAgMTIwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA1MiA+PgpzdHJlYW0KQlQgL0YxIDI0IFRmIDIwIDUwIFRkIChJbnZvaWNlIHRvdGFsIDQ4MjEgVVNEKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjUgMCBvYmoKPDwgL1R5cGUgL0ZvbnQgL1N1YnR5cGUgL1R5cGUxIC9CYXNlRm9udCAvSGVsdmV0aWNhID4+CmVuZG9iagp4cmVmCjAgNgowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMDkgMDAwMDAgbiAKMDAwMDAwMDA1OCAwMDAwMCBuIAowMDAwMDAwMTE1IDAwMDAwIG4gCjAwMDAwMDAyNDEgMDAwMDAgbiAKMDAwMDAwMDM0MyAwMDAwMCBuIAp0cmFpbGVyCjw8IC9TaXplIDYgL1Jvb3QgMSAwIFIgPj4Kc3RhcnR4cmVmCjQxMwolJUVPRgo=';

export async function checkClaudeModels(env: Pick<Env, 'DIANA_CLAUDE' | 'OPENROUTER_ERP'>): Promise<ClaudeRouteCheck[]> {
  const ask: claude.ChatMessage[] = [{ role: 'user', content: 'Reply with the single word OK.' }];
  const read: claude.ChatMessage[] = [{ role: 'user', content: 'Reply with only the invoice total number from the attached document.', documents: [{ mediaType: 'application/pdf', data: PDF }] }];
  const runner = { runner: env.DIANA_CLAUDE };
  const paid = { apiKey: env.OPENROUTER_ERP ?? '', maxTokens: 50 };
  const check = async (route: string, expected: RegExp, run: () => Promise<claude.LlmResult>): Promise<ClaudeRouteCheck> => {
    const started = Date.now();
    try {
      const r = await run();
      return { route, ok: expected.test(r.text.trim()), model: r.model, ms: Date.now() - started };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const code = message.match(/HTTP (\d{3})(?: \((native_[a-z_]+)\))?/);
      return { route, ok: false, model: null, ms: Date.now() - started,
        error: code ? `http_${code[1]}${code[2] ? `_${code[2]}` : ''}` : /refused/.test(message) ? 'refused' : /empty content/.test(message) ? 'empty' : 'failed' };
    }
  };
  // The ERP lane answers one request at a time, so its questions go one after the other.
  const lane = async () => [
    await check('subscription text', /^ok/i, () => claude.callPro(ask, runner)),
    await check('subscription long', /^ok/i, () => claude.callPro(ask, { ...runner, long: true })),
    await check('subscription pdf', /4\D?821/, () => claude.callPro(read, runner)),
  ];
  const [subscription, ...rest] = await Promise.all([lane(),
    check('openrouter sonnet', /^ok/i, () => openrouter.callPro(ask, paid)),
    check('openrouter haiku', /^ok/i, () => openrouter.callFlash(ask, paid)),
    check('openrouter opus', /^ok/i, () => openrouter.callWriter(ask, paid)),
  ]);
  return [...subscription, ...rest];
}
