#!/usr/bin/env node
// Search transform stages, one keystroke at a time, for a solution shorter than par.
//
// Every edge is one key through the real engine, and states are explored in order of cost, so
// the first completion found is the cheapest one the search can reach. The keys on offer are
// the ones the curriculum has taught by that belt (see TEACHES), with one restriction that
// keeps insert mode finite: a run of typed text must appear in the target.
//
// Editing states multiply fast. When a cost level holds more than --width states, only the
// ones whose buffer looks closest to the target are kept, and the verdict drops from OPTIMAL
// (nothing was discarded, so nothing cheaper exists over these keys) to unproven.
//
// Two answers per stage. "lesson" is the cheapest line that uses something the belt itself
// teaches, and is what par should be. "any" is the cheapest line with or without the lesson.
//
// Usage: node tools/solve-transforms.js [stageId ...] [--width N] [--keys] [--json]
'use strict';

const { loadLevel, handleKey, LEVELS, GROUPS, getS, setS } = require('./_engine').load({quiet:true});

/* ---------- what each belt teaches ----------
   All movement belts come before the first editing belt, so every motion is always on offer.
   `keys` are normal-mode keys the belt adds; `lesson` names the events (see eventOf) that
   count as using it. A belt without `lesson` is a review: any line will do. */
const MOTIONS = [...'hjklwbeWBE0^$G_+-%{}fFtT;,nN*#'];
const TEACHES = {
  g07: { keys: ['d', 'x', 'D'], lesson: ['d', 'x', 'D'] },
  g08: { keys: [...'iaIAoO'], lesson: ['insert'] },
  g09: { keys: ['c', 'C'], lesson: ['c', 'C'] },
  g10: { keys: ['y', 'p', 'P'], lesson: ['y', 'put'] },
  g14: { keys: ['.', 'r'], lesson: ['.', 'r'] },
  g11: { counts: true, lesson: ['count'] },
  g13: { keys: ['v', 'V'], lesson: ['visual'] },
  g15: {},
  g29: { objects: { c: `"'`, d: `"'`, y: `"'` }, lesson: ['obj:"', "obj:'"] },
  g12: { objects: { c: `w"'([{`, d: `w"'([{`, y: `w"'([{` }, lesson: [...`w"'([{`].map(o => 'obj:' + o) },
  g21: { objects: { c: 'W`', d: 'W`', y: 'W`' }, lesson: ['obj:W', 'obj:`'] },
  g22: { objects: { c: '<t', d: '<t', y: '<t' }, lesson: ['obj:<', 'obj:t'] },
  g23: { objects: { c: 'ps', d: 'ps', y: 'ps' }, lesson: ['obj:p', 'obj:s'] },
  g16: {},
  g24: { caseOps: true, lesson: ['gU', 'gu', 'g~'] },
  g25: { keys: ['>', '<', 'R'], lesson: ['>', '<', 'R'] },
  g26: { registers: ['a', 'b'], lesson: ['named'] },
  g27: { macros: true, lesson: ['macro'] },
  g30: {},
};

function taughtBy(gid) {
  const editing = GROUPS.map(g => g.id).filter(id => LEVELS.some(l => l.gid === id && l.type === 'transform'));
  const missing = editing.filter(id => !TEACHES[id]);
  if (missing.length) throw new Error(`TEACHES has no entry for ${missing.join(', ')}`);
  const out = { keys: new Set(), objects: {}, counts: false, caseOps: false, registers: [], macros: false };
  for (const id of editing.slice(0, editing.indexOf(gid) + 1)) {
    const t = TEACHES[id];
    for (const k of t.keys || []) out.keys.add(k);
    for (const [op, objs] of Object.entries(t.objects || {})) out.objects[op] = (out.objects[op] || '') + objs;
    if (t.counts) out.counts = true;
    if (t.caseOps) out.caseOps = true;
    if (t.registers) out.registers = t.registers;
    if (t.macros) out.macros = true;
  }
  return out;
}

/* ---------- state ----------
   Branches share the engine's one live S, so whatever a later key can observe has to be
   copied, and nothing copied may be mutated in place by the engine. The engine replaces
   register entries, lastFind and anchor rather than editing them; arrays and maps it edits.
   Undo history is dropped: undoing work already paid for is never on a shortest path. */
function copyState(s) {
  return {
    ...s, lines: s.lines.slice(), regs: { ...s.regs }, recKeys: s.recKeys.slice(),
    usedKeys: new Set(s.usedKeys), macros: { ...s.macros },
    macroBuf: s.macroBuf && s.macroBuf.slice(), undo: [], redo: [], keyLog: [], commands: [[]],
  };
}
const pendingCommand = s => s.op || s.count || s.opCount || s.pendingChar || s.tobj || s.gPend ||
  s.regPend || s.regWait || s.qWait || s.atWait;

/* The engine moves recKeys into lastChange only when the next command starts. */
const repeatable = s => (s.recMut && !s.recSkip && s.mode === 'normal' && !pendingCommand(s))
  ? s.recKeys : s.lastChange;

function makeKeyOf(taught, required) {
  const canPut = taught.keys.has('p'), canRepeat = taught.keys.has('.');
  const reg = r => r ? (r.line ? 'L' : 'C') + r.text : '';
  return (s, typed, used) => [
    s.lines.join('\n'), s.r, s.c, s.goal, s.mode, s.op, s.count, s.opCount, s.pendingChar,
    s.tobj, s.gPend, s.regPend, s.regWait, s.qWait, s.atWait,
    s.anchor ? s.anchor.r + ',' + s.anchor.c : '', s.lastFind ? s.lastFind.type + s.lastFind.ch : '',
    s.search, s.searchBuf, typed, used,
    canPut ? reg(s.regs['"']) : '', ...taught.registers.map(n => reg(s.regs[n])),
    canRepeat ? (repeatable(s) || []).join('') : '',
    canRepeat && (s.mode !== 'normal' || pendingCommand(s)) ? s.recKeys.join('') + s.recMut + s.recSkip : '',
    taught.macros ? (s.macroReg || '') + (s.macroBuf || []).join('') + '|' + (s.macros.a || []).join('') + (s.lastMacroReg || '') : '',
    required.filter(k => s.usedKeys.has(k)).join(''),
  ].join('\u0001');
}

/* ---------- which keys are worth pressing ---------- */
function keysFor(s, typed, taught, targetFlat) {
  if (s.mode === 'insert' || s.mode === 'replace') {
    const out = ['<Esc>'];
    const next = new Set();
    for (let i = targetFlat.indexOf(typed); i >= 0 && i < targetFlat.length; i = targetFlat.indexOf(typed, i + 1)) next.add(targetFlat[i + typed.length]);
    next.delete(undefined);
    for (const ch of next) out.push(ch === '\n' ? '<CR>' : ch);
    return out;
  }
  if (s.mode === 'search') {
    const out = s.searchBuf ? ['<CR>'] : [];
    const next = new Set();
    for (const l of s.lines) for (let i = l.indexOf(s.searchBuf); i >= 0 && i < l.length; i = l.indexOf(s.searchBuf, i + 1)) next.add(l[i + s.searchBuf.length]);
    next.delete(undefined);
    return out.concat([...next]);
  }
  if (s.pendingChar === 'r') return [...new Set(targetFlat.replace(/\n/g, ''))];
  if (s.pendingChar) return [...new Set(s.lines[s.r])];
  if (s.regWait) return taught.registers;
  if (s.qWait) return ['a'];
  if (s.atWait) return s.lastMacroReg ? ['a', '@'] : ['a'];
  if (s.tobj) return [...(taught.objects[s.op] || taught.objects.d || '')];
  if (s.gPend) return !s.op && taught.caseOps && s.mode === 'normal' ? ['g', 'U', 'u', '~'] : ['g'];

  const count = s.op ? s.opCount : s.count;
  const digits = [...(count ? '0123456789' : '123456789')];
  const jumps = ['G', '|', 'g'];
  // Counted motions are a movement-belt lesson; a count on an edit waits for g11.
  const COUNTED = [...'hjklwbe'];
  if (count && !taught.counts) return (count.length < 2 ? digits : []).concat(jumps, s.op ? [] : COUNTED);
  // `0` extends a count, so once two digits are in it has to go too or counts never stop growing.
  const base = MOTIONS.filter(k => k !== '0' || !count).concat('g', count.length < 2 ? digits : [], count ? '|' : []);
  if (s.mode === 'visual' || s.mode === 'vline') return base.concat('d', 'y', 'c');
  if (s.op) {
    const out = base.filter(k => k !== 'g' || !s.op.startsWith('g'));
    if (s.op.length === 1) out.push(s.op);
    if (taught.objects[s.op] || (s.op.length === 2 || '<>'.includes(s.op)) && taught.objects.d) out.push('i', 'a');
    return out;
  }
  if (s.regPend) return ['y', 'd', 'x', 'D', 'p', 'P'];
  const out = base.concat('/', [...taught.keys]);
  if (taught.registers.length) out.push('"');
  if (taught.macros) out.push('@', 'q');
  return out;
}

/* What the key just completed, or null. A command that changed nothing taught nothing. */
function eventsOf(a, k, b) {
  const edited = a.lines.length !== b.lines.length || a.lines.some((l, i) => l !== b.lines[i]);
  const yanked = a.regs['"'] !== b.regs['"'];
  const entered = b.mode === 'insert' && a.mode !== 'insert';
  if (a.mode === 'visual' || a.mode === 'vline') return edited || yanked || entered ? ['visual', k] : [];
  if (a.mode !== 'normal') return a.mode === 'replace' && edited ? ['R'] : [];
  if (!edited && !yanked && !entered) return [];
  const out = [];
  if (a.op) { out.push(a.op); if (a.tobj) out.push('obj:' + k); }
  else if (a.atWait) out.push('macro');
  else if (a.pendingChar === 'r') out.push('r');
  else if (k === 'p' || k === 'P') out.push('put');
  else if ('iaIAoO'.includes(k)) out.push('insert');
  else out.push(k);
  if (a.count || a.opCount) out.push('count');
  if (a.regPend) out.push('named');
  return out;
}

/* ---------- pruning ---------- */
/* Sound: a character found neither in the buffer nor in anything that can be replayed has to
   be typed, one key each. Case operators and shifts can also produce text, so characters they
   could supply are not counted once those belts have been reached. */
function keysStillNeeded(s, targetChars, taught) {
  let have = s.lines.join('');
  for (const n in s.regs) have += s.regs[n].text;
  for (const list of [s.lastChange, s.recKeys, s.macroBuf, s.macros.a]) if (list) have += list.join('');
  if (taught.caseOps) have += have.toLowerCase() + have.toUpperCase();
  if (taught.keys.has('>')) have += ' ';
  let n = 0;
  for (const ch of targetChars) if (!have.includes(ch)) n++;
  return Math.max(1, n);
}

/* The rest of this section only guesses which states to keep when a level overflows. */

/* Cost of aligning the buffer with the target: each gap costs about what a command costs, and
   missing text also costs its length. Pricing missing text any lower makes wiping the buffer
   look like progress; text that need not be typed again is credited in stored() instead. */
function distance(from, to) {
  const GAP = 2, SWAP_CASE = 0.7, INF = 1e9;
  let start = 0, i = from.length, j = to.length;
  while (start < i && start < j && from[start] === to[start]) start++;
  while (i > start && j > start && from[i - 1] === to[j - 1]) { i--; j--; }
  const a = from.slice(start, i), b = to.slice(start, j);
  const row = () => new Float64Array(b.length + 1).fill(INF);
  let match = row(), del = row(), ins = row();
  match[0] = 0;
  for (let y = 1; y <= b.length; y++) ins[y] = GAP + y;
  for (let x = 1; x <= a.length; x++) {
    const m = row(), d = row(), n = row();
    for (let y = 0; y <= b.length; y++) {
      d[y] = Math.min(del[y] + 0.01, Math.min(match[y], ins[y]) + GAP);
      if (!y) continue;
      const diagonal = Math.min(match[y - 1], del[y - 1], ins[y - 1]);
      if (a[x - 1] === b[y - 1]) m[y] = diagonal;
      else if (a[x - 1].toLowerCase() === b[y - 1].toLowerCase()) m[y] = diagonal + SWAP_CASE;
      n[y] = Math.min(n[y - 1] + 1, Math.min(m[y - 1], d[y - 1]) + GAP + 1);
    }
    match = m; del = d; ins = n;
  }
  return Math.min(match[b.length], del[b.length], ins[b.length]);
}

/* Text held in a register, or typed by a change that . or a macro can repeat, saves its own
   length each time the target still wants another copy. */
function stored(s, flat, targetFlat) {
  const occurrences = (hay, needle) => hay.split(needle).length - 1;
  const saving = text => Math.max(0, occurrences(targetFlat, text) - occurrences(flat, text)) * text.length * 0.9;
  let credit = 0;
  for (const text of new Set(Object.values(s.regs).map(r => r.text))) if (text) credit += saving(text);
  const repeats = new Set();
  for (const keys of [repeatable(s), s.macroBuf, s.macros.a]) {
    if (!keys) continue;
    // Skip the command itself (up to three keys) to get at the text it typed.
    for (const run of keys.map(k => k.length > 1 ? '\n' : k).join('').split('\n')) {
      const text = [run.slice(1), run.slice(2), run.slice(3)].find(t => t && saving(t));
      if (text) repeats.add(text);
    }
  }
  for (const text of repeats) credit += saving(text);
  return credit;
}
/* One key of progress inside a half-typed command is still progress; without this, states
   that have just finished a command crowd out the ones about to finish a better one. */
const begun = s => (s.op ? 1 : 0) + (s.tobj ? 0.5 : 0) + (s.pendingChar || s.regWait || s.regPend || s.atWait ? 0.5 : 0) +
  (s.mode === 'insert' || s.mode === 'replace' ? 1 : 0);

/* Getting to the next edit costs keys too: a little for each line away, up to a jump. */
function travel(s, target) {
  const a = s.lines;
  let top = 0, end = 0;
  while (top < a.length && top < target.length && a[top] === target[top]) top++;
  while (end < a.length - top && end < target.length - top && a[a.length - 1 - end] === target[target.length - 1 - end]) end++;
  const last = Math.max(top, a.length - 1 - end);
  let near = Infinity;
  for (let r = top; r <= last; r++) {
    if (r > top && r < last && target.includes(a[r])) continue;
    near = Math.min(near, Math.abs(r - s.r));
  }
  if (near) return Math.min(2.5, near) + 0.5;
  // On an unfinished line: is the cursor at the place where it first goes wrong?
  const want = target[s.r] ?? '', have = a[s.r] ?? '';
  let p = 0;
  while (p < have.length && have[p] === want[p]) p++;
  return Math.abs(p - s.c) <= 1 ? 0 : 1;
}

/* ---------- search ---------- */

function solve(idx, ceiling, width) {
  const lv = LEVELS[idx];
  const taught = taughtBy(lv.gid);
  const lesson = TEACHES[lv.gid].lesson;
  const keyOf = makeKeyOf(taught, lv.requires || []);
  const targetFlat = lv.target.join('\n');
  const targetChars = [...new Set(lv.target.join(''))];
  const distances = new Map();
  const distanceTo = flat => {
    let d = distances.get(flat);
    if (d === undefined) distances.set(flat, d = distance(flat, targetFlat));
    return d;
  };
  const trace = (node, last) => { const out = [last]; for (let n = node; n.prev; n = n.prev) out.unshift(n.key); return out; };

  loadLevel(idx);
  const seen = new Set();
  let level = [{ s: copyState(getS()), typed: '', used: !lesson, prev: null, key: null }];
  let trimmed = false, visited = 0, any = null;

  // `cost` is the price of the key about to be pressed; anything below the ceiling improves.
  for (let cost = 1; cost < ceiling && level.length; cost++) {
    const next = [], done = [];
    for (const node of level) {
      visited++;
      for (const k of keysFor(node.s, node.typed, taught, targetFlat)) {
        setS(copyState(node.s));
        handleKey(k);
        const s = getS();
        const used = node.used || (lesson && eventsOf(node.s, k, s).some(e => lesson.includes(e)));
        if (s.done) { done.push({ used, mode: s.mode, keys: trace(node, k) }); continue; }
        if (cost + keysStillNeeded(s, targetChars, taught) >= ceiling) continue;
        const typing = s.mode === 'insert' || s.mode === 'replace';
        const typed = !typing ? '' : node.s.mode !== s.mode ? '' : node.typed + (k === '<CR>' ? '\n' : k);
        const id = keyOf(s, typed, used);
        if (seen.has(id)) continue;
        seen.add(id);
        s.undo = []; s.redo = [];
        next.push({ s, typed, used, prev: node, key: k });
      }
      node.s = null; // only prev and key are needed from here on, to print the line
    }
    if (done.length && !any) any = { cost, proven: !trimmed, lines: done };
    const taughtLines = done.filter(d => d.used);
    if (taughtLines.length) return { lesson: { cost, proven: !trimmed, lines: taughtLines }, any, trimmed, visited };
    level = next;
    if (level.length > width) {
      trimmed = true;
      for (const n of level) {
        const flat = n.s.lines.join('\n');
        n.h = distanceTo(flat) + (n.used ? 0 : 1) - stored(n.s, flat, targetFlat) - begun(n.s)
          + travel(n.s, lv.target);
      }
      level.sort((a, b) => a.h - b.h);
      // No one buffer may fill the level, or a single good edit would be all that survives.
      const perBufferCap = Math.ceil(width / 20);
      const kept = [], perBuffer = new Map();
      for (const n of level) {
        const flat = n.s.lines.join('\n'), c = perBuffer.get(flat) || 0;
        if (c >= perBufferCap) continue;
        perBuffer.set(flat, c + 1);
        kept.push(n);
        if (kept.length >= width) break;
      }
      level = kept;
      if (distances.size > 500000) distances.clear();
      if (seen.size > 4000000) seen.clear();
    }
  }
  return { lesson: null, any, trimmed, visited };
}

/* Play a claimed line from scratch. Independent of the search's own state copying. */
function replays(idx, keys) {
  loadLevel(idx);
  for (const k of keys) { if (getS().done) return false; handleKey(k); }
  return getS().done && getS().keys === keys.length;
}
const show = keys => keys.map(k => k === '<Esc>' ? '⎋' : k === '<CR>' ? '⏎' : k).join('');
/* Prefer a line that leaves the learner in normal mode: a stage completes the moment the
   buffer matches, so c-based lines often stop mid-insert and make poor model answers. */
const best = found => found.lines.slice().sort((a, b) => (a.mode !== 'normal') - (b.mode !== 'normal'))[0];

/* ---------- run ---------- */
function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--width');
  const width = at >= 0 ? parseInt(args[at + 1], 10) : 20000;
  if (!(width > 0)) throw new Error('--width needs a positive number');
  const want = args.filter((a, i) => !a.startsWith('--') && !(at >= 0 && i === at + 1));
  const unknown = want.filter(id => !LEVELS.some(l => l.id === id && l.type === 'transform'));
  if (unknown.length) throw new Error(`not transform stages: ${unknown.join(', ')}`);

  const rows = [];
  LEVELS.forEach((lv, idx) => {
    if (lv.type !== 'transform' || (want.length && !want.includes(lv.id))) return;
    if (args.includes('--keys')) {
      const t = taughtBy(lv.gid);
      console.log(`${lv.id}: ${[...MOTIONS, 'gg', '/', ...t.keys].join(' ')} objects=${JSON.stringify(t.objects)} counts=${t.counts} case=${t.caseOps} registers=${t.registers} macros=${t.macros}`);
      return;
    }
    const t0 = Date.now();
    const res = solve(idx, lv.par, width);
    for (const found of [res.lesson, res.any]) if (found) for (const l of found.lines) if (!replays(idx, l.keys)) {
      console.error(`VERIFY FAILED ${lv.id}: ${show(l.keys)} does not complete the stage`);
      process.exitCode = 1;
    }
    const verdict = res.lesson ? 'BEATABLE' : res.trimmed ? 'unproven' : 'OPTIMAL';
    const row = { id: lv.id, par: lv.par, verdict, secs: +((Date.now() - t0) / 1000).toFixed(1), visited: res.visited };
    if (res.lesson) Object.assign(row, { lesson: res.lesson.cost, lessonKeys: show(best(res.lesson).keys), lessonMode: best(res.lesson).mode });
    if (res.any && (!res.lesson || res.any.cost < res.lesson.cost)) Object.assign(row, { any: res.any.cost, anyKeys: show(best(res.any).keys) });
    rows.push(row);
    if (args.includes('--json')) { console.log(JSON.stringify(row)); return; }
    console.log(`${lv.id.padEnd(6)} par ${String(lv.par).padStart(3)}  ${verdict}` +
      (res.lesson ? ` -> ${row.lesson}  ${row.lessonKeys}${row.lessonMode === 'normal' ? '' : `  (stops in ${row.lessonMode} mode)`}` : '') +
      (row.any ? `   [without the lesson: ${row.any}  ${row.anyKeys}]` : '') + `   ${row.secs}s`);
  });
  if (args.includes('--json') || args.includes('--keys')) return;
  const count = v => rows.filter(r => r.verdict === v).length;
  console.log(`\n${rows.length} stages: ${count('OPTIMAL')} proven optimal, ${count('BEATABLE')} beatable, ${count('unproven')} unproven (more than ${width} states at some cost)`);
}
main();
