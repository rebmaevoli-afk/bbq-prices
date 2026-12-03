import { readFile, writeFile } from 'node:fs/promises';
import { searchProducts } from '../lib/coupang.mjs';
import { runUpdate, publicView } from '../lib/logic.mjs';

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
