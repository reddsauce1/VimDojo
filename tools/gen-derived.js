// Derive targets/target/par for every stage by playing its solution through the real engine,
// then bake the result into vim-dojo.html as `const DERIVED = {...};`
const engine = require('./_engine');
const { loadLevel, handleKey, LEVELS, getS } = require('./_engine').load();

function keysOf(str){
  const out = [];
  for (const ch of str) {
    if (ch === '⎋') out.push('<Esc>');
    else if (ch === '⏎') out.push('<CR>');
    else out.push(ch);
  }
  return out;
}

const DERIVED = {};
const warnings = [];
let report = '';

LEVELS.forEach((lv, i) => {
  if (lv.type === 'free') return;
  // disable stale completion data during generation
  lv.targets = null; lv.target = null;

  loadLevel(i);
  const S0 = getS();
  const startLines = lv.start;

  if (lv.type === 'move') {
    const targets = [];
    let prev = [S0.r, S0.c];
    lv.sol.forEach(seg => {
      keysOf(seg).forEach(k => handleKey(k));
      const S = getS();
      const t = [S.r, S.c];
      const ch = (startLines[t[0]] || '')[t[1]];
      // Column 0 of an EMPTY line is a legitimate target -- it is exactly where { and }
      // land, and render() now draws it. Any other position past end-of-line is a real
      // overshoot and still warns.
      const onEmptyLine = (startLines[t[0]] || '').length === 0 && t[1] === 0;
      if (ch === undefined && !onEmptyLine) warnings.push(`${lv.id}: target ${JSON.stringify(t)} beyond EOL (seg "${seg}")`);
      else if (ch === ' ') warnings.push(`${lv.id}: target ${JSON.stringify(t)} lands on a SPACE (seg "${seg}")`);
      if (t[0] === prev[0] && t[1] === prev[1]) warnings.push(`${lv.id}: no-op segment "${seg}" (stayed at ${JSON.stringify(t)})`);
      targets.push(t);
      prev = t;
    });
    // consecutive duplicate check
    for (let j = 1; j < targets.length; j++)
      if (targets[j][0] === targets[j-1][0] && targets[j][1] === targets[j-1][1])
        warnings.push(`${lv.id}: consecutive duplicate target at ${JSON.stringify(targets[j])}`);
    const par = getS().keys;
    if (getS().lines.join('\n') !== startLines.join('\n')) warnings.push(`${lv.id}: MOVE level buffer mutated!`);
    DERIVED[lv.id] = { targets, par };
    report += `${lv.id} par ${par}  targets: ` + targets.map(t => `(${t[0]},${t[1]})'${(startLines[t[0]]||'')[t[1]] ?? '?'}'`).join(' ') + '\n';
  } else {
    // pass 1: full solution -> final buffer
    lv.sol.forEach(seg => keysOf(seg).forEach(k => handleKey(k)));
    let S = getS();
    if (S.mode !== 'normal') warnings.push(`${lv.id}: solution ends in mode "${S.mode}" (missing ⎋?)`);
    const target = S.lines.slice();
    if (target.join('\n') === startLines.join('\n')) warnings.push(`${lv.id}: transform target equals start!`);
    // pass 2: replay, par = first key at which buffer matches target
    loadLevel(i);
    let par = null, count = 0;
    outer: for (const seg of lv.sol) {
      for (const k of keysOf(seg)) {
        handleKey(k); count++;
        if (getS().lines.join('\n') === target.join('\n')) { par = count; break outer; }
      }
    }
    if (par === null) { warnings.push(`${lv.id}: replay never matched target?!`); par = count; }
    DERIVED[lv.id] = { target, par };
    report += `${lv.id} par ${par}\n` + target.map(l => `   |${l}|`).join('\n') + '\n';
  }
});

console.log(report);
if (warnings.length) {
  console.log('=== WARNINGS ===');
  warnings.forEach(w => console.log('  ' + w));
} else console.log('=== no warnings ===');

const bytes = engine.writeBlob('DERIVED', DERIVED);
console.log(`\nDERIVED baked for ${Object.keys(DERIVED).length} stages (${bytes} bytes)`);
