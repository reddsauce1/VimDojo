// Play every stage's stored solution; assert completion at exactly par.
const engine = require('./_engine');
const {loadLevel, handleKey, LEVELS, getS} = require('./_engine').load();

let fail = 0, ok = 0;
LEVELS.forEach((lv, i) => {
  if (lv.type === 'free') return;
  loadLevel(i);
  for (const seg of lv.sol) {
    for (const ch of seg) {
      if (getS().done) break;
      handleKey(ch === '⎋' ? '<Esc>' : ch === '⏎' ? '<CR>' : ch);
    }
  }
  const S = getS();
  if (!S.done) { fail++; console.log(`FAIL ${lv.id}: not complete (${S.keys} keys, par ${lv.par})`); }
  else if (S.keys !== lv.par) { fail++; console.log(`FAIL ${lv.id}: completed at ${S.keys} keys but par is ${lv.par}`); }
  else ok++;
});
console.log(`${ok}/150 stages complete at exactly par${fail ? `, ${fail} FAILURES` : ''}`);
process.exit(fail ? 1 : 0);
