export const SHOP = 'VNVNLC7GLHU6';
export const SHOP_ID = '7494474904337679627';
const encoder = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
export const now = () => Math.floor(Date.now() / 1000);
export const digest = async text => hex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
export class ShopError extends Error {}

async function providerJson(url, options) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  let result;
  try {
    const response = await fetch(url, {...options, redirect: 'manual', signal: controller.signal});
    if (!response.ok) throw new ShopError('provider_http_' + response.status);
    if (response.headers.get('cf-mitigated') === 'challenge') throw new ShopError('provider_challenge');
    try { result = await response.json(); }
    catch { throw new ShopError('provider_invalid_json'); }
  } catch (error) {
    if (error instanceof ShopError) throw error;
    throw new ShopError(controller.signal.aborted ? 'provider_timeout' : 'provider_network_error');
  } finally { clearTimeout(timeout); }
  if (result.code !== 0 || !result.data) {
    const code = Number.isInteger(result.code) ? result.code : 'invalid';
    throw new ShopError('provider_error_' + code);
  }
  return result.data;
}

export async function signedUrl(env, path, query, body, timestamp = now()) {
  const url = new URL(path, 'https://open-api.tiktokglobalshop.com');
  const params = new URLSearchParams({...query, app_key: env.TIKTOK_APP_KEY, timestamp: String(timestamp)});
  params.sort();
  const canonical = Array.from(params, ([key, value]) => key + value).join('');
  const secret = env.TIKTOK_APP_SECRET;
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(secret + path + canonical + body + secret));
  params.set('sign', hex(mac));
  url.search = params.toString();
  return url;
}

export async function shopRequest(env, access, path, query = {}, data) {
  const body = data === undefined ? '' : JSON.stringify(data);
  return providerJson(await signedUrl(env, path, query, body), {
    method: body ? 'POST' : 'GET',
    headers: {'Content-Type':'application/json', 'x-tts-access-token':access},
    body: body || undefined,
  });
}

export async function getGrant(env, token, refresh = false) {
  const url = new URL('https://auth.tiktok-shops.com/api/v2/token/' + (refresh ? 'refresh' : 'get'));
  url.search = new URLSearchParams({app_key:env.TIKTOK_APP_KEY, app_secret:env.TIKTOK_APP_SECRET,
    grant_type:refresh ? 'refresh_token' : 'authorized_code', [refresh ? 'refresh_token' : 'auth_code']:token}).toString();
  const grant = await providerJson(url, {});
  if (!grant.access_token || !grant.refresh_token || Number(grant.user_type) !== 0 ||
      !Number.isSafeInteger(Number(grant.access_token_expire_in))) throw new ShopError('invalid_seller_grant');
  const expiry = Number(grant.access_token_expire_in);
  return {access:grant.access_token, refresh:grant.refresh_token, expires:expiry < 1000000000 ? now() + expiry : expiry};
}

export async function authorizedShop(env, grant) {
  const data = await shopRequest(env, grant.access, '/authorization/202309/shops');
  const shop = data.shops?.find(s => s.id === SHOP_ID && s.code === SHOP && s.region === 'VN');
  if (!shop?.cipher) throw new ShopError('authorized_shop_mismatch');
  return shop.cipher;
}

function keyFrom(env) {
  const bytes = Uint8Array.from(atob(env.TIKTOK_TOKEN_KEY), c => c.charCodeAt(0));
  if (bytes.byteLength !== 32) throw new ShopError('invalid_encryption_key');
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt','decrypt']);
}
const to64 = bytes => btoa(Array.from(new Uint8Array(bytes), b => String.fromCharCode(b)).join(''));
const from64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

export async function seal(env, grant) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt({name:'AES-GCM', iv, additionalData:encoder.encode(SHOP)},
    await keyFrom(env), encoder.encode(JSON.stringify(grant)));
  return to64(iv) + '.' + to64(bytes);
}

export async function unseal(env, sealed) {
  const [iv, ciphertext] = sealed.split('.');
  const bytes = await crypto.subtle.decrypt({name:'AES-GCM', iv:from64(iv), additionalData:encoder.encode(SHOP)},
    await keyFrom(env), from64(ciphertext));
  return JSON.parse(new TextDecoder().decode(bytes));
}

export function orderFields(order) {
  if (typeof order.id !== 'string' || !order.id || !order.status || !Number.isSafeInteger(order.create_time)
      || !Number.isSafeInteger(order.update_time) || !Array.isArray(order.line_items)) throw new ShopError('unexpected_order_format');
  // Whitelist only operating & fiscal fields. Leave buyer identities, contact details and addresses at TikTok.
  const lines = order.line_items.map(i => ({id:i.id, sku_id:i.sku_id, seller_sku:i.seller_sku,
    product_id:i.product_id, product_name:i.product_name, quantity:i.quantity ?? 1,
    original_price:i.original_price ?? null, seller_discount:i.seller_discount ?? null,
    platform_discount:i.platform_discount ?? null, sale_price:i.sale_price, currency:i.currency}));
  const p = order.payment && typeof order.payment === 'object' ? {
    currency: order.payment.currency ?? null,
    original_total_product_price: order.payment.original_total_product_price ?? null,
    sub_total: order.payment.sub_total ?? null,
    seller_discount: order.payment.seller_discount ?? null,
    platform_discount: order.payment.platform_discount ?? null,
    shipping_fee: order.payment.shipping_fee ?? null,
    original_shipping_fee: order.payment.original_shipping_fee ?? null,
    shipping_fee_seller_discount: order.payment.shipping_fee_seller_discount ?? null,
    shipping_fee_platform_discount: order.payment.shipping_fee_platform_discount ?? null,
    total_amount: order.payment.total_amount ?? null,
  } : null;
  return [SHOP, order.id, order.status, order.create_time, order.update_time,
    order.payment?.currency ?? null, order.payment?.total_amount ?? null, JSON.stringify(lines),
    p ? JSON.stringify(p) : null];
}
