import { readFile, writeFile } from 'node:fs/promises';
import { KINDS, kstDate, addDays, iso, windows, fetchKind, aggregate, mergeHistory, encrypt, decrypt } from '../lib/report.mjs';

const ak = process.env.COUPANG_ACCESS_KEY;
const sk = process.env.COUPANG_SECRET_KEY;
const pass = process.env.REPORT_PASSPHRASE;
const fail = async (msg) => {
  // 상태 파일에는 숫자·금액 없이 성공 여부만 남긴다 (저장소가 공개라서)
  await writeFile('report-status.json', JSON.stringify({ at: new Date().toISOString(), ok: false, error: msg }, null, 2) + '\n');
  console.error(msg);
  process.exit(1);
};
if (!ak || !sk) await fail('쿠팡 API 키가 없습니다.');
if (!pass || pass.length < 8) await fail('REPORT_PASSPHRASE(리포트 암호)가 없거나 8자 미만입니다. GitHub Secrets에 등록해 주세요.');

// 지난 기록(암호화된 파일)이 있으면 풀어서 이어 붙인다
let prev = null;
try {
  const f = JSON.parse(await readFile('report.enc.json', 'utf8'));
  try { prev = decrypt(f, pass); }
  catch { await fail('기존 report.enc.json 을 현재 암호로 풀 수 없습니다. 암호를 바꿨다면 report.enc.json 파일을 삭제한 뒤 다시 실행하세요.'); }
} catch (e) { if (e && e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e; }

const today = kstDate(0);
const defaultFrom = addDays(today, -29);
let from = prev && prev.coveredTo ? [defaultFrom, addDays(prev.coveredTo.replace(/-/g, ''), -2)].sort()[0] : addDays(today, -89);
const floor = addDays(today, -119); if (from < floor) from = floor;   // 최대 120일

const raw = { clicks: [], orders: [], cancels: [], commission: [] };
const errors = [];
outer:
for (const [s, e] of windows(from, today)) {
  for (const kind of KINDS) {
    const r = await fetchKind(kind, s, e, ak, sk);
    raw[kind].push(...r.rows);
    if (r.error) { errors.push(r.error); if (r.fatal) break outer; }
    await new Promise(res => setTimeout(res, 1100));       // 호출 사이 1초 쉬기 (시간당 500회 제한 보호)
  }
}

if (errors.length) await fail('리포트 호출 오류: ' + errors.join(' / '));   // 일부만 받은 데이터로 덮어쓰지 않음

const merged = mergeHistory(prev, aggregate(raw), iso(from));
const payload = { v: 1, updatedAt: new Date().toISOString(), coveredFrom: (prev && prev.coveredFrom) || iso(from), coveredTo: iso(today), ...merged };
await writeFile('report.enc.json', JSON.stringify({ ...encrypt(payload, pass), updatedAt: payload.updatedAt }) + '\n');
await writeFile('report-status.json', JSON.stringify({ at: payload.updatedAt, ok: true }, null, 2) + '\n');
console.log('리포트 갱신 완료'); // 금액·건수는 공개 로그에 남기지 않는다
