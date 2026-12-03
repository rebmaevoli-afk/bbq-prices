// 쿠팡 파트너스 "리포트 API"(클릭·주문·취소·수익)를 받아 집계하고, 공개 저장소에 올려도 안전하도록 암호화한다.
// 고객 개인정보는 API 자체에 없다(주문번호·상품·금액·수수료만 있음). 주문번호는 집계에만 쓰고 결과에는 넣지 않는다.
import { createHmac, createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';

const HOST = 'https://api-gateway.coupang.com';
const BASE = '/v2/providers/affiliate_open_api/apis/openapi/v1/reports';
export const KINDS = ['clicks', 'orders', 'cancels', 'commission'];
export const KDF_ITER = 600000;
const MAX_PAGES = 30;          // 한 종류당 최대 30페이지(=3만 줄) — 폭주 방지
const WINDOW_DAYS = 30;        // 쿠팡 제한: 시작일~종료일 30일 이내 → 안전하게 하루 덜 쓴다

// ---------- 날짜 ----------
const pad = (n) => String(n).padStart(2, '0');
export function kstDate(offsetDays = 0, now = Date.now()) {
  const d = new Date(now + 9 * 3600 * 1000 + offsetDays * 86400000); // KST 기준 날짜
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
}
const toUtcMs = (ymd) => Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8));
export const addDays = (ymd, n) => { const d = new Date(toUtcMs(ymd) + n * 86400000); return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`; };
export const iso = (ymd) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
const isYmd = (s) => /^\d{8}$/.test(String(s));

// from~to 를 30일(포함) 이내 구간으로 쪼갠다.
export function windows(from, to) {
  const out = [];
  let s = from;
  while (toUtcMs(s) <= toUtcMs(to)) {
    let e = addDays(s, WINDOW_DAYS - 2);           // 29일 범위(포함 시 30일)
    if (toUtcMs(e) > toUtcMs(to)) e = to;
    out.push([s, e]);
    s = addDays(e, 1);
  }
  return out;
}

// ---------- API ----------
function authHeader(method, path, query, ak, sk) {
  const signedDate = new Date().toISOString().slice(2, 19).replace(/[-:]/g, '') + 'Z';
  const signature = createHmac('sha256', sk).update(signedDate + method + path + query).digest('hex');
  return `CEA algorithm=HmacSHA256, access-key=${ak}, signed-date=${signedDate}, signature=${signature}`;
}

// 한 종류·한 구간의 모든 페이지. 반환: { rows, error, fatal }
export async function fetchKind(kind, start, end, ak, sk, { fetchImpl = fetch, sleep = (ms) => new Promise(r => setTimeout(r, ms)) } = {}) {
  const path = `${BASE}/${kind}`;
  const rows = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = `startDate=${start}&endDate=${end}&page=${page}`;
    let res, body = null;
    try {
      res = await fetchImpl(`${HOST}${path}?${query}`, { method: 'GET', headers: { Authorization: authHeader('GET', path, query, ak, sk) }, signal: AbortSignal.timeout(15000) });
      try { body = await res.json(); } catch { /* 본문이 JSON이 아님 */ }
    } catch (e) {
      return { rows, error: `${kind} 호출 실패(네트워크): ${String(e && e.message || e).slice(0, 80)}`, fatal: false };
    }
    if (res.status === 401 || res.status === 403 || res.status === 429) {
      return { rows, error: `${kind} HTTP ${res.status}`, fatal: true };   // 인증·한도 문제는 즉시 중단
    }
    const okCode = body && (body.rCode === '0' || body.rCode === 0);
    if (!res.ok || !okCode) {
      return { rows, error: `${kind} 오류 HTTP ${res.status} rCode=${body && body.rCode} ${String((body && (body.rMessage || body.message)) || '').slice(0, 80)}`, fatal: false };
    }
    const data = Array.isArray(body.data) ? body.data : [];
    rows.push(...data);
    if (data.length < 1000) break;          // 페이지당 최대 1000줄 → 그보다 적으면 마지막
    await sleep(1100);
  }
  return { rows, error: null, fatal: false };
}

// ---------- 집계 ----------
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

// raw = { clicks:[], orders:[], cancels:[], commission:[] }  →  { daily:[], products:[] }
export function aggregate(raw) {
  const daily = new Map();
  const d = (date) => {
    if (!daily.has(date)) daily.set(date, { date, click: 0, order: 0, cancel: 0, gmv: 0, commission: 0 });
    return daily.get(date);
  };
  for (const r of raw.clicks || []) if (isYmd(r.date)) d(iso(String(r.date))).click += n(r.click);
  for (const r of raw.commission || []) {
    if (!isYmd(r.date)) continue;
    const x = d(iso(String(r.date)));
    x.order += n(r.order); x.cancel += n(r.cancel); x.gmv += n(r.gmv); x.commission += n(r.commission);
  }

  const prods = new Map();
  const p = (date, id, name) => {
    const k = `${date}|${id}`;
    if (!prods.has(k)) prods.set(k, { date, id: String(id), name: String(name || ''), qty: 0, orders: 0, gmv: 0, commission: 0, cxlQty: 0, cxlOrders: 0, cxlGmv: 0, cxlCommission: 0, _o: new Set(), _c: new Set() });
    const x = prods.get(k);
    if (name && !x.name) x.name = String(name);
    return x;
  };
  for (const r of raw.orders || []) {
    if (!isYmd(r.date) || r.productId == null) continue;
    const x = p(iso(String(r.date)), r.productId, r.productName);
    x.qty += n(r.quantity); x.gmv += n(r.gmv); x.commission += n(r.commission); x._o.add(String(r.orderId));
  }
  for (const r of raw.cancels || []) {
    if (!isYmd(r.date) || r.productId == null) continue;
    const x = p(iso(String(r.date)), r.productId, r.productName);
    x.cxlQty += n(r.quantity); x.cxlGmv += n(r.gmv); x.cxlCommission += n(r.commission); x._c.add(String(r.orderId));
  }
  const products = [...prods.values()].map(({ _o, _c, ...x }) => ({ ...x, orders: _o.size, cxlOrders: _c.size }));
  products.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { daily: [...daily.values()].sort((a, b) => (a.date < b.date ? -1 : 1)), products };
}

// 지난 데이터(prev)는 보관하고, 이번에 다시 받은 기간(fromIso 이후)만 새 값으로 바꾼다.
export function mergeHistory(prev, fresh, fromIso) {
  const keepD = ((prev && prev.daily) || []).filter(r => r.date < fromIso);
  const keepP = ((prev && prev.products) || []).filter(r => r.date < fromIso);
  return { daily: keepD.concat(fresh.daily), products: keepP.concat(fresh.products) };
}

// ---------- 암호화 (AES-256-GCM, 키는 PBKDF2-SHA256). 브라우저(WebCrypto)에서 같은 방식으로 푼다 ----------
export function encrypt(obj, passphrase, iter = KDF_ITER) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const key = pbkdf2Sync(passphrase, salt, iter, 32, 'sha256');
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final(), c.getAuthTag()]); // WebCrypto 형식: 암호문 뒤에 태그
  return { v: 1, kdf: 'PBKDF2-SHA256', iter, salt: salt.toString('base64'), iv: iv.toString('base64'), ct: ct.toString('base64') };
}
export function decrypt(file, passphrase) {
  const salt = Buffer.from(file.salt, 'base64'), iv = Buffer.from(file.iv, 'base64'), all = Buffer.from(file.ct, 'base64');
  const key = pbkdf2Sync(passphrase, salt, file.iter, 32, 'sha256');
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(all.subarray(all.length - 16));
  return JSON.parse(Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()]).toString('utf8'));
}
