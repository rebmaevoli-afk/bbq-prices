import { readFile, writeFile } from 'node:fs/promises';
import { searchProducts } from '../lib/coupang.mjs';
import { runUpdate, publicView, needsAttention } from '../lib/logic.mjs';

const ak = process.env.COUPANG_ACCESS_KEY;
const sk = process.env.COUPANG_SECRET_KEY;
if (!ak || !sk) {
  console.error('쿠팡 API 키(COUPANG_ACCESS_KEY / COUPANG_SECRET_KEY)가 없습니다.');
  process.exit(1);
}

let state = { items: {} };
try { state = JSON.parse(await readFile('state.json', 'utf8')); } catch { /* 첫 실행 */ }

const { state: next, report } = await runUpdate({
  search: (q) => searchProducts(q, ak, sk),
  state,
  log: (...a) => console.log(...a)
});

await writeFile('state.json', JSON.stringify(next, null, 2) + '\n');
await writeFile('prices.json', JSON.stringify(publicView(next), null, 2) + '\n');
console.log('report', JSON.stringify(report));

const attention = needsAttention(report, next);
if (attention.length) {
  console.error('확인 필요:\n- ' + attention.join('\n- '));
  process.exitCode = 3; // 실패로 표시 → GitHub가 알림 메일 발송 (결과 파일은 다음 단계에서 그대로 저장됨)
}
