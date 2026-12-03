import { createHmac } from 'node:crypto';

const HOST = 'https://api-gateway.coupang.com';
const SEARCH_PATH = '/v2/providers/affiliate_open_api/apis/openapi/products/search';

function authHeader(method, path, query, accessKey, secretKey) {
  // signed-date 형식: yyMMddTHHmmssZ (UTC)
  const signedDate = new Date().toISOString().slice(2, 19).replace(/[-:]/g, '') + 'Z';
  const message = signedDate + method + path + query;
  const signature = createHmac('sha256', secretKey).update(message).digest('hex');
  return `CEA algorithm=HmacSHA256, access-key=${accessKey}, signed-date=${signedDate}, signature=${signature}`;
}

// 반환: { ok, status, products:[{productId, productName, productPrice, productUrl, isRocket}], message }
export async function searchProducts(keyword, accessKey, secretKey) {
  const query = `keyword=${encodeURIComponent(keyword)}&limit=10`;
  const res = await fetch(`${HOST}${SEARCH_PATH}?${query}`, {
    method: 'GET',
    headers: { Authorization: authHeader('GET', SEARCH_PATH, query, accessKey, secretKey) },
    signal: AbortSignal.timeout(8000)
  });
  let body = null;
  try { body = await res.json(); } catch { /* ignore */ }
  const okCode = body && (body.rCode === '0' || body.rCode === 0);
  if (!res.ok || !okCode) {
    return { ok: false, status: res.status, products: [], message: String((body && body.rMessage) || res.statusText).slice(0, 120) };
  }
  const list = (body.data && body.data.productData) || [];
  const products = list.map(p => ({
    productId: Number(p.productId),
    productName: String(p.productName || ''),
    productPrice: Number(p.productPrice),
    productUrl: String(p.productUrl || ''),
    isRocket: p.isRocket === true || p.isRocket === 'true'
  }));
  return { ok: true, status: res.status, products, message: '' };
}
