// VimDojo — the vim engine: state, motions, operators, text objects, key pipeline. Loaded as a classic script (not a module): top-level const/let
// share one global lexical scope across levels.js -> engine.js -> app.js, so load
// order in index.html is load-bearing.
'use strict';
/* ============================== STATE ============================== */
let store = {};
try{ store = JSON.parse(localStorage.getItem('vimdojo-v1')||'{}'); }catch(e){}
function saveStore(){ try{ localStorage.setItem('vimdojo-v1', JSON.stringify(store)); }catch(e){} pushProgress(); }

let S = null;

function freshState(idx, lv){
  return {
    idx, lv,
    lines: lv.start.slice(),
    r:0, c:0, goal:0,
    mode:'normal',
    count:'', opCount:'', op:null,
    pendingChar:null, tobj:null, gPend:false,
    anchor:null,
    regs:{'"':{text:'', line:false}}, regPend:null, regWait:false,
    undo:[], redo:[],
    keys:0, keyLog:[], commands:[],
    lastFind:null, search:'', searchBuf:'',
    tIdx:0, done:false, msg:'',
    recKeys:[], recMut:false, recSkip:false, lastChange:null, replaying:false,
    usedKeys:new Set(),
    macros:{}, macroReg:null, macroBuf:null, qWait:false, atWait:false, lastMacroReg:null,
    replayDepth:0, replayBudget:0,
  };
}
function loadLevel(idx){
  S = freshState(idx, LEVELS[idx]);
  hideOverlay();
  renderSide(); renderLevels(); render();
}

/* ============================== HELPERS ============================== */
const LN = r => S.lines[r].length;
const nlines = () => S.lines.length;
const chAt = (r,c) => S.lines[r][c] || '';
const isW = ch => /[A-Za-z0-9_]/.test(ch);
const cls = ch => (!ch || /\s/.test(ch)) ? 0 : (isW(ch) ? 1 : 2);
// A WORD (W/B/E) is delimited only by whitespace, so collapse word/punctuation into one class.
const clsBig = ch => (!ch || /\s/.test(ch)) ? 0 : 1;
function firstNB(r){ const m = S.lines[r].match(/\S/); return m ? m.index : 0; }
function clampC(){ S.c = Math.min(S.c, Math.max(0, LN(S.r)-1)); if(S.c<0) S.c=0; }
// One shift for >>/<<. The engine has no tabs and no shiftwidth setting, so this is a bare
// literal rather than something configurable; real vim with `set sw=4 expandtab` was used
// as the reference for what one shift should look like.
const SHIFT_WIDTH = 4;
function pushUndo(){
  S.undo.push({lines:S.lines.slice(), r:S.r, c:S.c});
  if(S.undo.length>200) S.undo.shift();
  S.redo = []; S.recMut = true;
}
function toast(m, err){ S.msg = m; S.msgErr = !!err; }
function effCount(){ return (parseInt(S.count||'1',10)) * (parseInt(S.opCount||'1',10)); }
function hasCount(){ return S.count !== '' || S.opCount !== ''; }
function clearCounts(){ S.count=''; S.opCount=''; }
function clearPend(){ S.op=null; S.tobj=null; S.gPend=false; S.regPend=null; S.regWait=false; clearCounts(); }
// Named registers a-z plus the unnamed register '"' (the default), all in one map. A
// register name selected via `"{letter}` applies to exactly the next yank/delete/put
// (cleared by clearPend, which every operator/put path already runs through). Reading an
// unwritten named register returns the same empty shape the unnamed register starts with,
// so put()'s "Nothing in register" guard fires unchanged.
//
// A named write ALSO sets the unnamed register, matching real vim: `"ayy` then plain `p`
// pastes what you just yanked. The reverse is not true — a plain `yy` leaves register a
// alone — so the relationship is deliberately asymmetric. Both directions measured against
// vim 9.1 with `vim -s`, and both are asserted in tools/test-semantics.js.
function regTarget(){ return S.regPend || '"'; }
function regRead(){ return S.regs[regTarget()] || {text:'', line:false}; }
function regWrite(text, line){
  const target = regTarget();
  S.regs[target] = {text, line};
  if(target !== '"') S.regs['"'] = {text, line};
}

/* ============================== MOTIONS ============================== */
function wordFwd(r,c,classify){
  classify = classify || cls;
  let k = classify(chAt(r,c));
  while(true){
    c++;
    if(c >= LN(r)){
      if(r >= nlines()-1) return {r, c: Math.max(0, LN(r)-1)};
      r++; c = 0; k = 0;
      if(LN(r)===0) return {r, c:0};
      if(classify(chAt(r,c)) !== 0) return {r, c};
      continue;
    }
    const q = classify(chAt(r,c));
    if(q === 0){ k = 0; continue; }
    if(k === 0 || q !== k) return {r, c};
  }
}
function wordBack(r,c,classify){
  classify = classify || cls;
  while(true){
    if(c === 0){
      if(r === 0) return {r:0, c:0};
      r--; c = LN(r);
      if(c === 0) return {r, c:0};
    }
    c--;
    if(classify(chAt(r,c)) === 0) continue;
    const k = classify(chAt(r,c));
    while(c > 0 && classify(chAt(r,c-1)) === k) c--;
    return {r, c};
  }
}
function wordEnd(r,c,classify){
  classify = classify || cls;
  while(true){
    c++;
    if(c >= LN(r)){
      if(r >= nlines()-1) return {r, c: Math.max(0, LN(r)-1)};
      r++; c = -1; continue;
    }
    if(classify(chAt(r,c)) === 0) continue;
    const k = classify(chAt(r,c));
    while(c < LN(r)-1 && classify(chAt(r,c+1)) === k) c++;
    return {r, c};
  }
}
// Paragraph boundaries are empty lines. With no further empty line in the buffer, real vim
// still has to land somewhere, so { and } clamp to the first/last line rather than failing.
function paraFwd(r){
  for(let i=r+1;i<nlines();i++) if(LN(i)===0) return i;
  return nlines()-1;
}
function paraBack(r){
  for(let i=r-1;i>=0;i--) if(LN(i)===0) return i;
  return 0;
}
// ip/ap paragraph-object extents. A paragraph is a maximal run of non-empty lines bounded
// by empty lines or the start/end of the buffer — the same boundary as paraFwd/paraBack
// above, but these return the run's own first/last row instead of the boundary row, since
// the object needs the paragraph's extent, not where { / } would land. ip/ap are linewise.
function paraLineStart(r){
  while(r>0 && LN(r-1)!==0) r--;
  return r;
}
function paraLineEnd(r){
  while(r<nlines()-1 && LN(r+1)!==0) r++;
  return r;
}
// A sentence ends at '.', '!' or '?' immediately followed by whitespace or end of line; the
// next sentence starts at the following non-blank character, scanning forward across line
// ends. An empty line is also a sentence start, at column 0 (mirrors the { / } paragraph
// rule above). Unlike real vim, a trailing ')]"'' after the terminator is not skipped over
// before checking for whitespace. With no further sentence, ) clamps to the last character
// of the last line and ( clamps to (0,0) — same clamp shape as { / }. The is/as text objects
// share this same terminator predicate (isSentTerm) rather than restating it.
function isSentTerm(line, c){
  if('.!?'.indexOf(line[c])<0) return false;
  const nextCh = c+1<line.length ? line[c+1] : null;
  return nextCh===null || /\s/.test(nextCh);
}
function sentStarts(){
  const starts = [{r:0, c:0}];
  let afterTerm = false;
  for(let r=0; r<nlines(); r++){
    const line = S.lines[r];
    if(line.length===0){
      if(r!==0) starts.push({r, c:0});
      afterTerm = false;
      continue;
    }
    for(let c=0;c<line.length;c++){
      if(afterTerm){
        if(!/\s/.test(line[c])){ starts.push({r,c}); afterTerm = false; }
        continue;
      }
      if(isSentTerm(line, c)) afterTerm = true;
    }
  }
  return starts;
}
function sentFwd(r,c){
  const starts = sentStarts();
  for(const s of starts) if(s.r>r || (s.r===r && s.c>c)) return s;
  return {r: nlines()-1, c: Math.max(0, LN(nlines()-1)-1)};
}
function sentBack(r,c){
  const starts = sentStarts();
  let last = {r:0, c:0};
  for(const s of starts){
    if(s.r<r || (s.r===r && s.c<c)) last = s;
    else break;
  }
  return last;
}
// is/as extent. Unlike sentBack (used by the ( motion, which must move off a start the
// cursor already sits on), the object anchors on the start the cursor is at-or-after, via
// <=, so is/as on a sentence's first character selects that sentence rather than the
// previous one. Returns null only when the buffer has no sentence start at all (never
// happens: sentStarts() always seeds {r:0,c:0}), kept for symmetry with the other objects.
function sentObjBounds(r,c){
  const starts = sentStarts();
  let cur = null, next = null;
  for(const s of starts){
    if(s.r<r || (s.r===r && s.c<=c)) cur = s;
    else if(next===null) next = s;
  }
  if(!cur) return null;
  const atBound = (rr,cc) => next && rr===next.r && cc>=next.c;

  // Inner end: first terminator at/after cur, before the bound; +1 makes it exclusive so
  // the terminator itself is included in is.
  let er=-1, ec=-1;
  scan:
  for(let rr=cur.r; rr<nlines(); rr++){
    const line = S.lines[rr];
    const c0 = rr===cur.r ? cur.c : 0;
    for(let cc=c0; cc<line.length; cc++){
      if(atBound(rr,cc)) break scan;
      if(isSentTerm(line,cc)){ er=rr; ec=cc+1; break scan; }
    }
    if(next && rr>=next.r) break;
  }

  if(er<0){
    // Bounded by an empty line or end-of-buffer instead of '.'/'!'/'?': fall back to the
    // last non-whitespace character before the bound.
    let rr = next ? next.r : nlines()-1;
    let cc = next ? next.c : LN(rr);
    let found = null;
    while(!found){
      cc--;
      const floor = rr===cur.r ? cur.c : 0;
      if(cc<floor){
        if(rr===cur.r){ found = {r:cur.r, c:cur.c}; break; }
        rr--; cc = LN(rr); continue;
      }
      if(!/\s/.test(S.lines[rr][cc])) found = {r:rr, c:cc+1};
    }
    er = found.r; ec = found.c;
  }

  // Outer end (as): extend over trailing whitespace on the inner end's own row only — as
  // never crosses a line break, the same shape as the dw-at-EOL rule elsewhere in the engine.
  let asEc = ec;
  while(asEc < LN(er) && /\s/.test(chAt(er, asEc))) asEc++;

  return {sr:cur.r, sc:cur.c, er, ec, asEc};
}
function findCh(type, ch){
  const line = S.lines[S.r];
  if(type==='f' || type==='t'){
    const from = type==='t' ? S.c+2 : S.c+1;
    const i = line.indexOf(ch, from);
    if(i < 0) return null;
    return type==='f' ? i : i-1;
  } else {
    const from = type==='T' ? S.c-2 : S.c-1;
    if(from < 0) return null;
    const i = line.lastIndexOf(ch, from);
    if(i < 0) return null;
    return type==='F' ? i : i+1;
  }
}
// The keyword-class run (letters, digits, underscore) touching the cursor. Unlike real vim,
// this does not seek forward on the line to the next keyword char — off the cursor is a no-op.
function wordUnderCursor(){
  const r = S.r, c = S.c;
  if(!isW(chAt(r,c))) return null;
  let s=c, e=c;
  while(s>0 && isW(chAt(r,s-1))) s--;
  while(e<LN(r)-1 && isW(chAt(r,e+1))) e++;
  return {word: S.lines[r].slice(s,e+1), start:s};
}
function matchPair(){
  // Seek: scan the current line only, from the cursor forward, for the first bracket.
  // (Percent's forward-jump-across-lines is a matching detail below, not part of the seek.)
  const line = S.lines[S.r];
  let c = -1;
  for(let i=S.c;i<line.length;i++){ if('()[]{}'.indexOf(line[i])>=0){ c=i; break; } }
  if(c<0) return null;
  const ch = line[c];
  const PAIRS = {
    '(':{open:'(', close:')', dir: 1}, ')':{open:'(', close:')', dir:-1},
    '[':{open:'[', close:']', dir: 1}, ']':{open:'[', close:']', dir:-1},
    '{':{open:'{', close:'}', dir: 1}, '}':{open:'{', close:'}', dir:-1},
  };
  const {open, close, dir} = PAIRS[ch];
  let depth=0, mr=-1, mc=-1, found=false;
  if(dir>0){
    for(let r=S.r; r<nlines() && !found; r++){
      for(let cc=(r===S.r ? c+1 : 0); cc<LN(r); cc++){
        const ch2 = chAt(r,cc);
        if(ch2===open) depth++;
        else if(ch2===close){ if(depth===0){ mr=r; mc=cc; found=true; break; } depth--; }
      }
    }
  } else {
    for(let r=S.r; r>=0 && !found; r--){
      for(let cc=(r===S.r ? c-1 : LN(r)-1); cc>=0; cc--){
        const ch2 = chAt(r,cc);
        if(ch2===close) depth++;
        else if(ch2===open){ if(depth===0){ mr=r; mc=cc; found=true; break; } depth--; }
      }
    }
  }
  if(!found) return null;
  return {r:mr, c:mc};
}
function findNext(dir){
  const q = S.search; if(!q) return null;
  const n = nlines();
  if(dir > 0){
    for(let i=0;i<=n;i++){
      const row = (S.r+i) % n;
      const from = (i===0) ? S.c+1 : 0;
      const idx = S.lines[row].indexOf(q, from);
      if(idx >= 0) return {r:row, c:idx};
    }
  } else {
    for(let i=0;i<=n;i++){
      const row = ((S.r-i) % n + n) % n;
      const upto = (i===0) ? S.c-1 : LN(row);
      if(upto < 0) continue;
      const idx = S.lines[row].lastIndexOf(q, upto);
      if(idx >= 0) return {r:row, c:idx};
    }
  }
  return null;
}

/* ============================== OPERATORS ============================== */
function getText(sr,sc,er,ec){
  if(sr===er) return S.lines[sr].slice(sc,ec);
  const parts = [S.lines[sr].slice(sc)];
  for(let i=sr+1;i<er;i++) parts.push(S.lines[i]);
  parts.push(S.lines[er].slice(0,ec));
  return parts.join('\n');
}
function delRange(sr,sc,er,ec){
  if(sr===er){ S.lines[sr] = S.lines[sr].slice(0,sc) + S.lines[sr].slice(ec); }
  else { S.lines.splice(sr, er-sr+1, S.lines[sr].slice(0,sc) + S.lines[er].slice(ec)); }
}
// gU/gu/g~ are case operators, not deletions — they share the pending-operator path with
// d/c/y (opChar/opLines dispatch on S.op) but rewrite text in place instead of yanking or
// removing it. Real vim leaves the unnamed register untouched and stays in normal mode for
// all three, so every branch below returns before the register write and before enterInsert().
// toggleCase is the same per-character flip the standalone `~` command uses (see case '~'
// below); g~ shares it so both commands invert case identically, non-letters untouched.
function toggleCase(text){ return [...text].map(ch => ch===ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()).join(''); }
function isCaseOp(op){ return op==='gU' || op==='gu' || op==='g~'; }
function applyCase(text, op){ return op==='gU' ? text.toUpperCase() : op==='gu' ? text.toLowerCase() : toggleCase(text); }
// >>/<< are indent operators, not deletions — like gU/gu/g~ they share the pending-operator
// slot with d/c/y (opChar routes straight to opLines, since indent is always linewise) but
// rewrite text in place. They never write the unnamed register and never enter insert mode.
function isIndentOp(op){ return op==='>' || op==='<'; }
function shiftLine(text, op){
  if(op==='>') return text==='' ? text : ' '.repeat(SHIFT_WIDTH) + text;
  const m = text.match(new RegExp('^ {1,'+SHIFT_WIDTH+'}'));
  return m ? text.slice(m[0].length) : text;
}
function opChar(op, sr,sc, er,ec){  // ec exclusive
  if(isIndentOp(op)){ opLines(op, sr, er); return; }  // >/< are always linewise, regardless of the motion/text object that reached here
  ec = Math.min(ec, LN(er));
  const text = getText(sr,sc,er,ec);
  if(isCaseOp(op)){
    if(text==='') return;
    pushUndo();
    if(sr===er){
      S.lines[sr] = S.lines[sr].slice(0,sc) + applyCase(S.lines[sr].slice(sc,ec), op) + S.lines[sr].slice(ec);
    } else {
      S.lines[sr] = S.lines[sr].slice(0,sc) + applyCase(S.lines[sr].slice(sc), op);
      for(let i=sr+1;i<er;i++) S.lines[i] = applyCase(S.lines[i], op);
      S.lines[er] = applyCase(S.lines[er].slice(0,ec), op) + S.lines[er].slice(ec);
    }
    S.r=sr; S.c=sc; clampC(); S.goal=S.c;
    return;
  }
  if(text==='' && op!=='c') return;
  regWrite(text, false);
  if(op==='y'){ S.r=sr; S.c=sc; S.goal=S.c; clampC(); return; }
  pushUndo();
  delRange(sr,sc,er,ec);
  S.r=sr; S.c=sc;
  if(op==='c'){ enterInsert(); } else { clampC(); S.goal=S.c; }
}
function opLines(op, a, b){
  a = Math.max(0, a); b = Math.min(b, nlines()-1);
  if(isCaseOp(op)){
    pushUndo();
    for(let i=a;i<=b;i++) S.lines[i] = applyCase(S.lines[i], op);
    S.r=a; S.c=firstNB(S.r); S.goal=S.c;
    return;
  }
  if(isIndentOp(op)){
    const shifted = [];
    let changed = false;
    for(let i=a;i<=b;i++){
      const s = shiftLine(S.lines[i], op);
      if(s !== S.lines[i]) changed = true;
      shifted.push(s);
    }
    if(changed){
      pushUndo();
      for(let i=a;i<=b;i++) S.lines[i] = shifted[i-a];
    }
    S.r=a; S.c=firstNB(S.r); S.goal=S.c;
    return;
  }
  const chunk = S.lines.slice(a, b+1);
  regWrite(chunk.join('\n'), true);
  if(op==='y'){ S.r=a; clampC(); S.goal=S.c; return; }
  pushUndo();
  S.lines.splice(a, b-a+1);
  if(op==='c'){ S.lines.splice(a,0,''); S.r=a; S.c=0; enterInsert(); }
  else {
    if(S.lines.length===0) S.lines=[''];
    S.r = Math.min(a, nlines()-1); S.c = firstNB(S.r); S.goal=S.c;
  }
}
function put(after){
  const src = regRead();
  if(src.text==='' && !src.line){ toast('Nothing in register'); return; }
  if(S.regPend) S.usedKeys.add('"'+S.regPend+'p');  // for `requires`; P counts as well
  pushUndo();
  if(src.line){
    const ls = src.text.split('\n');
    const at = after ? S.r+1 : S.r;
    S.lines.splice(at, 0, ...ls);
    S.r = at; S.c = firstNB(at); S.goal=S.c;
  } else {
    const at = after ? Math.min(S.c+1, LN(S.r)) : S.c;
    const parts = src.text.split('\n');
    if(parts.length===1){
      S.lines[S.r] = S.lines[S.r].slice(0,at) + parts[0] + S.lines[S.r].slice(at);
      S.c = Math.max(at, at + parts[0].length - 1); S.goal=S.c;
    } else {
      const tail = S.lines[S.r].slice(at);
      S.lines[S.r] = S.lines[S.r].slice(0,at) + parts[0];
      const rest = parts.slice(1);
      rest[rest.length-1] += tail;
      S.lines.splice(S.r+1, 0, ...rest);
      S.c = at; S.goal=S.c;
    }
  }
}
function enterInsert(){ S.mode = 'insert'; }
function enterReplace(){ S.mode = 'replace'; }

/* ============================== TEXT OBJECTS ============================== */
// Returns the charwise shape {sr,sc,er,ec} (ec exclusive) for every object except 'p',
// which is linewise and returns {line:true, sr, er} (inclusive row range, no columns) —
// callers must check rng.line and route linewise ranges through opLines, not opChar.
function textObj(kind, obj){
  if(obj==='w' || obj==='W'){
    const r=S.r; let c=S.c;
    if(LN(r)===0) return null;
    const classify = obj==='W' ? clsBig : cls;
    const k = classify(chAt(r,c));
    let s=c, e=c;
    while(s>0 && classify(chAt(r,s-1))===k) s--;
    while(e<LN(r)-1 && classify(chAt(r,e+1))===k) e++;
    if(kind==='a'){
      let e2=e; while(e2<LN(r)-1 && /\s/.test(chAt(r,e2+1))) e2++;
      if(e2>e) e=e2;
      else { while(s>0 && /\s/.test(chAt(r,s-1))) s--; }
    }
    return {sr:r, sc:s, er:r, ec:e+1};
  }
  if(obj==='"' || obj==="'" || obj==='`'){
    const line = S.lines[S.r];
    const idx = [];
    for(let i=0;i<line.length;i++) if(line[i]===obj) idx.push(i);
    for(let i=0;i+1<idx.length;i+=2){
      if(S.c <= idx[i+1]){
        if(kind==='i') return {sr:S.r, sc:idx[i]+1, er:S.r, ec:idx[i+1]};
        let e = idx[i+1]+1;
        if(obj==='`'){ while(e<LN(S.r) && /\s/.test(chAt(S.r,e))) e++; }
        return {sr:S.r, sc:idx[i], er:S.r, ec:e};
      }
    }
    return null;
  }
  if(obj==='p'){
    if(LN(S.r)!==0){
      let start = paraLineStart(S.r), end = paraLineEnd(S.r);
      if(kind==='a'){
        // ap takes the whole run of separating blank lines, not just one, so a paragraph
        // split by a multi-blank gap deletes cleanly instead of leaving blanks behind.
        const end0 = end;
        while(end+1 < nlines() && LN(end+1)===0) end++;
        if(end===end0){
          while(start>0 && LN(start-1)===0) start--;
        }
      }
      return {line:true, sr:start, er:end};
    }
    let start = S.r, end = S.r;
    while(start>0 && LN(start-1)===0) start--;
    while(end<nlines()-1 && LN(end+1)===0) end++;
    if(kind==='i') return {line:true, sr:start, er:end};
    if(end+1 < nlines()) return {line:true, sr:start, er:paraLineEnd(end+1)};
    if(start>0) return {line:true, sr:paraLineStart(start-1), er:end};
    return {line:true, sr:start, er:end};
  }
  if(obj==='s'){
    const bounds = sentObjBounds(S.r, S.c);
    if(!bounds) return null;
    const ec = kind==='a' ? bounds.asEc : bounds.ec;
    return {sr:bounds.sr, sc:bounds.sc, er:bounds.er, ec};
  }
  if(obj==='t'){
    // Tags can span lines, so pairing works on a flattened offset space rather than
    // per-line — offsetOf/posOf convert between (row,col) and that space, local to this
    // call (no module-level state). Pairing walks an explicit stack instead of matching
    // each close to the nearest unmatched open of any name, so an inner <b> nested inside
    // an outer <b> is popped first and never mistaken for the outer's own closing tag.
    const lineStarts = [0];
    for(let r=0; r<nlines(); r++) lineStarts.push(lineStarts[r] + LN(r) + 1);
    const text = S.lines.join('\n');
    const offsetOf = (r,c) => lineStarts[r] + c;
    const posOf = off => {
      off = Math.max(0, Math.min(off, text.length));
      let r = 0;
      while(r+1 < nlines() && lineStarts[r+1] <= off) r++;
      return {r, c: off - lineStarts[r]};
    };
    const cur = offsetOf(S.r, S.c);
    const tagRe = /<(\/?)([A-Za-z][-A-Za-z0-9_:.]*)[^>]*?(\/?)>/g;
    const stack = [];
    const pairs = [];
    let m;
    while((m = tagRe.exec(text))){
      if(m[3]==='/') continue;  // self-closing <x/> never opens or closes anything
      if(m[1]==='/'){
        let i = stack.length-1;
        while(i>=0 && stack[i].name !== m[2]) i--;
        if(i<0) continue;  // stray close with no matching opener: ignore, don't poison the stack
        const open = stack[i];
        stack.length = i;  // drop this opener and any unclosed ones nested above it
        pairs.push({openStart:open.start, openEnd:open.end, closeStart:m.index, closeEnd:m.index+m[0].length});
      } else {
        stack.push({name:m[2], start:m.index, end:m.index+m[0].length});
      }
    }
    let best = null;
    for(const p of pairs){
      if(p.openStart<=cur && cur<p.closeEnd && (!best || p.openStart>best.openStart)) best = p;
    }
    if(!best) return null;
    const a = posOf(kind==='i' ? best.openEnd : best.openStart);
    const b = posOf(kind==='i' ? best.closeStart : best.closeEnd);
    return {sr:a.r, sc:a.c, er:b.r, ec:b.c};
  }
  const P = {'(':'()',')':'()','b':'()','{':'{}','}':'{}','B':'{}','[':'[]',']':'[]','<':'<>','>':'<>'};
  if(P[obj]){
    const O = P[obj][0], C = P[obj][1];
    let depth=0, or_=-1, oc=-1, found=false;
    for(let r=S.r; r>=0 && !found; r--){
      for(let c=(r===S.r ? S.c : LN(r)-1); c>=0; c--){
        const ch = chAt(r,c);
        if(ch===C && !(r===S.r && c===S.c)) depth++;
        else if(ch===O){ if(depth===0){ or_=r; oc=c; found=true; break; } depth--; }
      }
    }
    if(!found) return null;
    depth=0; let cr=-1, cc=-1; found=false;
    for(let r=or_; r<nlines() && !found; r++){
      for(let c=(r===or_ ? oc+1 : 0); c<LN(r); c++){
        const ch = chAt(r,c);
        if(ch===O) depth++;
        else if(ch===C){ if(depth===0){ cr=r; cc=c; found=true; break; } depth--; }
      }
    }
    if(!found) return null;
    if(kind==='a') return {sr:or_, sc:oc, er:cr, ec:cc+1};
    return {sr:or_, sc:oc+1, er:cr, ec:cc};
  }
  return null;
}

/* ============================== MOTION DISPATCH ============================== */
function applyMotion(m, motionKey){
  if(S.op){
    const op = S.op;
    if(m.kind==='line'){
      opLines(op, Math.min(S.r,m.r), Math.max(S.r,m.r));
    } else {
      let sr=S.r, sc=S.c, er=m.r, ec=m.c;
      if(er<sr || (er===sr && ec<sc)){ [sr,er]=[er,sr]; [sc,ec]=[ec,sc]; }
      if(m.kind==='in') ec++;
      if((motionKey==='w' || motionKey==='W') && er>sr){ er=sr; ec=LN(sr); }
      opChar(op, sr,sc, er,ec);
    }
    clearPend();
    return;
  }
  if(m.kind==='line'){
    S.r = m.r;
    if(m.nb){ S.c = firstNB(S.r); S.goal = S.c; }
    else if(S.goal===Infinity){ S.c = Math.max(0, LN(S.r)-1); }
    else { S.c = Math.min(S.goal, Math.max(0, LN(S.r)-1)); }
  } else {
    S.r = m.r; S.c = m.c; clampC();
    S.goal = m.goalEnd ? Infinity : S.c;
  }
  clearCounts();
}
function motionFind(type, ch){
  const col = findCh(type, ch);
  if(col === null){ toast('Not found: '+ch, true); clearPend(); return; }
  const kind = (type==='f'||type==='t') ? 'in' : 'ex';
  applyMotion({r:S.r, c:col, kind}, type);
}
// * and # share S.search/findNext with /, which is plain substring matching (no regex), so
// unlike real vim's \<word\> anchoring, a match inside a longer word (e.g. "foo" in "foobar")
// counts too. The search is anchored at the start of the word under the cursor (not the raw
// cursor column) so a backward search from mid-word doesn't just re-find its own word.
function motionStar(dir){
  const w = wordUnderCursor();
  if(!w){ toast('No string under cursor', true); clearPend(); return; }
  S.search = w.word;
  const savedC = S.c;
  S.c = w.start;
  const m = findNext(dir);
  S.c = savedC;
  if(m) applyMotion({r:m.r, c:m.c, kind:'ex'}, dir>0 ? '*' : '#');
  else { toast('Pattern not found: '+S.search, true); clearPend(); }
}
function motion(k){
  const cnt = effCount();
  switch(k){
    case 'h': applyMotion({r:S.r, c:Math.max(0,S.c-cnt), kind:'ex'}, k); return true;
    case ' ':
    case 'l': applyMotion({r:S.r, c:Math.min(S.c+cnt, LN(S.r)), kind:'ex'}, 'l'); return true;
    case '0': applyMotion({r:S.r, c:0, kind:'ex'}, k); return true;
    case '^': applyMotion({r:S.r, c:firstNB(S.r), kind:'ex'}, k); return true;
    case '|': applyMotion({r:S.r, c:Math.min(cnt-1, Math.max(0,LN(S.r)-1)), kind:'ex'}, k); return true;
    case '$': applyMotion({r:S.r, c:Math.max(0,LN(S.r)-1), kind:'in', goalEnd:true}, k); return true;
    case 'w': {
      if(S.op==='c' && cls(chAt(S.r,S.c))!==0){  // cw acts like ce
        let p={r:S.r,c:S.c}; for(let i=0;i<cnt;i++) p=wordEnd(p.r,p.c);
        applyMotion({...p, kind:'in'}, 'e'); return true;
      }
      let p={r:S.r,c:S.c}; for(let i=0;i<cnt;i++) p=wordFwd(p.r,p.c);
      applyMotion({...p, kind:'ex'}, 'w'); return true;
    }
    case 'W': {
      if(S.op==='c' && clsBig(chAt(S.r,S.c))!==0){  // cW acts like cE, mirroring cw/ce
        let p={r:S.r,c:S.c}; for(let i=0;i<cnt;i++) p=wordEnd(p.r,p.c,clsBig);
        applyMotion({...p, kind:'in'}, 'E'); return true;
      }
      let p={r:S.r,c:S.c}; for(let i=0;i<cnt;i++) p=wordFwd(p.r,p.c,clsBig);
      applyMotion({...p, kind:'ex'}, 'W'); return true;
    }
    case 'b': { let p={r:S.r,c:S.c}; for(let i=0;i<cnt;i++) p=wordBack(p.r,p.c); applyMotion({...p, kind:'ex'}, k); return true; }
    case 'B': { let p={r:S.r,c:S.c}; for(let i=0;i<cnt;i++) p=wordBack(p.r,p.c,clsBig); applyMotion({...p, kind:'ex'}, k); return true; }
    case 'e': { let p={r:S.r,c:S.c}; for(let i=0;i<cnt;i++) p=wordEnd(p.r,p.c); applyMotion({...p, kind:'in'}, k); return true; }
    case 'E': { let p={r:S.r,c:S.c}; for(let i=0;i<cnt;i++) p=wordEnd(p.r,p.c,clsBig); applyMotion({...p, kind:'in'}, k); return true; }
    case '}': { let r=S.r; for(let i=0;i<cnt;i++) r=paraFwd(r); applyMotion({r, c:0, kind:'ex'}, k); return true; }
    case '{': { let r=S.r; for(let i=0;i<cnt;i++) r=paraBack(r); applyMotion({r, c:0, kind:'ex'}, k); return true; }
    case ')': { let p={r:S.r,c:S.c}; for(let i=0;i<cnt;i++) p=sentFwd(p.r,p.c); applyMotion({...p, kind:'ex'}, k); return true; }
    case '(': { let p={r:S.r,c:S.c}; for(let i=0;i<cnt;i++) p=sentBack(p.r,p.c); applyMotion({...p, kind:'ex'}, k); return true; }
    case 'j': applyMotion({r:Math.min(nlines()-1,S.r+cnt), kind:'line'}, k); return true;
    case 'k': applyMotion({r:Math.max(0,S.r-cnt), kind:'line'}, k); return true;
    case '_': applyMotion({r:Math.min(nlines()-1,Math.max(0,S.r+cnt-1)), kind:'line', nb:true}, k); return true;
    case '+': applyMotion({r:Math.min(nlines()-1,S.r+cnt), kind:'line', nb:true}, k); return true;
    case '-': applyMotion({r:Math.max(0,S.r-cnt), kind:'line', nb:true}, k); return true;
    case 'G': applyMotion({r: hasCount()? Math.min(nlines()-1,Math.max(0,cnt-1)) : nlines()-1, kind:'line', nb:true}, k); return true;
    case 'gg': applyMotion({r: hasCount()? Math.min(nlines()-1,Math.max(0,cnt-1)) : 0, kind:'line', nb:true}, k); return true;
    case 'f': case 'F': case 't': case 'T': S.pendingChar = k; return true;
    case ';': if(S.lastFind) motionFind(S.lastFind.type, S.lastFind.ch); else clearPend(); return true;
    case ',': if(S.lastFind){ const inv={f:'F',F:'f',t:'T',T:'t'}[S.lastFind.type]; motionFind(inv, S.lastFind.ch); } else clearPend(); return true;
    case 'n': case 'N': {
      if(!S.search){ toast('No previous search', true); clearPend(); return true; }
      const m = findNext(k==='n' ? 1 : -1);
      if(m) applyMotion({r:m.r, c:m.c, kind:'ex'}, k);
      else { toast('Pattern not found: '+S.search, true); clearPend(); }
      return true;
    }
    case '*': motionStar(1); return true;
    case '#': motionStar(-1); return true;
    case '%': {
      const m = matchPair();
      if(!m){ clearPend(); return true; }
      applyMotion({r:m.r, c:m.c, kind:'in'}, k);
      return true;
    }
  }
  return false;
}

/* ============================== MODE HANDLERS ============================== */
function normalKey(k){
  if(S.pendingChar){
    const p = S.pendingChar; S.pendingChar = null;
    if(k==='<Esc>' || k.length!==1){ clearPend(); return; }
    if(p==='r'){
      const n = Math.min(effCount(), LN(S.r)-S.c);
      if(n>0 && LN(S.r)>0){
        pushUndo();
        const l = S.lines[S.r];
        S.lines[S.r] = l.slice(0,S.c) + k.repeat(n) + l.slice(S.c+n);
        S.c += n-1; S.goal=S.c;
      }
      clearPend(); return;
    }
    S.lastFind = {type:p, ch:k};
    motionFind(p, k);
    return;
  }
  if(S.regWait){
    S.regWait = false;
    if(/^[a-z]$/.test(k)){ S.regPend = k; return; }
    clearPend(); return;
  }
  if(S.qWait){
    S.qWait = false;
    if(/^[a-z]$/.test(k)){ S.macroReg = k; S.macroBuf = []; toast('recording @'+k); return; }
    clearPend(); return;
  }
  if(S.atWait){
    S.atWait = false;
    const n = effCount();
    const reg = /^[a-z]$/.test(k) ? k : (k==='@' ? S.lastMacroReg : null);
    if(!reg){
      if(k==='@') toast('No previously played macro');
      clearPend(); return;
    }
    const macro = S.macros[reg];
    if(!macro || !macro.length){ toast('Nothing in register @'+reg); clearPend(); return; }
    S.lastMacroReg = reg;
    S.usedKeys.add('@'+reg);  // for `requires`: a playback that ran, whether by name or @@
    clearPend();
    replaySeq(macro.slice(), n);
    return;
  }
  if(S.tobj){
    const kind = S.tobj; S.tobj = null;
    const op = S.op; S.op = null;
    if(k.length===1 && op){
      const rng = textObj(kind, k);
      if(rng && rng.line) opLines(op, rng.sr, rng.er);
      else if(rng) opChar(op, rng.sr, rng.sc, rng.er, rng.ec);
      else toast('No matching text object: '+kind+k, true);
    }
    clearCounts(); return;
  }
  if(S.gPend){
    S.gPend = false;
    if(k==='g') motion('gg');
    else if((k==='U' || k==='u' || k==='~') && !S.op) S.op = 'g'+k;  // gU/gu/g~: operators, composing with every motion/text object
    else clearPend();
    return;
  }
  if(/[1-9]/.test(k) || (k==='0' && (S.op ? S.opCount!=='' : S.count!==''))){
    if(S.op) S.opCount += k; else S.count += k;
    return;
  }
  switch(k){
    case 'd': case 'c': case 'y':
      if(S.op===k){ const n=effCount(); opLines(k, S.r, S.r+n-1); clearPend(); return; }
      if(S.op){ clearPend(); return; }
      S.op = k; return;
    case '>': case '<':
      if(S.op===k){ const n=effCount(); opLines(k, S.r, S.r+n-1); clearPend(); return; }
      if(S.op){ clearPend(); return; }
      S.op = k; return;
    case 'D': if(LN(S.r)) opChar('d', S.r,S.c, S.r,LN(S.r)); clearPend(); return;
    case 'C': opChar('c', S.r,S.c, S.r,LN(S.r)); clearPend(); return;
    case 'Y': opLines('y', S.r, S.r+effCount()-1); clearPend(); return;
    case 'x': { const n=Math.min(effCount(), LN(S.r)-S.c); if(n>0) opChar('d', S.r,S.c, S.r,S.c+n); clearPend(); return; }
    case 'X': { const n=Math.min(effCount(), S.c); if(n>0) opChar('d', S.r,S.c-n, S.r,S.c); clearPend(); return; }
    case 'p': put(true); clearPend(); return;
    case 'P': put(false); clearPend(); return;
    case 'r': if(S.op){ clearPend(); return; } S.pendingChar='r'; return;
    case '~': {
      if(LN(S.r)){
        pushUndo();
        const n = Math.min(effCount(), LN(S.r)-S.c);
        const l = S.lines[S.r];
        const seg = toggleCase(l.slice(S.c,S.c+n));
        S.lines[S.r] = l.slice(0,S.c) + seg + l.slice(S.c+n);
        S.c = Math.min(S.c+n, Math.max(0,LN(S.r)-1)); S.goal=S.c;
      }
      clearPend(); return;
    }
    case 'J': {
      if(S.r < nlines()-1){
        pushUndo();
        const n = Math.max(2, effCount());
        for(let i=1; i<n && S.r<nlines()-1; i++){
          const cur = S.lines[S.r].replace(/\s+$/,'');
          const nxt = S.lines[S.r+1].replace(/^\s+/,'');
          S.c = cur.length; S.goal=S.c;
          S.lines[S.r] = cur + (cur && nxt ? ' ' : '') + nxt;
          S.lines.splice(S.r+1, 1);
        }
      }
      clearPend(); return;
    }
    case 'i': if(S.op){ S.tobj='i'; return; } pushUndo(); enterInsert(); clearCounts(); return;
    case 'a': if(S.op){ S.tobj='a'; return; } pushUndo(); if(LN(S.r)) S.c=Math.min(S.c+1, LN(S.r)); enterInsert(); clearCounts(); return;
    case 'I': pushUndo(); S.c=firstNB(S.r); enterInsert(); clearCounts(); return;
    case 'A': pushUndo(); S.c=LN(S.r); enterInsert(); clearCounts(); return;
    case 'o': pushUndo(); S.lines.splice(S.r+1,0,''); S.r++; S.c=0; enterInsert(); clearCounts(); return;
    case 'O': pushUndo(); S.lines.splice(S.r,0,''); S.c=0; enterInsert(); clearCounts(); return;
    case 'R': if(S.op){ clearPend(); return; } pushUndo(); enterReplace(); clearCounts(); return;
    case 'v': S.mode='visual'; S.anchor={r:S.r,c:S.c}; clearPend(); return;
    case 'V': S.mode='vline'; S.anchor={r:S.r,c:S.c}; clearPend(); return;
    case 'u': {
      const s = S.undo.pop();
      if(s){ S.redo.push({lines:S.lines.slice(),r:S.r,c:S.c}); S.lines=s.lines.slice(); S.r=s.r; S.c=s.c; clampC(); toast('1 change; before'); }
      else toast('Already at oldest change');
      clearPend(); return;
    }
    case '<C-r>': {
      const s = S.redo.pop();
      if(s){ S.undo.push({lines:S.lines.slice(),r:S.r,c:S.c}); S.lines=s.lines.slice(); S.r=s.r; S.c=s.c; clampC(); toast('1 change; after'); }
      else toast('Already at newest change');
      clearPend(); return;
    }
    case '/': if(S.op){ clearPend(); return; } S.mode='search'; S.searchBuf=''; clearPend(); return;
    case 'g': S.gPend = true; return;
    case '"': if(S.op){ clearPend(); return; } S.regWait = true; return;
    // q starts/stops macro recording; the stop key itself is intercepted earlier in
    // handleKey (before mode dispatch) whenever a recording is active, so this case only
    // ever fires to start one. An operator pending clears it, same shape as d>/d"/dR; if a
    // recording is somehow already active when this is reached, it is left alone rather than
    // starting a second one (macroReg is a single slot, not a stack).
    case 'q': if(S.op){ clearPend(); return; } if(!S.macroReg) S.qWait = true; return;
    case '@': if(S.op){ clearPend(); return; } S.atWait = true; return;
    case '<Esc>': clearPend(); toast(''); return;
    default:
      if(!motion(k)){ clearPend(); }
      return;
  }
}
function insertKey(k){
  if(k==='<Esc>'){ S.mode='normal'; if(S.c>0) S.c--; clampC(); S.goal=S.c; return; }
  if(k==='<CR>'){
    const l = S.lines[S.r];
    S.lines[S.r] = l.slice(0,S.c);
    S.lines.splice(S.r+1, 0, l.slice(S.c));
    S.r++; S.c=0; return;
  }
  if(k==='<BS>'){
    if(S.c>0){ S.lines[S.r] = S.lines[S.r].slice(0,S.c-1)+S.lines[S.r].slice(S.c); S.c--; }
    else if(S.r>0){
      const prev = S.lines[S.r-1];
      S.lines[S.r-1] = prev + S.lines[S.r];
      S.lines.splice(S.r,1); S.r--; S.c=prev.length;
    }
    return;
  }
  if(k.length===1){
    S.lines[S.r] = S.lines[S.r].slice(0,S.c) + k + S.lines[S.r].slice(S.c);
    S.c++;
  }
}
function replaceKey(k){
  if(k==='<Esc>'){ S.mode='normal'; if(S.c>0) S.c--; clampC(); S.goal=S.c; return; }
  if(k==='<BS>'){
    if(S.c>0){ S.c--; S.goal=S.c; }
    return;
  }
  if(k==='<CR>'){
    const l = S.lines[S.r];
    S.lines[S.r] = l.slice(0,S.c);
    S.lines.splice(S.r+1, 0, l.slice(S.c));
    S.r++; S.c=0; return;
  }
  if(k.length===1){
    const l = S.lines[S.r];
    S.lines[S.r] = l.slice(0,S.c) + k + l.slice(S.c+1);
    S.c++; S.goal=S.c;
  }
}
function searchKey(k){
  if(k==='<Esc>'){ S.mode='normal'; S.searchBuf=''; return; }
  if(k==='<CR>'){
    S.mode='normal';
    if(S.searchBuf) S.search = S.searchBuf;
    S.searchBuf='';
    if(S.search){
      const m = findNext(1);
      if(m){ S.r=m.r; S.c=m.c; S.goal=m.c; }
      else toast('Pattern not found: '+S.search, true);
    }
    return;
  }
  if(k==='<BS>'){ S.searchBuf = S.searchBuf.slice(0,-1); return; }
  if(k.length===1) S.searchBuf += k;
}
function exitVisual(){ S.mode='normal'; S.anchor=null; clearPend(); }
function visualKey(k){
  if(S.pendingChar){
    const p = S.pendingChar; S.pendingChar=null;
    if(k.length===1 && k!=='<Esc>'){ S.lastFind={type:p,ch:k}; const col=findCh(p,k); if(col!==null){ S.c=col; S.goal=col; } else toast('Not found: '+k, true); }
    return;
  }
  if(S.gPend){ S.gPend=false; if(k==='g') motion('gg'); return; }
  if(k==='<Esc>'){ exitVisual(); return; }
  if(/[1-9]/.test(k) || (k==='0' && S.count!=='')){ S.count+=k; return; }
  if(k==='v'){ if(S.mode==='visual') exitVisual(); else S.mode='visual'; return; }
  if(k==='V'){ if(S.mode==='vline') exitVisual(); else S.mode='vline'; return; }
  if(k==='o' && S.anchor){ const t={r:S.r,c:S.c}; S.r=S.anchor.r; S.c=S.anchor.c; S.anchor=t; return; }
  if(k==='d' || k==='x' || k==='c' || k==='y'){
    const line = S.mode==='vline';
    let sr=S.anchor.r, sc=S.anchor.c, er=S.r, ec=S.c;
    if(er<sr || (er===sr && ec<sc)){ [sr,er]=[er,sr]; [sc,ec]=[ec,sc]; }
    const op = (k==='x') ? 'd' : k;
    S.anchor = null;
    const wasC = (op==='c');
    if(line) opLines(op, sr, er);
    else opChar(op, sr, sc, er, ec+1);
    if(!wasC || S.mode!=='insert') S.mode='normal';
    clearCounts(); return;
  }
  motion(k);
}

/* ============================== KEY PIPELINE ============================== */
// Shared replay loop for `.` (S.lastChange) and `@{letter}`/`@@` (S.macros[reg]). Keys played
// back here run under S.replaying, so the record/count block below is skipped for every
// replayed key — @a therefore costs only the keystrokes actually typed to invoke it, not the
// length of the macro, matching how `.` already costs one keystroke regardless of what it
// repeats. A count (`{n}@a`) repeats the whole macro n times via the outer loop below, and
// still costs nothing extra per iteration for the same reason. replayDepth/replayBudget are an
// engine-only safety limit (no vim counterpart): a macro that invokes itself (directly or
// through another macro) would otherwise recurse or expand without bound, which the fuzzer's
// key pool can and does generate — and since the fuzzer can also type a digit before `@`,
// replayBudget is initialised once per top-level call and spans every iteration of the count
// loop, not just one, so `{n}@a` is bounded by the same MACRO_MAX_KEYS ceiling as a plain `@a`.
const MACRO_MAX_DEPTH = 10;
const MACRO_MAX_KEYS = 1000;
function replaySeq(seq, count){
  if(S.replayDepth >= MACRO_MAX_DEPTH){ toast('Macro nesting too deep', true); return; }
  const savedReplaying = S.replaying;
  S.replaying = true;
  S.replayDepth++;
  if(S.replayDepth === 1) S.replayBudget = MACRO_MAX_KEYS;
  outer:
  for(let i=0; i<(count||1); i++){
    if(S.done) break;
    if(S.replayBudget <= 0){ toast('Macro expansion limit reached', true); break; }
    for(const kk of seq){
      if(S.done) break outer;
      if(S.replayBudget <= 0){ toast('Macro expansion limit reached', true); break outer; }
      S.replayBudget--;
      handleKey(kk);
    }
  }
  S.replayDepth--;
  S.replaying = savedReplaying;
}
function handleKey(k){
  if(!S || S.done) return;
  if(!S.replaying){
    const idle = S.mode==='normal' && !S.op && S.count==='' && S.opCount==='' && !S.pendingChar && !S.tobj && !S.gPend && !S.regPend && !S.regWait && !S.qWait && !S.atWait;
    if(idle){
      if(S.recMut && !S.recSkip && S.recKeys.length) S.lastChange = S.recKeys.slice();
      S.recKeys = []; S.recMut = false; S.recSkip = false;
      S.commands.push([]);
    }
    S.commands[S.commands.length-1].push(k);  // the whole attempt, one entry per command
    S.recKeys.push(k);
    if(k==='u' || k==='<C-r>' || k==='.' || k==='q' || k==='@') S.recSkip = true;
    S.keys++;
    S.keyLog.push(k); if(S.keyLog.length>16) S.keyLog.shift();
    S.usedKeys.add(k);
    S.msg = '';

    // q/@ recording capture. This runs mode-agnostically (before mode dispatch) so insert-
    // and replace-mode keys land in the macro too. The stop `q` is only recognised in normal
    // mode with nothing else pending — same guard shape as the `.` branch below — so `q`
    // typed mid-insert (or with an operator pending) is not mistaken for the stop key; it is
    // recorded (or, for a pending operator, dispatched to normalKey's no-op-clearing case)
    // like any other key instead.
    if(S.macroReg !== null){
      const stopKey = k==='q' && S.mode==='normal' && !S.op && !S.pendingChar && !S.tobj && !S.gPend && !S.regPend && !S.regWait && !S.qWait && !S.atWait;
      if(stopKey){
        S.macros[S.macroReg] = S.macroBuf;
        S.macroReg = null; S.macroBuf = null;
        toast('recorded macro');
        postKey();
        return;
      }
      S.macroBuf.push(k);
    }
  }
  if(k==='.' && S.mode==='normal' && !S.op && !S.pendingChar && !S.tobj && !S.gPend && !S.regPend && !S.regWait && !S.qWait && !S.atWait && !S.replaying){
    if(S.lastChange) replaySeq(S.lastChange.slice());
    else toast('Nothing to repeat');
    postKey(); return;
  }
  switch(S.mode){
    case 'insert': insertKey(k); break;
    case 'replace': replaceKey(k); break;
    case 'search': searchKey(k); break;
    case 'visual': case 'vline': visualKey(k); break;
    default: normalKey(k);
  }
  if(!S.replaying) postKey();
}
function postKey(){
  const lv = S.lv;
  if(lv.type==='move' && S.lines.join('\n') !== lv.start.join('\n')){
    S.lines = lv.start.slice();
    S.mode='normal'; S.op=null; S.anchor=null;
    S.r = Math.min(S.r, nlines()-1); clampC();
    toast('Movement drill — this buffer is read-only. (u not needed; restored.)', true);
  }
  if(!S.done){
    if(lv.type==='move'){
      const t = lv.targets && lv.targets[S.tIdx];
      if(t && S.r===t[0] && S.c===t[1]){
        S.tIdx++;
        if(S.tIdx >= lv.targets.length) complete();
      }
    } else if(lv.type==='transform'){
      // Some stages teach a technique that par cannot force. Registers are the clear case:
      // pasted text lands back in the buffer, so the buffer is free storage and re-ordering
      // always beats a register on keystrokes (measured: 8 vs 10). `requires` makes the
      // technique a completion condition instead of pretending par enforces it.
      const met = !lv.requires || lv.requires.every(k => S.usedKeys.has(k));
      if(lv.target && met && S.lines.join('\n') === lv.target.join('\n')) complete();
    }
  }
  render();
}
