#!/usr/bin/env node
// Find the provably minimal keystroke count for every move-type stage.
//
// Move levels can be solved exactly because postKey() restores the buffer on any
// mutation, so the buffer is a constant. That collapses the state to cursor position
// plus a little context, which is small enough to search exhaustively.
//
// Usage: node tools/solve-moves.js [levelId ...]
'use strict';

const fs = require('fs');
const engine = require('./_engine');
const { loadLevel, handleKey, LEVELS, getS, setS } = require('./_engine').load({quiet:true});

/* ---------- state snapshot ----------
   Only fields that can affect future keystrokes. `lines` is omitted deliberately: the
   engine restores it on mutation for move levels, so it is invariant. */
function snap() {
  const S = getS();
  return {
    r: S.r, c: S.c, goal: S.goal, mode: S.mode,
    count: S.count, opCount: S.opCount, op: S.op,
    pendingChar: S.pendingChar, tobj: S.tobj, gPend: S.gPend,
    lastFind: S.lastFind ? { ...S.lastFind } : null,
    search: S.search, searchBuf: S.searchBuf,
    tIdx: S.tIdx, done: S.done, keys: S.keys,
    lines: S.lines.slice(),
  };
}
function restore(snapshot) {
  const S = getS();
  Object.assign(S, snapshot, {
    lastFind: snapshot.lastFind ? { ...snapshot.lastFind } : null,
    lines: snapshot.lines.slice(),
    commands: [[]], // display only; without this it grows for the whole search
  });
  setS(S);
}

/* ---------- edge alphabet ----------
   Edges are self-contained motion *phrases*, not single keys. A phrase leaves the engine
   back in clean normal mode, which is what lets the search key ignore lastFind/search:
   any phrase using ';' or 'n' also establishes the find/search it repeats. That keeps the
   state space at (r, c, goal, tIdx) instead of multiplying it by every possible find and
   search string — the difference between ~20k states and tens of millions.

   The cost of a phrase is its keystroke count, which is exactly what the engine charges
   (handleKey increments S.keys once per key), so edge cost and par are the same unit. */
// Single-keystroke motions. A belt's declared tokens select which are available;
// everything past 'G' was added by the batch-1 agent-loop runs.
const SIMPLE = ['h', 'j', 'k', 'l', '0', '^', '$', 'w', 'b', 'e', 'G',
  'W', 'B', 'E', '%', '{', '}', '_', '+', '-', '*', '#', '|'];
const FINDS = { 'f{c}': 'f', 'F{c}': 'F', 't{c}': 't', 'T{c}': 'T' };
const FULL_VOCAB = new Set([...SIMPLE, 'gg', 'n', 'N', ';', ',', '/text⏎',
  ...Object.keys(FINDS), '{n}G', '{n}h', '{n}j', '{n}k', '{n}l', '{n}w', '{n}b', '{n}e']);

/* Cumulative vocabulary a player has been taught by the time they reach `idx`. Stages
   declare what they introduce in lv.keys; the union up to and including this stage is
   exactly what the solution is allowed to use. */
function vocabAt(idx) {
  const v = new Set();
  for (let i = 0; i <= idx; i++) for (const [tok] of (LEVELS[i].keys || [])) v.add(tok);
  return v;
}

/* Phrases are generated from the vocabulary, so par means "fewest keystrokes using only
   what has been taught" rather than "fewest keystrokes in all of vim". Solving level 1
   with `15w` is not a better answer to level 1 — it is an answer to a different question.

   The same restriction mechanism is what a constrained-practice mode ("clear this without
   x or h/l") and command-leverage ablation both need, so this stays generic. */
function phrasesFor(lv, vocab) {
  const lines = lv.start;
  const nlines = lines.length;
  const maxLen = Math.max(...lines.map(l => l.length));
  const out = [];
  const has = tok => vocab.has(tok);
  // Each phrase carries the vocabulary tokens it exercises, so "did this solution actually
  // use what the belt teaches?" is answerable without re-parsing keystrokes.
  const push = (keys, ...toks) => out.push({ keys, toks });

  for (const k of SIMPLE) if (has(k)) push([k], k);
  if (has('gg')) push(['g', 'g'], 'gg');

  // Counts only where the curriculum actually teaches them — `{n}G` at belt 4 is the only
  // counted motion declared in the move belts, and the authored solutions confirm it
  // (belt 1 spells out `llllllllll` rather than `10l`).
  for (const k of [...SIMPLE, 'w', 'b', 'e']) {
    if (!has('{n}' + k)) continue;
    const cap = (k === 'j' || k === 'k' || k === 'G') ? nlines : maxLen;
    for (let n = 2; n <= cap; n++) push([...String(n), k], '{n}' + k);
  }

  // f/F/t/T over characters present in the buffer. ';'/',' repeats are generated inline so
  // that a phrase stays self-contained; "f{c} … later ;" is cost-equivalent to a count.
  const chars = [...new Set(lines.join('').split('').filter(ch => ch.trim()))];
  for (const [tok, f] of Object.entries(FINDS)) {
    if (!has(tok)) continue;
    for (const ch of chars) {
      push([f, ch], tok);
      if (has(';')) { push([f, ch, ';'], tok, ';'); push([f, ch, ';', ';'], tok, ';'); }
      if (has(',')) push([f, ch, ','], tok, ',');
    }
  }

  // Search phrases. Candidates are prefixes of the distinct tokens in the buffer — a search
  // only helps if it matches text that is actually there, and token starts are where a
  // reader aims. Prefixes cover "shortest distinctive search".
  if (has('/text⏎')) {
    const tokens = [...new Set(lines.join('\n').split(/\s+/).filter(Boolean))];
    const seen = new Set();
    for (const tok of tokens) {
      for (let len = 1; len <= Math.min(6, tok.length); len++) {
        const pat = tok.slice(0, len);
        if (seen.has(pat)) continue;
        seen.add(pat);
        push(['/', ...pat, '<CR>'], '/text⏎');
        if (has('n')) push(['/', ...pat, '<CR>', 'n'], '/text⏎', 'n');
        if (has('N')) push(['/', ...pat, '<CR>', 'N'], '/text⏎', 'N');
      }
    }
  }
  return out;
}

/* ---------- uniform-cost search ----------
   Dial's algorithm: phrase costs are small integers, so bucket queues beat a heap and
   keep the frontier in strict cost order, which is what makes the first goal pop optimal. */
/* `require`: the tokens this belt newly teaches, or null for unconstrained.

   The rule is per-TARGET, not per-solution: every target must be reached during a phrase
   that uses one of those tokens. Older motions may position you for the lesson — `f(` then
   `%` is idiomatic and allowed, because the target is reached during the `%` — but they may
   not stand in for it.

   The earlier rule was "the solution uses a taught token at least once", which is far too
   weak to set par for a teaching stage. It accepted `% E 8w` on l19b: one % satisfies it and
   the remaining two targets are reached by E and 8w, on a stage whose entire purpose is
   drilling nested bracket matching three times. Par 4 there would have punished a player for
   doing the exercise.

   Because the check is per-target and a target can only be reached once, no state flag is
   needed: a phrase that advances tIdx without a lesson token is simply not a legal edge. */
function solve(idx, lv, vocab, require) {
  const phrases = phrasesFor(lv, vocab);
  loadLevel(idx);
  const start = snap();
  const key = s => s.r + ',' + s.c + ',' + s.goal + ',' + s.tIdx;

  const best = new Map([[key(start), 0]]);
  const buckets = [[{ state: start, path: [] }]];
  let cost = 0;
  let expanded = 0;

  while (cost < buckets.length) {
    const bucket = buckets[cost];
    if (!bucket || !bucket.length) { cost++; continue; }
    const { state, path } = bucket.pop();
    // Accept a finish only when its own cost comes up. Phrases differ in length, so the first
    // finish generated from a state is not necessarily the cheapest one.
    if (state.done) return { par: cost, path, expanded };
    if ((best.get(key(state)) ?? Infinity) < cost) continue; // stale queue entry
    expanded++;

    for (const phrase of phrases) {
      restore(state);
      for (const k of phrase.keys) {
        handleKey(k);
        if (getS().done) break;
      }
      const next = snap();
      // A phrase that leaves pending state (an unconsumed count, say) is not self-contained.
      if (!next.done && (next.count || next.pendingChar || next.gPend || next.mode !== 'normal')) continue;
      // Every target must be reached BY the lesson. A phrase that advances past one without
      // using a taught token is not a legal edge, however cheap it is.
      if (require && next.tIdx > state.tIdx && !phrase.toks.some(t => require.has(t))) continue;

      const nextCost = cost + phrase.keys.length;
      const kk = key(next);
      if ((best.get(kk) ?? Infinity) <= nextCost) continue;
      best.set(kk, nextCost);
      (buckets[nextCost] ||= []).push({ state: next, path: [...path, phrase] });
    }
  }
  return { par: null, path: null, expanded };
}

/* ---------- rewriting sol ----------
   For move stages gen-derived.js derives the *targets* from the sol segments, so a naive
   sol replacement would redefine the puzzle instead of solving it. Splitting the solved
   path at the keystroke where each target is reached keeps segment endpoints exactly on the
   existing targets: gen-derived then re-derives identical targets and only par moves. */
function segmentAtTargets(idx, path) {
  loadLevel(idx);
  const segs = [];
  let cur = '';
  let lastIdx = getS().tIdx;
  for (const phrase of path) {
    for (const k of phrase.keys) {
      if (getS().done) break;
      handleKey(k);
      cur += k === '<CR>' ? '⏎' : k === '<Esc>' ? '⎋' : k;
      if (getS().tIdx !== lastIdx) { segs.push(cur); cur = ''; lastIdx = getS().tIdx; }
    }
  }
  return segs;
}

// sol strings legitimately contain ']' (f] is a real motion), so a regex up to the first
// bracket would truncate. Scan instead, tracking quoted-string context.
function replaceSol(src, id, segs) {
  const anchor = src.indexOf(`id:'${id}'`);
  if (anchor < 0) throw new Error(`stage ${id} not found`);
  const open = src.indexOf('sol:[', anchor);
  if (open < 0) throw new Error(`sol for ${id} not found`);
  let i = open + 'sol:['.length, inStr = false;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === "'") inStr = false;
    } else if (ch === "'") inStr = true;
    else if (ch === ']') break;
  }
  if (i >= src.length) throw new Error(`unterminated sol for ${id}`);
  const q = s => "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
  return src.slice(0, open) + 'sol:[' + segs.map(q).join(',') + src.slice(i);
}

/* ---------- run ---------- */
const args = process.argv.slice(2);
const asJSON = args.includes('--json');
const writeSol = args.includes('--write-sol');
const bake = args.includes('--bake');
// Normally sol is only rewritten when the solver finds something SHORTER. Belts authored
// before the per-target lesson rule need the opposite: their solutions reach some targets
// with motions the belt never taught, so the lesson-pure line is longer and par must rise.
const relax = args.includes('--relax');
const want = args.filter(a => !a.startsWith('--'));
const targets = [];
LEVELS.forEach((lv, i) => {
  if (lv.type !== 'move') return;
  if (want.length && !want.includes(lv.id)) return;
  targets.push([i, lv]);
});

const log = (...a) => { if (!asJSON) console.log(...a); };
const render = path => path ? path.map(p => p.keys.join('')).join(' ') : null;

// Replay a claimed solution through a clean engine. A solver bug that reports an impossible
// par is exactly the silent-wrong failure this project already got bitten by, so nothing is
// reported until the engine itself confirms it.
function verify(i, path, cost, label, id) {
  if (!path) return true;
  loadLevel(i);
  for (const phrase of path) for (const k of phrase.keys) { if (getS().done) break; handleKey(k); }
  const V = getS();
  if (V.done && V.keys === cost) return true;
  console.error(`VERIFY FAILED ${id} (${label}): replay done=${V.done} keys=${V.keys}, solver claimed ${cost}`);
  process.exitCode = 1;
  return false;
}

const rows = [];
for (const [i, lv] of targets) {
  const t0 = Date.now();
  const vocab = vocabAt(i);
  const taught = new Set((lv.keys || []).map(k => k[0]));

  const lesson = solve(i, lv, vocab, taught);       // par: must use what this belt teaches
  const cumulative = solve(i, lv, vocab, null);     // golf: anything taught so far
  const expert = solve(i, lv, FULL_VOCAB, null);    // all of vim
  const secs = ((Date.now() - t0) / 1000).toFixed(1);

  if (!verify(i, lesson.path, lesson.par, 'lesson', lv.id)) continue;
  if (!verify(i, cumulative.path, cumulative.par, 'cumulative', lv.id)) continue;
  if (!verify(i, expert.path, expert.par, 'expert', lv.id)) continue;

  const row = {
    id: lv.id, authored: lv.par,
    lesson: lesson.par, cumulative: cumulative.par, expert: expert.par,
    lessonKeys: render(lesson.path), cumulativeKeys: render(cumulative.path), expertKeys: render(expert.path),
    // A stage whose cumulative optimum is cheaper than its lesson optimum can be cleared
    // more efficiently by ignoring the technique it exists to teach.
    bypassable: lesson.par !== null && cumulative.par !== null && cumulative.par < lesson.par,
    secs,
  };
  rows.push(row);

  log(`${lv.id.padEnd(6)} authored ${String(lv.par).padStart(3)} | lesson ${String(lesson.par ?? '?').padStart(3)} | cumulative ${String(cumulative.par ?? '?').padStart(3)} | expert ${String(expert.par ?? '?').padStart(3)}${row.bypassable ? '  ** BYPASSABLE **' : ''}  [${secs}s]`);
  log(`       lesson: ${row.lessonKeys}`);
  if (row.bypassable) log(`       bypass: ${row.cumulativeKeys}`);
}

if (asJSON) { console.log(JSON.stringify(rows, null, 2)); process.exit(process.exitCode || 0); }

if (bake) {
  /* Bake the tiers the player can aspire to. `par` (the lesson optimum) is already in
     DERIVED; what is baked here is only what beats it, so a stage with nothing better to
     show contributes nothing. Cumulative = best using everything taught so far; expert =
     best in all of vim, which is where later belts' tools show their leverage. */
  const blob = {};
  for (const r of rows) {
    const par = r.lesson ?? r.authored;
    const entry = {};
    if (r.cumulative !== null && r.cumulative < par) entry.cum = { par: r.cumulative, keys: r.cumulativeKeys };
    if (r.expert !== null && r.expert < Math.min(par, r.cumulative ?? Infinity)) entry.exp = { par: r.expert, keys: r.expertKeys };
    if (Object.keys(entry).length) blob[r.id] = entry;
  }
  {
    const bytes = engine.writeBlob('SOLUTIONS', blob);
    console.log(`\nSOLUTIONS baked for ${Object.keys(blob).length} stages (${bytes} bytes)`);
    for (const id in blob) {
      const e = blob[id];
      console.log(`  ${id}: ${e.cum ? 'cumulative ' + e.cum.par : ''}${e.cum && e.exp ? ', ' : ''}${e.exp ? 'expert ' + e.exp.par : ''}`);
    }
  }
}

if (writeSol) {
  // Only stages the solver strictly beats. The 9 already at the optimum need no churn, and
  // the stages where the solver falls short of the authored line must keep theirs — writing
  // a worse sol there would loosen par, not tighten it.
  const PATH = engine.LEVELS_PATH;
  let src = fs.readFileSync(PATH, 'utf8');
  let written = 0;
  for (const [i, lv] of targets) {
    const row = rows.find(r => r.id === lv.id);
    if (!row || row.lesson === null) continue;
    if (relax ? row.lesson === row.authored : row.lesson >= row.authored) continue;
    const { path } = solve(i, lv, vocabAt(i), new Set((lv.keys || []).map(k => k[0])));
    const segs = segmentAtTargets(i, path);
    if (segs.length !== lv.targets.length) {
      console.error(`SKIP ${lv.id}: solved path yields ${segs.length} segments but the stage has ${lv.targets.length} targets`);
      process.exitCode = 1;
      continue;
    }
    src = replaceSol(src, lv.id, segs);
    written++;
    console.log(`  ${lv.id}: ${row.authored} -> ${row.lesson}   sol:[${segs.map(s => `'${s}'`).join(',')}]`);
  }
  fs.writeFileSync(PATH, src);
  console.log(`\nrewrote sol for ${written} stages — now run: node tools/gen-derived.js && node tools/test-dojo.js`);
  console.log('targets must come out unchanged; only par should move.');
}

/* A lesson result WORSE than the authored par never means the author beat optimal — it means
   this phrase alphabet cannot express the authored line. Report it as a gap in the search,
   not as a finding about the stage. */
const tighter = rows.filter(r => r.lesson !== null && r.lesson < r.authored);
const gaps = rows.filter(r => r.lesson === null || r.lesson > r.authored);
const bypass = rows.filter(r => r.bypassable);
console.log('\n=== summary ===');
console.log(`${rows.length} move stages solved (lesson / cumulative / expert)`);
console.log(`${rows.length - tighter.length - gaps.length} already at the lesson optimum`);
console.log(`${tighter.length} where par should tighten`);
tighter.forEach(r => console.log(`  ${r.id}: ${r.authored} -> ${r.lesson} (${r.authored - r.lesson} fewer)`));
console.log(`${gaps.length} INCOMPLETE — solver alphabet cannot express the authored solution`);
gaps.forEach(r => console.log(`  ${r.id}: authored ${r.authored}, lesson best ${r.lesson ?? 'none'}`));
console.log(`${bypass.length} BYPASSABLE — the belt's technique is not the cheapest route`);
bypass.forEach(r => console.log(`  ${r.id}: lesson ${r.lesson}, but ${r.cumulative} without it  (${r.cumulativeKeys})`));
