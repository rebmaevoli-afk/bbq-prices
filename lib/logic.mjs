import { CATALOG } from './catalog.mjs';

const MAX_PER_RUN = 6;            // 한 번 실행에 최대 호출 수 (API 시간당 한도 보호)
const RECHECK_MS = 20 * 3600e3;   // 같은 품목은 20시간 안에 다시 확인하지 않음
export const MISS_LIMIT = 3;             // 원래 상품이 연속 3회 안 보이면 대체 검토
const BAND = 0.2;                 // 대체 상품 가격 허용 범위 ±20%
const SANE_MIN = 0.4, SANE_MAX = 3; // 같은 상품 가격이 기준가의 0.4~3배 밖이면 이상값으로 보고 무시

const rx = (s) => new RegExp(s, 'i');
const PRICE_OK = (n) => Number.isInteger(n) && n >= 100 && n <= 500000;
const cleanName = (s) => String(s).replace(/[<>&"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
const isCoupangLink = (u) => /^https:\/\/link\.coupang\.com\//.test(u) && u.length < 600;

export function pickTargets(state, now) {
  const items = state.items || {};
  return CATALOG
    .filter(c => !(items[c.id] && now - (items[c.id].checkedAt || 0) < RECHECK_MS))
    .sort((a, b) => ((items[a.id] || {}).checkedAt || 0) - ((items[b.id] || {}).checkedAt || 0))
    .slice(0, MAX_PER_RUN);
}

function matchesSpec(c, p) {
  return c.must.every(m => rx(m).test(p.productName)) && !c.not.some(n => rx(n).test(p.productName));
}

// 한 품목의 검색 결과로 새 상태를 계산 (순수 함수 → 테스트 가능)
export function decide(c, prev, products, now) {
  const cur = { ...(prev || {}) };
  cur.checkedAt = now;
  const original = products.find(p => p.productId === c.pid);
  const currentSub = cur.pid && cur.pid !== c.pid ? products.find(p => p.productId === cur.pid) : null;

  // 1) 원래 상품이 보이고 로켓배송이면 그대로(대체 중이었다면 원복)
  if (original && original.isRocket && PRICE_OK(original.productPrice)
      && original.productPrice >= c.base * SANE_MIN && original.productPrice <= c.base * SANE_MAX) {
    return { pid: c.pid, price: original.productPrice, status: 'ok', miss: 0, checkedAt: now };
  }
  // 2) 이미 대체 중인 상품이 아직 로켓배송으로 보이면 가격만 갱신
  if (currentSub && currentSub.isRocket && PRICE_OK(currentSub.productPrice) && isCoupangLink(currentSub.productUrl)) {
    return { ...cur, price: currentSub.productPrice, partnersUrl: currentSub.productUrl, status: 'substituted', miss: 0 };
  }
  // 3) 원래 상품에 문제(안 보임/로켓 아님)가 있음 → 연속 횟수 센 뒤 대체
  const miss = (cur.miss || 0) + 1;
  const notRocket = !!(original && !original.isRocket);
  if (miss >= MISS_LIMIT || notRocket) {
    const cands = products
      .filter(p => p.isRocket && PRICE_OK(p.productPrice) && isCoupangLink(p.productUrl)
        && p.productId !== c.pid && matchesSpec(c, p)
        && p.productPrice >= c.base * (1 - BAND) && p.productPrice <= c.base * (1 + BAND))
      .sort((a, b) => Math.abs(a.productPrice - c.base) - Math.abs(b.productPrice - c.base));
    if (cands.length) {
      const b = cands[0];
      return { pid: b.productId, price: b.productPrice, name: cleanName(b.productName), partnersUrl: b.productUrl,
               status: 'substituted', miss: 0, checkedAt: now };
    }
  }
  // 4) 대체할 만한 게 없으면 기존 값 유지 + 경고만 기록
  return { ...cur, miss, status: 'stale', checkedAt: now };
}

export async function runUpdate({ search, state, now = Date.now(), log = () => {} }) {
  state.items = state.items || {};
  const targets = pickTargets(state, now);
  const report = { at: new Date(now).toISOString(), checked: [], errors: [] };
  for (const c of targets) {
    let r;
    try { r = await search(c.q); } catch (e) { r = { ok: false, status: 0, products: [], message: String(e && e.message || e).slice(0, 100) }; }
    if (!r.ok) {
      report.errors.push(`${c.id}: HTTP ${r.status} ${r.message}`);
      log('search fail', c.id, r.status, r.message);
      if (r.status === 429 || r.status === 401 || r.status === 403) break; // 한도·인증 문제면 즉시 중단
      continue;                                                              // 실패한 품목은 기존 값 유지
    }
    const before = state.items[c.id] || {};
    const after = decide(c, before, r.products, now);
    state.items[c.id] = after;
    report.checked.push(`${c.id}:${after.status}:${after.price ?? '-'}:n${r.products.length}${r.products.some(p => p.productId === c.pid) ? ':found' : ':absent'}`);
  }
  state.updatedAt = new Date(now).toISOString();
  state.lastReport = report;
  return { state, report };
}

// 사이트에 내려줄 최소 정보만 추림
export function publicView(state) {
  const out = {};
  for (const [id, it] of Object.entries(state.items || {})) {
    const o = { status: it.status };
    if (PRICE_OK(it.price)) o.price = it.price;
    if (it.status === 'substituted') {
      if (it.name) o.name = it.name;
      if (it.partnersUrl && isCoupangLink(it.partnersUrl)) o.partnersUrl = it.partnersUrl;
    }
    out[id] = o;
  }
  return { updatedAt: state.updatedAt || null, items: out, stale: Object.values(state.items || {}).filter(i => i.status === 'stale').length };
}

// 사람이 확인해야 할 일이 있는지 판단 → 있으면 실행을 '실패'로 끝내 GitHub 알림 메일이 가게 함
// (키 값은 절대 포함하지 않음: 품목 id와 상태만)
export function needsAttention(report, state) {
  const reasons = [];
  for (const e of report.errors || []) reasons.push(`API 오류 ${e}`);
  for (const line of report.checked || []) {
    const id = String(line).split(':')[0];
    const it = (state.items || {})[id];
    if (it && it.status === 'stale' && (it.miss || 0) >= MISS_LIMIT) {
      reasons.push(`${id}: 원래 상품이 ${it.miss}회 연속 확인 안 되고 대체할 상품도 없음`);
    }
  }
  return reasons;
}
