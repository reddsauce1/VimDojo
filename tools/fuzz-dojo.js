const engine = require('./_engine');
const { loadLevel, handleKey, LEVELS, getS } = require('./_engine').load();

const pool = 'hjklwbeWBE0^$|GgftFT;,nN/.diycxXpPrRuUoOaAIvV~JDCY123456789"\'(){}[]<>% zqZ?#*@!_+-'.split('');
pool.push('<Esc>','<CR>','<BS>','<C-r>');
let seed = 12345;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

let crashes = 0;
for (let li = 0; li < LEVELS.length; li++) {
  loadLevel(li);
  for (let i = 0; i < 5000; i++) {
    const k = pool[Math.floor(rnd() * pool.length)];
    try { handleKey(k); } catch (e) {
      crashes++;
      console.log(`CRASH level ${LEVELS[li].id} after key ${JSON.stringify(k)} @${i}: ${e.message}`);
      console.log('  state:', JSON.stringify({r:getS().r,c:getS().c,mode:getS().mode,op:getS().op,lines:getS().lines.length}));
      break;
    }
    if (getS().done) loadLevel(li);
  }
  // sanity: cursor in bounds
  const S = getS();
  if (S.r < 0 || S.r >= S.lines.length || S.c < 0) { console.log('BOUNDS bad', LEVELS[li].id, S.r, S.c); crashes++; }
}
console.log(crashes ? `${crashes} crashes` : 'fuzz clean: 17 levels x 5000 random keys, no exceptions');
