// =============================================================================
// /api/integrations/vn-einvoice/marketplace-run — ERP Home button
// "Выпустить счета Вьетнам" (Owner 2 Dec 2026).
//   GET  — whether the button is lit, why, and the current / last owner run.
//   POST — the Owner presses: queue an owner run of the erp-order-vn alarm.
//          The Mac listener beside the signed-in Jev browser claims it, Tet
//          reads Shopee and Lazada, then the same transport issues the
//          invoices of that load at once and checks the tax answer.
// No invoice is issued by this route; pressing twice never queues twice.
// =============================================================================
import { Hono } from "hono";
import type { Env } from "../types";
import { validateSession } from "../lib/auth";
import { ok, fail } from "../lib/responses";
import {
  PREFIX,
  OWNER_TAG,
  expireAbandonedClaims,
  ownerKey,
  ownerSignal,
} from "../../../workers/erp-order-vn/src/alarm.mjs";
import { buttonState } from "../../../workers/erp-order-vn/src/button.mjs";
import { STATE_KEY as MAIL_KEY, unloadedOrders } from "../../../workers/erp-order-vn/src/order-mail.mjs";

type Vars = { actorId: string };
const route = new Hono<{ Bindings: Env; Variables: Vars }>();

route.use("*", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  const token = c.req.header("Authorization")?.replace(/^Bearer\s+/i, "") || "";
  const user = token ? await validateSession(c.env.DB, token) : null;
  if (!user) return fail(c, 401, [{ code: "unauthorized", message: "Войдите в ERP" }]);
  const access = user.role === "admin" ? "full" : (user.permissions["/operations"] ?? "none");
  if (access === "none" || (c.req.method !== "GET" && !["full", "rw"].includes(access)))
    return fail(c, 403, [{ code: "forbidden", message: "Нужен доступ к операциям" }]);
  c.set("actorId", user.id);
  return next();
});

type Signal = { key: string; [k: string]: unknown };

async function signals(env: Env): Promise<Signal[]> {
  const rows = await env.DB.prepare(
    "SELECT key, value FROM crm_sync_state WHERE key LIKE ? ORDER BY key",
  )
    .bind(PREFIX + "%")
    .all<{ key: string; value: string }>();
  const out: Signal[] = [];
  for (const r of rows.results ?? []) {
    try {
      out.push({ key: r.key, ...JSON.parse(r.value) });
    } catch {
      /* A broken row is not a load. */
    }
  }
  return out;
}

const latestOwner = (list: Signal[]) =>
  [...list].filter((s) => s.key.includes(OWNER_TAG))
    .sort((a, b) => Number(a.key.split(OWNER_TAG)[1]) - Number(b.key.split(OWNER_TAG)[1]))
    .pop() ?? null;

const lastLoad = (list: Signal[]) =>
  list
    .filter((s) => s.state === "completed" && typeof s.finished_at === "string")
    .map((s) => s.finished_at as string)
    .sort()
    .pop() ?? null;

async function candidates(env: Env) {
  if (!env.VN_EINVOICE || !env.ERP_RUN_SECRET) return null;
  try {
    const r = await env.VN_EINVOICE.fetch(
      new Request("https://vn-einvoice/bridge/marketplace/candidates", {
        headers: { Authorization: `Bearer ${env.ERP_RUN_SECRET}` },
      }),
    );
    const v = (await r.json()) as any;
    return v?.ok ? { summary: v.summary, candidates: v.candidates ?? [] } : null;
  } catch {
    return null;
  }
}

// New orders announced in the marketplace letters and not yet in vn_marketplace_orders.
async function mailSignal(env: Env) {
  const stored = await env.DB.prepare("SELECT value FROM crm_sync_state WHERE key=?")
    .bind(MAIL_KEY)
    .first<{ value: string }>();
  if (!stored) return null;
  let state: any;
  try {
    state = JSON.parse(stored.value);
  } catch {
    return null;
  }
  const rows = await env.DB.prepare(
    "SELECT lower(marketplace) || ':' || order_id AS k FROM vn_marketplace_orders",
  ).all<{ k: string }>();
  const loaded = new Set((rows.results ?? []).map((r) => r.k));
  return { checked_at: state.checked_at ?? null, ...unloadedOrders(state, loaded) };
}

export async function view(env: Env, now = new Date()) {
  const [list, report, mail] = await Promise.all([signals(env), candidates(env), mailSignal(env).catch(() => null)]);
  const run = latestOwner(list);
  const state = buttonState({
    summary: report?.summary ?? null,
    candidates: report?.candidates ?? [],
    lastLoadAt: lastLoad(list),
    run,
    mail,
    now,
  });
  return {
    ...state,
    run: run
      ? {
          key: run.key,
          state: run.state,
          stage: run.stage ?? null,
          reason: run.reason ?? null,
          portals: run.portals ?? [],
          requested_at: run.requested_at ?? null,
          finished_at: run.finished_at ?? null,
          issue: run.issue ?? null,
        }
      : null,
    counts: report
      ? { ready: report.summary.ready.count, held: report.summary.held.count }
      : null,
    new_orders: mail ? { count: mail.count, shopee: mail.shopee, lazada: mail.lazada, checked_at: mail.checked_at } : null,
  };
}

route.get("/", async (c) => ok(c, await view(c.env)));

route.post("/", async (c) => {
  const now = new Date();
  // A pass that stopped reporting no longer holds the queue (6 h rule).
  await expireAbandonedClaims(c.env.DB, now);
  const list = await signals(c.env);
  const current = latestOwner(list);
  if (current && (current.state === "pending" || current.state === "working"))
    return ok(c, { queued: false, ...(await view(c.env, now)) });
  const key = ownerKey(now);
  // Atomic: a second press while a run is open queues nothing.
  const result = await c.env.DB.prepare(
    `INSERT OR IGNORE INTO crm_sync_state (key,value,updated_at)
     SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM crm_sync_state WHERE key LIKE ?
       AND json_extract(value,'$.state') IN ('pending','working'))`,
  )
    .bind(key, JSON.stringify(ownerSignal(now, c.get("actorId"))), Math.floor(now.getTime() / 1000), PREFIX + "%" + OWNER_TAG + "%")
    .run();
  const queued = Boolean(result.meta?.changes);
  return ok(c, { queued, ...(queued ? { key } : {}), ...(await view(c.env, now)) });
});

export default route;
