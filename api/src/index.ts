import { Hono } from 'hono';
import type { Env } from './types';
import dianaWakeRoutes from './routes/diana-wake';
import { mailArchiveEnv } from './lib/mail-archive-recovery';
import { errorHandler } from './middleware/error';
import { requestLogger } from './middleware/logger';
import { corsMiddleware } from './middleware/cors';
import healthRoutes from './routes/health';
import productsRoutes from './routes/products';
import contactsRoutes from './routes/contacts';
import directoriesRoutes from './routes/directories';
import pricerRoutes from './routes/pricer';
// !! KEEP — registered route for /api/price-types — DO NOT REMOVE on parallel edits
import priceTypesRoutes from './routes/price-types';
import emailRoutes from './routes/email';
import emailWorkspaceRoutes from './routes/email-workspace';
import emailGmailRoutes from './routes/email-gmail';
import emailSendRoutes from './routes/email-send';
import emailReplyRoutes from './routes/email-reply';
import emailResendRoutes from './routes/email-resend';
import emailArchiveRoutes from './routes/email-archive';
import emailContextRoutes from './routes/email-context';
import emailCorrespondentsRoutes from './routes/email-correspondents';
import emailLearnRoutes from './routes/email-learn';
import emailStateRoutes from './routes/email-state';
import emailTranslateRoutes from './routes/email-translate';
import emailTasksRoutes from './routes/email-tasks';
import emailInboundResendRoutes from './routes/email-inbound-resend';
import emailAgentDraftRoutes from './routes/email-agent-draft';
import partnersRoutes from './routes/partners';
import partnersParseCreate from './routes/partners-parse-create';
import partnerTimeline from './routes/partner-timeline';
import sequencesRoutes from './routes/sequences';
import operationsRoutes from './routes/operations';
import operationsImportRoutes from './routes/operations-import';
import operationDocsRoutes from './routes/operation-docs';
import geoPriceRoutes from './routes/geo-price';
import metaInstagramWebhook from './routes/meta-instagram-webhook';
import pricingMatrixRoutes from './routes/pricing-matrix';
import fxRoutes from './routes/fx';
import contractsRoutes from './routes/contracts';
import paymentsRoutes from './routes/payments';
import { netBalancePerPartner, netBalanceBulk } from './routes/net-balance';
import productsPricingRoutes from './routes/products-pricing';
import documentsRoutes from './routes/documents';
import stocksRoutes, { productStock } from './routes/stocks';
import stockMovementsRoutes from './routes/stock-movements';
import inventorySessionsRoutes from './routes/inventory-sessions';
import warehousesRoutes from './routes/warehouses';
import productsPhotosRoutes from './routes/products-photos';
import productsLandedCostRoutes from './routes/products-landed-cost';
import adminMigrationsRoutes from './routes/admin-migrations';
import adminAutoHealRoutes from './routes/admin-auto-heal';
import adminResyncPricesRoutes from './routes/admin-resync-prices';
import adminCogsRuRoutes from './routes/admin-cogs-ru';
import marketplacesRoutes from './routes/marketplaces';
import shopeeDatacenterRoutes from './routes/shopee-datacenter';
import marketplacesExtrasRoutes from './routes/marketplaces-extras';
import marketplacesPromosRoutes from './routes/marketplaces-promos';
import ozonFboSuppliesRoutes from './routes/ozon-fbo-supplies';
import wbFbsSuppliesRoutes from './routes/wb-fbs-supplies';
import externalStocksRoutes from './routes/external-stocks';
import externalRequestsRoutes from './routes/external-requests';
import bundlingRoutes from './routes/bundling';
import attachmentsRoutes from './routes/attachments';
import attachmentFilesRoutes from './routes/attachment-files';
import banksModulbankRoutes from './routes/banks-modulbank';
import banksVietinbankRoutes from './routes/banks-vietinbank';
import bankStatementSourcesRoutes from './routes/bank-statement-sources';
import operationDocumentSourcesRoutes from './routes/operation-document-sources';
import operationDocumentsRoutes from './routes/operation-documents';
import bankStatementsRoutes from './routes/bank-statements';
import agentSettlementsRoutes from './routes/agent-settlements';
import bankMatchRulesRoutes from './routes/bank-match-rules';
import financeCategoriesRoutes from './routes/finance-categories';
import documentExtractionsRoutes from './routes/document-extractions';
import crmRoutes, { ruStockFacts, type RuItem } from './routes/crm';
import crmWebsiteRoutes from './routes/crm-website';
import metrikaRoutes from './routes/metrika';
import ga4Routes from './routes/ga4';
import clarityRoutes from './routes/clarity';
import directRoutes from './routes/direct';
import inboxRoutes from './routes/inbox';
import inboxBankingRoutes from './routes/inbox-banking';
import marketplaceMatchRoutes from './routes/marketplace-match';
import freightRfqRoutes from './routes/freight-rfq';
import marketplacePullRoutes from './routes/marketplace-pull';
import salesBreakdownRoutes from './routes/sales-breakdown';
import reviewsRoutes from './routes/reviews';
import marketplaceChats from './routes/marketplace-chats';
import mpFeedsRoutes from './routes/mp-feeds';
import wbHealthRoutes from './routes/wb-health';
import { fboRoutes } from './marketplaces/fbo-routes';
import skillsRoutes from './routes/skills';
import integrationsRoutes from './routes/integrations';
import whatsappRoutes from './routes/whatsapp';
import callsRoutes from './routes/calls';
import cronRunsRoutes from './routes/cron-runs';
import internalCronRoutes from './routes/internal-cron';
import internalUgcRoutes from './routes/internal-ugc';
import internalWbRoutes from './routes/internal-wb';
import loyaltyRoutes from './routes/loyalty';
import plannerRoutes from './routes/planner';
import authRoutes from './routes/auth';
import activityRoutes from './routes/activity';
import chatRoutes from './routes/chat';
import seoRoutes from './routes/seo';
import analyticsRoutes from './routes/analytics';
import knowledgeRoutes from './routes/knowledge';
import ugcRoutes from './routes/ugc';
import { ok } from './lib/responses';
import { handleScheduled } from './scheduled';
import { handleInboundEmail } from './lib/email-inbound';
import { authGate } from './lib/auth-gate';
import { handleKonsolCallback } from './lib/ugc-payout-store';
import cdekRoutes, { handleCdekWebhook } from './routes/cdek';

const app = new Hono<{ Bindings: Env }>();

app.use('*', corsMiddleware);
app.use('*', requestLogger);
// One door for /api/*. Ships in observe mode: logs unauthenticated calls,
// blocks nothing. Flip with AUTH_GATE=enforce once the log is read.
app.use('/api/*', authGate);
app.onError(errorHandler);

app.notFound((c) => {
  return c.json(
    {
      success: false,
      result: null,
      errors: [{ code: 'not_found', message: `No route for ${c.req.method} ${c.req.path}` }],
      messages: [],
    },
    404
  );
});

app.get('/', (c) => ok(c, { name: 'dasoperator-api', version: '1.8.0', phase: '7.0-bank-integration' }));

// Machine-only stock context for the Russian storefront. The storefront asks
// this before writing to a paid buyer: a confirmed lot in transit gets an
// honest waiting message, while replacement/refund remains the fallback when
// there is no confirmed replenishment. No customer or order data crosses this
// endpoint.
app.post('/internal/ru-stock-context', async (c) => {
  const expected = String(c.env.RU_ADMIN_TOKEN ?? '');
  const given = String(c.req.header('X-Sync-Token') ?? '');
  if (!expected || !given || given !== expected) return c.json({ ok: false }, 404);

  let body: { skus?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'invalid_json' }, 400);
  }
  const skus = Array.from(new Set((Array.isArray(body.skus) ? body.skus : [])
    .map((v) => String(v ?? '').trim())
    .filter((v) => v.length > 0 && v.length <= 80)));
  if (!skus.length || skus.length > 50) {
    return c.json({ ok: false, error: 'skus_required' }, 400);
  }

  const items: RuItem[] = skus.map((sku) => ({ sku, name: null, qty: 1 }));
  const facts = await ruStockFacts(c.env, [items]);
  return c.json({ ok: true, facts: Array.from(facts.values()) });
});

// =============================================================================
// LLM diagnostic — verifies which provider actually serves traffic.
// GET /api/_llm-diag?model=pro|flash&prefer=auto|anthropic|deepseek
//   model:  pro (default) | flash; Claude is Sonnet on the shared runner for both
//   prefer: auto=Anthropic→DeepSeek fallback (default)
//           anthropic=pin Anthropic, no fallback
//           deepseek=skip Anthropic, force DeepSeek
// Returns { provider, model, ok, latency_ms, sample_text }.
// Non-destructive: tiny ping prompt, no D1/R2 writes.
// =============================================================================
app.get('/api/_llm-diag', async (c) => {
  const { callPro, callFlash } = await import('./lib/llm');
  const model = c.req.query('model') === 'flash' ? 'flash' : 'pro';
  const preferRaw = c.req.query('prefer');
  const prefer = (preferRaw === 'anthropic' || preferRaw === 'deepseek') ? preferRaw : 'auto';
  const t0 = Date.now();
  try {
    const fn = model === 'flash' ? callFlash : callPro;
    const r = await fn(
      [{ role: 'user', content: 'Reply with exactly: pong' }],
      { env: c.env, maxTokens: 500, temperature: 0, prefer },
    );
    return ok(c, {
      ok: true,
      requested: { model, prefer },
      provider: r.provider,
      model: r.model,
      latency_ms: Date.now() - t0,
      sample_text: r.text.slice(0, 60),
      tokens: r.usage,
      providers_configured: {
        claude_runner: !!c.env.DIANA_CLAUDE,
        deepseek: !!c.env.DEEPSEEK_API_KEY,
      },
    });
  } catch (e: any) {
    return c.json({
      ok: false,
      requested: { model, prefer },
      error: String(e?.message ?? e),
      latency_ms: Date.now() - t0,
      providers_configured: {
        claude_runner: !!c.env.DIANA_CLAUDE,
        deepseek: !!c.env.DEEPSEEK_API_KEY,
      },
    }, 500);
  }
});

app.route('/health', healthRoutes);
app.route('/internal/cron', internalCronRoutes);  // erp-* timer workers start their ERP job (ERP_RUN_SECRET)
app.route('/internal/diana', dianaWakeRoutes);
app.route('/internal/wb', internalWbRoutes); // protected read-only return reports
app.route('/internal/ugc', internalUgcRoutes); // Diana hard-question buttons from Telegram (Owner 2026-10-17)
app.route('/geo-price', geoPriceRoutes);
// Owner 2026-11-18: a video a blogger sent in Direct with our product is shown from her Контент.
// The address carries a 128-bit id nobody can guess; only such a file is ever served here.
app.get('/ugc-video/:id', async (c) => {
  const id = c.req.param('id');
  if (!/^ugcc_dv_[0-9a-f]{32}$/.test(id)) return c.notFound();
  const range = c.req.header('range');
  const file = await c.env.DOCS.get('ugc/direct-video/' + id + '.mp4', range ? { range: c.req.raw.headers } : undefined);
  if (!file) return c.notFound();
  const headers = new Headers({ 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600', 'x-robots-tag': 'noindex' });
  const r: any = (file as any).range;
  if (range && r && typeof r.offset === 'number') {
    const length = typeof r.length === 'number' ? r.length : file.size - r.offset;
    headers.set('content-range', `bytes ${r.offset}-${r.offset + length - 1}/${file.size}`);
    headers.set('content-length', String(length));
    return new Response((file as R2ObjectBody).body, { status: 206, headers });
  }
  headers.set('content-length', String(file.size));
  return new Response((file as R2ObjectBody).body, { headers });
});
app.route('/meta/instagram', metaInstagramWebhook);  // public: Meta webhook for forwarded reels (Owner 2026-11-11), DasWA signature required  // public zonal price feed for dasexperten.com storefront
app.route('/api/pricing', pricingMatrixRoutes);  // ERP: zonal pricing matrix for /crm
app.route('/api/products', productsRoutes);
app.route('/api/products', productsPricingRoutes);  // adds :productId/price
app.route('/api/products', productStock);           // adds :id/stock
app.route('/api/products', productsPhotosRoutes);   // adds :id/images endpoints
app.route('/api/products', productsLandedCostRoutes); // adds :id/landed-cost
app.route('/api/contacts', contactsRoutes);
app.route('/api', directoriesRoutes);  // companies + manufacturers list
app.route('/api/partners', partnersRoutes);
app.route('/api/partners', netBalancePerPartner);   // adds :slug/net-balance
app.route('/api/partners', partnersParseCreate);     // POST :slug/parse-and-create
app.route('/api/partners', partnerTimeline);         // adds :slug/timeline
app.route('/api/net-balance', netBalanceBulk);
app.route('/api/contracts', contractsRoutes);
app.route('/api/pricer', pricerRoutes);
// !! KEEP — /api/price-types CRUD (GET, POST, PATCH) — see api/src/routes/price-types.ts
app.route('/api/price-types', priceTypesRoutes);
app.route('/api/email/workspace', emailWorkspaceRoutes);
app.route('/api/email/gmail', emailGmailRoutes);
app.route('/api/email', emailRoutes);
app.route('/api/email', emailSendRoutes);  // adds /test — Cloudflare Email Sending (notify.dasexperten.com)
app.route('/api/email', emailReplyRoutes);  // adds /reply — human replies via Resend + R2 sent archive
app.route('/api/email', emailResendRoutes);  // adds /resend-send + /archive-sent (Owner Emailer visibility)
app.route('/api/email', emailArchiveRoutes);
app.route('/api/email', emailContextRoutes);   // adds GET /context?key=
app.route('/api/email', emailCorrespondentsRoutes); // adds GET /correspondents
app.route('/api/email', emailLearnRoutes);   // adds /learn — Учи on a letter (board engine, Owner 2026-07-31)  // adds /mailboxes* — R2 Inbox archive read API
app.route('/api/email', emailStateRoutes);  // adds /read, /unread-count, /attention, /orders — dark UI v3
app.route('/api/email', emailTranslateRoutes);  // adds /translate — Sonnet, letters that are neither RU nor EN
app.route('/api/email/inbound', emailInboundResendRoutes);  // входящая .ru — вебхук Resend (домен не в Cloudflare)
app.route('/api/email-tasks', emailTasksRoutes);
app.route('/api/email-tasks', emailAgentDraftRoutes);  // adds /agent-draft — the agent's own pen
app.route('/api/sequences', sequencesRoutes);
app.route('/', attachmentsRoutes);
app.route('/api', attachmentFilesRoutes);  // /operations/:opId/files (POST) and /attachment-files/* (GET)
app.route('/api/operations', operationDocsRoutes);  // /upload-document — must come BEFORE :id routes
app.route('/api/operations', operationsRoutes);
app.route('/api/operations', operationsImportRoutes);  // adds /parse-excel
app.route('/api/marketplace-pull', marketplacePullRoutes);
app.route('/api/ozon-fbo-supplies', ozonFboSuppliesRoutes);
app.route('/api/wb-fbs-supplies', wbFbsSuppliesRoutes);
app.route('/api/dashboard', salesBreakdownRoutes);
app.route('/api/reviews', reviewsRoutes);
app.route('/api/marketplace-chats', marketplaceChats);
app.route('/api/mp', mpFeedsRoutes);
app.route('/api/wb/health', wbHealthRoutes);
app.route('/api/skills', skillsRoutes);
app.route('/api/planner', plannerRoutes);
app.route('/api/auth', authRoutes);
app.route('/api/activity', activityRoutes);

// Manual trigger for the auto-delivery sweep (same code path as cron).
// Reports shipments awaiting confirmed receipt. Imported stock balances are
// never proof of arrival; the current integrations require human confirmation.
app.post('/api/cron/auto-delivery', async (c) => {
  const { runAutoDeliverySweep } = await import('./auto-delivery');
  const result = await runAutoDeliverySweep(c.env);
  return ok(c, result);
});

// Manual trigger for the email relink sweep (same code path as the "35 * * * *"
// cron). Use it to clear a backlog without waiting for the hour — e.g. right
// after a seat's mailbox is added to the registry. Reads R2, writes only
// email_links; it never creates, moves or deletes a letter. `?limit=` caps one
// run so a large backlog can be walked in deliberate steps.
app.post('/api/cron/email-relink', async (c) => {
  const { relinkUnlinked } = await import('./lib/email-relink');
  const raw = Number(c.req.query('limit'));
  const limit = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 500) : undefined;
  const result = await relinkUnlinked(c.env, limit);
  return ok(c, result);
});
app.route('/api/payments', paymentsRoutes);
app.route('/api/fx', fxRoutes);
app.route('/api/documents', documentsRoutes);
app.route('/api/stocks', stocksRoutes);
app.route('/api/stock-movements', stockMovementsRoutes);
app.route('/api/inventory-sessions', inventorySessionsRoutes);
app.route('/api/warehouses', warehousesRoutes);
app.route('/api/cdek', cdekRoutes);
app.route('/admin', adminMigrationsRoutes);
app.route('/api/admin/auto-heal', adminAutoHealRoutes);
app.route('/api/admin', adminResyncPricesRoutes);
app.route('/api/admin', adminCogsRuRoutes); // POST /api/admin/cogs-ru/recompute
app.route('/api/marketplaces/fbo', fboRoutes);  // must come BEFORE the generic /api/marketplaces mounts
app.route('/api/marketplaces', shopeeDatacenterRoutes);
app.route('/api/marketplaces', marketplacesRoutes);
app.route('/api/marketplaces', marketplacesExtrasRoutes);
app.route('/api/marketplaces', marketplacesPromosRoutes);
app.route('/api/external-stocks', externalStocksRoutes);
app.route('/api/external-requests', externalRequestsRoutes);
app.route('/api/bundling', bundlingRoutes);
app.route('/api/banks/modulbank', banksModulbankRoutes);
app.route('/webhooks/vietinbank', banksVietinbankRoutes);
// Konsol payment callbacks (Owner 2026-10-14). Public by nature: the body only
// names a payment, whose status is re-read from Konsol with our key — a forged
// call can at most make us look the payment up. Unknown payments are ignored.
app.post('/webhooks/konsol', async (c) => {
  const body = await c.req.json().catch(() => null);
  try {
    const out = await handleKonsolCallback(c.env, body);
    return c.json({ ok: true, result: out });
  } catch (e) {
    console.error('[konsol-callback]', e instanceof Error ? e.message : String(e));
    return c.json({ ok: false }, 500);
  }
});
app.post('/webhooks/cdek', async (c) => {
  const body = await c.req.json().catch(() => null);
  try {
    const out = await handleCdekWebhook(c.env, body);
    return c.json({ ok: true, result: out });
  } catch (e) {
    console.error('[cdek-webhook]', e instanceof Error ? e.message : String(e));
    return c.json({ ok: false }, 500);
  }
});
app.route('/api/bank-statement-sources', bankStatementSourcesRoutes);
app.route('/api/operation-document-sources', operationDocumentSourcesRoutes);
app.route('/api/operation-documents', operationDocumentsRoutes);
app.route('/api/bank-statements', bankStatementsRoutes);
app.route('/api/agent-settlements', agentSettlementsRoutes);
app.route('/api/marketplace', marketplaceMatchRoutes);
app.route('/api/bank-match-rules', bankMatchRulesRoutes);
app.route('/api/finance-categories', financeCategoriesRoutes);
app.route('/api/document-extractions', documentExtractionsRoutes);
app.route('/api/crm/website', crmWebsiteRoutes);  // .com storefront (Stripe) — must come BEFORE /api/crm
app.route('/api/crm', crmRoutes);
app.route('/api/metrika', metrikaRoutes);
app.route('/api/ga4', ga4Routes);
app.route('/api/clarity', clarityRoutes);
app.route('/api/direct', directRoutes);
app.route('/api/inbox/banking', inboxBankingRoutes);
app.route('/api/inbox', inboxRoutes);
app.route('/api/freight-rfq', freightRfqRoutes);
app.route('/api/integrations', integrationsRoutes);
app.route('/api/whatsapp', whatsappRoutes);
app.route('/api/calls', callsRoutes);
app.route('/api/cron-runs', cronRunsRoutes);
app.route('/api/loyalty', loyaltyRoutes);
app.route('/api/chat', chatRoutes);
app.route('/api/analytics', analyticsRoutes);
app.route('/api/seo', seoRoutes);
app.route('/api/knowledge', knowledgeRoutes);  // graph over the organizacia corpus (cache of GitHub, never a second truth)
app.route('/api/ugc', ugcRoutes);

export default {
  fetch: (request, env, ctx) => app.fetch(request, mailArchiveEnv(env), ctx),
  scheduled: (event, env, ctx) => handleScheduled(event, mailArchiveEnv(env), ctx),
  email: (message, env: Env) => handleInboundEmail(message, mailArchiveEnv(env)),
} satisfies ExportedHandler<Env>;

// Private service entrypoint: no public proxy URL.
export { WbGateway } from './wb-entrypoint';
export { DianaWake } from './diana-wake';
export { DianaDirectWorkflow } from './diana-direct-workflow';
export { DianaCloudRoundWorkflow } from './diana-cloud-round-workflow';
export {DieterWake,DieterCloudWorkflow} from './dieter-cloud';
export {OnlineDailyGateway} from './online-daily';
