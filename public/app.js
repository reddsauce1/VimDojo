// VimDojo — scoring, rendering, input wiring, account sync, leaderboard, boot. Loaded as a classic script (not a module): top-level const/let
// share one global lexical scope across levels.js -> engine.js -> app.js, so load
// order in index.html is load-bearing.
'use strict';
/* ============================== SCORING / FLOW ============================== */
function starsFor(keys, par){
  if(keys <= par) return 3;
  if(keys <= Math.ceil(par*1.5)) return 2;
  return 1;
}
function complete(){
  S.done = true;
  const lv = S.lv;
  const st = starsFor(S.keys, lv.par);
  const prev = store[lv.id] || {};
  store[lv.id] = { stars: Math.max(prev.stars||0, st), best: Math.min(prev.best||Infinity, S.keys) };
  saveStore();
  showOverlay(st);
  renderLevels(); renderTotal();
}
function showOverlay(st){
  const lv = S.lv;
  document.getElementById('ostars').innerHTML =
    '★'.repeat(st) + '<span class="off">'+'★'.repeat(3-st)+'</span>';
  let m = st===3 ? 'Under par. The sensei bows.' :
          st===2 ? 'Passed. Now golf it.' :
                   'Cleared — but heavy-handed. Replay for the stars.';
  document.getElementById('omsg').textContent = m;
  const best = store[lv.id].best;
  document.getElementById('odetail').innerHTML =
    'keystrokes <b>'+S.keys+'</b> · par <b>'+lv.par+'</b> · best <b>'+best+'</b>';
  document.getElementById('btnnext').style.display = (S.idx < LEVELS.length-1) ? '' : 'none';
  document.getElementById('overlay').classList.add('show');
}
function hideOverlay(){ document.getElementById('overlay').classList.remove('show'); }
function nextLevel(){ if(S.idx < LEVELS.length-1 && unlocked(S.idx+1)) loadLevel(S.idx+1); else hideOverlay(); }
function stars(id){ return (store[id] && store[id].stars) || 0; }
/* Every stage is open. The progression gate below is kept rather than deleted because it
   is the only record of what the intended ordering was — a belt used to open once the third
   stage of the previous belt was starred. Drop the early return to restore it. */
const GATE_PROGRESSION = false;
function unlocked(i){
  if(!GATE_PROGRESSION) return true;
  const lv = LEVELS[i];
  if(lv.type==='free') return true;
  if(stars(lv.id)) return true;
  if(lv.si > 0) return !!stars(LEVELS[i-1].id);
  if(lv.gi === 0) return true;
  const prev = GROUPS[lv.gi-1].stages;
  return !!stars(prev[Math.min(2, prev.length-1)].id);
}

/* ============================== RENDER ============================== */
const esc = s => s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
function inSel(r,c){
  if(!S.anchor) return false;
  if(S.mode==='vline'){
    const a=Math.min(S.anchor.r,S.r), b=Math.max(S.anchor.r,S.r);
    return r>=a && r<=b;
  }
  if(S.mode!=='visual') return false;
  let sr=S.anchor.r, sc=S.anchor.c, er=S.r, ec=S.c;
  if(er<sr || (er===sr && ec<sc)){ [sr,er]=[er,sr]; [sc,ec]=[ec,sc]; }
  if(r<sr || r>er) return false;
  if(sr===er) return c>=sc && c<=ec;
  if(r===sr) return c>=sc;
  if(r===er) return c<=ec;
  return true;
}
function render(){
  const lv = S.lv;
  const isMove = lv.type==='move';
  let html = '';
  const shown = Math.max(nlines(), 12);
  for(let r=0; r<shown; r++){
    if(r >= nlines()){ html += '<div class="row tilde"><span class="ln">~</span><span class="txt"></span></div>'; continue; }
    const line = S.lines[r];
    const trailFrom = line.length - (line.match(/\s*$/)[0].length);
    let spans = '';
    let upto = Math.max(line.length, (r===S.r ? S.c+1 : 0));
    // A pending target may sit past the end of its line -- notably at column 0 of an EMPTY
    // line, which is exactly where } and { land. Without extending the drawn range those
    // targets render as nothing at all, so a paragraph drill would be invisible.
    if(S.lv.type==='move' && !S.done && S.lv.targets)
      for(let t=S.tIdx; t<S.lv.targets.length; t++)
        if(S.lv.targets[t][0]===r) upto = Math.max(upto, S.lv.targets[t][1]+1);
    for(let c=0; c<Math.max(1,upto); c++){
      const raw = c<line.length ? line[c] : ' ';
      let clsn = 'ch';
      if(r===S.r && c===S.c) clsn += (S.mode==='insert') ? ' icur' : ' cur';
      else if(inSel(r,c)) clsn += ' sel';
      else if(isMove && !S.done && lv.targets){
        for(let t=S.tIdx; t<lv.targets.length; t++){
          if(lv.targets[t][0]===r && lv.targets[t][1]===c){ clsn += (t===S.tIdx?' tgt':' tgtd'); break; }
        }
      }
      if(lv.type==='transform' && c>=trailFrom && c<line.length && raw===' '){
        spans += '<span class="'+clsn+' trail">·</span>'; continue;
      }
      spans += '<span class="'+clsn+'">'+esc(raw)+'</span>';
      if(c>=line.length && c>S.c) break;
    }
    if(line.length===0 && !(r===S.r)) spans = '<span class="ch"> </span>';
    html += '<div class="row"><span class="ln">'+String(r+1).padStart(3,' ')+'</span><span class="txt">'+spans+'</span></div>';
  }
  document.getElementById('buffer').innerHTML = html;

  const mb = document.getElementById('modebadge');
  const mname = {normal:'NORMAL', insert:'INSERT', replace:'REPLACE', visual:'VISUAL', vline:'V-LINE', search:'SEARCH'}[S.mode];
  mb.textContent = mname; mb.className = 'm-'+S.mode;
  document.getElementById('fname').textContent =
    (lv.id==='sandbox' ? 'sandbox.js' : lv.id+'-'+lv.title.toLowerCase().replace(/[^a-z0-9]+/g,'-')+'.txt');
  let pend = (S.regPend ? '"'+S.regPend : (S.regWait ? '"' : '')) + S.count + (S.op||'') + S.opCount + (S.gPend?'g':'') + (S.tobj||'') + (S.pendingChar||'');
  document.getElementById('pending').textContent = pend;
  const over = lv.par && S.keys > lv.par;
  document.getElementById('scorepos').innerHTML = lv.type==='free'
    ? S.keys+' keys'
    : '<span'+(over?' class="over"':'')+'>'+S.keys+'</span>/'+lv.par+' keys';

  const cm = document.getElementById('cmdline');
  if(S.mode==='search') cm.textContent = '/'+S.searchBuf+'▏';
  else if(S.msg) cm.innerHTML = S.msgErr ? '<span class="err">'+esc(S.msg)+'</span>' : esc(S.msg);
  else cm.textContent = '';

  document.getElementById('keylog').innerHTML =
    S.keyLog.map(k=>'<span>'+esc(k.replace('<Esc>','⎋').replace('<CR>','⏎').replace('<BS>','⌫').replace('<C-r>','^r').replace(' ','␣'))+'</span>').join('');

  if(lv.type==='transform' && lv.target){
    let th = '';
    for(let i=0;i<lv.target.length;i++){
      const same = S.lines[i]===lv.target[i];
      th += '<div class="trow '+(same?'same':'diff')+'">'+esc(lv.target[i]||' ')+'</div>';
    }
    if(nlines() > lv.target.length) th += '<div class="trow diff">('+(nlines()-lv.target.length)+' extra line'+(nlines()-lv.target.length>1?'s':'')+' in your buffer)</div>';
    document.getElementById('targetbody').innerHTML = th;
  } else if(lv.type==='move'){
    document.getElementById('targetbody').innerHTML =
      '<div id="moveprog">targets hit: <b>'+S.tIdx+'</b> / '+(lv.targets?lv.targets.length:0)+'</div>';
  } else {
    document.getElementById('targetbody').innerHTML = '<div class="serifnote">Free play — no target.</div>';
  }
}
function renderSide(){
  const lv = S.lv;
  const stageline = lv.type==='free' ? '' :
    '<div class="stageline">BELT '+String(lv.gi+1).padStart(2,'0')+' &middot; STAGE '+(lv.si+1)+'/'+GROUPS[lv.gi].stages.length+' &middot; '+STAGENAMES[lv.si].toUpperCase()+'</div>';
  const req = lv.requires && lv.requires.length
    ? '<div class="reqline">Must use: ' + lv.requires.map(k=>'<kbd>'+esc(k)+'</kbd>').join(' ') + '</div>'
    : '';
  document.getElementById('objective').innerHTML = stageline + lv.desc + req;
  document.getElementById('keylist').innerHTML =
    lv.keys.map(([k,d])=>'<div class="keyrow"><kbd>'+esc(k)+'</kbd><span class="kd">'+esc(d)+'</span></div>').join('');
  document.getElementById('hinttext').textContent = lv.hint;
  document.getElementById('soltext').textContent = (lv.sol && lv.sol.length) ? lv.sol.join('   \u00b7   ') : 'Free play.';
  renderBetter(lv);
  document.getElementById('hintbox').open = false;
  document.getElementById('solbox').open = false;
  document.getElementById('betterbox').open = false;
}
/* Par is the best line using what this belt teaches. These are the lines that beat it by
   reaching outside the lesson \u2014 shown so the ceiling is visible, not so it is the target. */
function renderBetter(lv){
  const box = document.getElementById('betterbox');
  const sol = SOLUTIONS[lv.id];
  if(!sol){ box.style.display = 'none'; return; }
  box.style.display = '';
  const rows = [];
  if(sol.cum) rows.push(['with everything taught so far', sol.cum.par, sol.cum.keys]);
  if(sol.exp) rows.push(['with all of vim', sol.exp.par, sol.exp.keys]);
  document.getElementById('bettertext').innerHTML = rows.map(([label, par, keys]) =>
    '<div style="margin-bottom:6px"><span style="color:var(--muted)">'+esc(label)+'</span><br>'+
    '<b>'+par+'</b> keys &middot; '+esc(keys)+'</div>').join('');
}
function renderLevels(){
  const list = document.getElementById('levellist');
  let out = '';
  GROUPS.forEach((g, gi) => {
    const stages = g.stages;
    const free = stages[0].type === 'free';
    const gUn = unlocked(FLATIDX[gi][0]);
    const active = S && S.lv.gi === gi;
    const num = free ? '~' : String(gi+1).padStart(2,'0');
    const pips = free ? '<span class="st">&#8734;</span>' :
      '<span class="pips">' + stages.map(s => '<i class="pip s'+Math.min(3,stars(s.id))+'"></i>').join('') + '</span>';
    out += '<button class="lvl grp'+(active?' cur':'')+(gUn?'':' locked')+'" data-g="'+gi+'" '+(gUn?'':'disabled')+'>'+
      '<span class="num">'+num+'</span><span class="ttl">'+g.title+'</span>'+(gUn?pips:'<span class="st">&#8943;</span>')+'</button>';
    if(active && !free){
      stages.forEach((s, si) => {
        const idx = FLATIDX[gi][si];
        const un = unlocked(idx);
        const st = stars(s.id);
        out += '<button class="stg'+(S.idx===idx?' cur':'')+(un?'':' locked')+'" data-i="'+idx+'" '+(un?'':'disabled')+'>'+
          '<span class="num">'+(si+1)+'</span><span>'+STAGENAMES[si]+'</span>'+
          '<span class="st">'+(un ? ('&#9733;'.repeat(st)+'<span class="off">'+'&#9733;'.repeat(3-st)+'</span>') : '&#8943;')+'</span></button>';
      });
    }
  });
  list.innerHTML = out;
  list.querySelectorAll('.grp').forEach(b => b.addEventListener('click', () => {
    const gi = +b.dataset.g;
    if(S && S.lv.gi === gi){ b.blur(); return; }
    let idx = FLATIDX[gi][0];
    for(const j of FLATIDX[gi]){ if(unlocked(j) && !stars(LEVELS[j].id)){ idx = j; break; } }
    if(unlocked(idx)) loadLevel(idx);
    b.blur();
  }));
  list.querySelectorAll('.stg').forEach(b => b.addEventListener('click', () => {
    const i = +b.dataset.i;
    if(unlocked(i)) loadLevel(i);
    b.blur();
  }));
  renderTotal();
}
function renderTotal(){
  let t=0, max=0;
  LEVELS.forEach(lv=>{ if(lv.type!=='free'){ max+=3; t += (store[lv.id]&&store[lv.id].stars)||0; } });
  document.getElementById('totalstars').innerHTML = '★ <b>'+t+'</b> / '+max;
}

/* ============================== INPUT WIRING ============================== */
function normKey(e){
  if(e.metaKey || e.altKey) return null;
  if(e.ctrlKey){ return e.key==='r' ? '<C-r>' : null; }
  const k = e.key;
  if(k==='Escape') return '<Esc>';
  if(k==='Enter') return '<CR>';
  if(k==='Backspace') return '<BS>';
  if(k.length===1) return k;
  return null;
}
window.addEventListener('keydown', e=>{
  const ae = document.activeElement;
  if(ae && (ae.tagName==='INPUT' || ae.tagName==='TEXTAREA')){
    if(e.key==='Escape'){ closeAuth(); closeBoard(); }
    return;
  }
  if(document.getElementById('authdlg').classList.contains('show')){
    if(e.key==='Escape') closeAuth();
    return;
  }
  const lbdlg = document.getElementById('lb');
  if(lbdlg.classList.contains('show')){
    if(e.key==='Escape'){ closeBoard(); e.preventDefault(); }
    return;
  }
  const cheat = document.getElementById('cheat');
  if(cheat.classList.contains('show')){
    if(e.key==='Escape' || e.key==='?'){ cheat.classList.remove('show'); e.preventDefault(); }
    return;
  }
  const ov = document.getElementById('overlay');
  if(ov.classList.contains('show')){
    if(e.key==='Enter'){ e.preventDefault(); nextLevel(); }
    if(e.key==='Escape'){ e.preventDefault(); loadLevel(S.idx); }
    return;
  }
  if(e.key.startsWith('Arrow')){
    e.preventDefault();
    toast('Arrow keys are for tourists — h j k l.', true);
    render();
    return;
  }
  if(e.key==='?' && S.mode!=='insert' && S.mode!=='search' && S.mode!=='replace'){
    e.preventDefault(); cheat.classList.add('show'); return;
  }
  const k = normKey(e);
  if(k===null) return;
  if(document.activeElement && document.activeElement.tagName==='BUTTON' && (k===' '||k==='<CR>')) document.activeElement.blur();
  e.preventDefault();
  handleKey(k);
});

document.getElementById('btnreset').addEventListener('click', function(){ loadLevel(S.idx); this.blur(); });
document.getElementById('btncheat').addEventListener('click', function(){ document.getElementById('cheat').classList.add('show'); this.blur(); });
document.getElementById('btncheatclose').addEventListener('click', function(){ document.getElementById('cheat').classList.remove('show'); this.blur(); });
document.getElementById('btnreplay').addEventListener('click', function(){ loadLevel(S.idx); this.blur(); });
document.getElementById('btnnext').addEventListener('click', function(){ nextLevel(); this.blur(); });

/* ============================== CHEATSHEET ==============================
   Built from each belt's `keys`, so a new belt appears here without a second edit. */
(function(){
  // A lone em dash is how bosses and the sandbox say "no new keys".
  const sections = GROUPS
    .map(g => [g.title, g.keys.filter(([k]) => k !== '\u2014')])
    .filter(([, rows]) => rows.length);
  sections.unshift(['Grammar', [
    ['d c y + motion','delete / change / yank a range'],['d c y + object','same, on a text object'],
    ['{n} + motion','repeat it n times'],
  ]]);
  // Supported by the engine but not taught by any belt.
  sections.push(['Also works', [
    ['T{c}','till char \u2190'],['i[ a[ i{ a{','inside / around [ ] and { }'],['( )','previous / next sentence'],['X','delete char before'],
    ['Y','yank line'],['J','join lines'],['~','flip case of char'],
  ]]);
  document.getElementById('cheatgrid').innerHTML = sections.map(([title,rows])=>
    '<section><div class="cg">'+esc(title.toUpperCase())+'</div>'+
    rows.map(([k,d])=>'<div class="keyrow"><kbd>'+esc(k)+'</kbd><span class="kd">'+esc(d)+'</span></div>').join('')+'</section>'
  ).join('');
  const beltCount = GROUPS.filter(g => g.stages[0].type !== 'free').length;
  const stageCount = LEVELS.filter(lv => lv.type !== 'free').length;
  document.getElementById('tagline').textContent =
    beltCount+' belts, '+stageCount+' stages \u2014 from :q! panic to keystroke golf';
})();

/* ============================== THEME ============================== */
document.getElementById('btntheme').addEventListener('click', function(){
  const root = document.documentElement;
  const system = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  const next = (root.dataset.theme || system) === 'light' ? 'dark' : 'light';
  root.dataset.theme = next;
  try{ localStorage.setItem('vimdojo-theme', next); }catch(e){ toast('theme not saved: browser storage is blocked', true); render(); }
  this.blur();
});

/* ============================== ACCOUNT SYNC ============================== */
let USER = null;
let syncTimer = null;
function api(path, method, body){
  return fetch('/api/'+path, {
    method: method || 'GET',
    credentials: 'same-origin',
    headers: {'Content-Type':'application/json'},
    body: body ? JSON.stringify(body) : undefined,
  }).then(r => r.json().then(j => Object.assign({httpOk: r.ok}, j)));
}
function pushProgress(){
  if(!USER) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => { api('progress','PUT',{progress:store}).catch(()=>{}); }, 800);
}
function mergeRemote(remote){
  for(const id in (remote || {})){
    const r = remote[id]; if(!r) continue;
    const l = store[id] || {};
    const m = { stars: Math.max(l.stars||0, r.stars||0), best: Math.min(l.best||Infinity, r.best||Infinity) };
    if(m.best === Infinity) delete m.best;
    store[id] = m;
  }
}
async function afterSignIn(name){
  USER = name;
  try{
    const pg = await api('progress');
    if(pg.httpOk){ mergeRemote(pg.progress); }
  }catch(e){}
  saveStore();
  renderAuth(); renderLevels(); renderTotal();
}
async function refreshAuth(){
  try{
    const me = await api('me');
    if(me.httpOk && me.user){ BOARD_PREF = me.leaderboard !== false; await afterSignIn(me.user); return; }
  }catch(e){}
  USER = null; renderAuth();
}
function openAuth(){
  document.getElementById('autherr').textContent = '';
  document.getElementById('authdlg').classList.add('show');
  document.getElementById('au').focus();
}
function closeAuth(){
  document.getElementById('authdlg').classList.remove('show');
  const ae = document.activeElement; if(ae && ae.blur) ae.blur();
}
async function doAuth(mode){
  const username = document.getElementById('au').value.trim();
  const password = document.getElementById('ap').value;
  const errEl = document.getElementById('autherr');
  if(!username || !password){ errEl.textContent = 'enter a username and password'; return; }
  let res;
  try{ res = await api(mode, 'POST', {username, password}); }
  catch(e){ errEl.textContent = 'network error — try again'; return; }
  if(!res.httpOk){ errEl.textContent = res.error || 'failed'; return; }
  document.getElementById('ap').value = '';
  closeAuth();
  await afterSignIn(res.user);
}
function renderAuth(){
  const box = document.getElementById('authbox');
  if(USER){
    box.innerHTML = '<span class="authuser">'+esc(USER)+'</span><button class="btn" id="btnlogout">sign out</button>';
    document.getElementById('btnlogout').addEventListener('click', async function(){
      try{ await api('logout','POST',{}); }catch(e){}
      USER = null; renderAuth(); this.blur();
    });
  } else {
    box.innerHTML = '<button class="btn" id="btnlogin">sign in</button>';
    document.getElementById('btnlogin').addEventListener('click', function(){ openAuth(); });
  }
}
document.getElementById('btndologin').addEventListener('click', () => doAuth('login'));
document.getElementById('btndoregister').addEventListener('click', () => doAuth('register'));
document.getElementById('btnauthclose').addEventListener('click', closeAuth);
document.getElementById('ap').addEventListener('keydown', e => { if(e.key==='Enter') doAuth('login'); });

/* ============================== LEADERBOARD ============================== */
let BOARD_PREF = true;
function fmtPar(n){ return n > 0 ? '+' + n : String(n); }
function fmtAgo(ts){
  if(!ts) return '';
  const s = Math.floor((Date.now() - ts) / 1000);
  if(s < 3600) return Math.max(1, Math.floor(s/60)) + 'm';
  if(s < 86400) return Math.floor(s/3600) + 'h';
  return Math.floor(s/86400) + 'd';
}
async function renderBoard(){
  const body = document.getElementById('lbbody');
  body.innerHTML = '<div id="lbmsg">loading&hellip;</div>';
  let res;
  try{ res = await api('leaderboard'); }
  catch(e){ body.innerHTML = '<div id="lbmsg">Network error &mdash; try again.</div>'; return; }
  if(!res.httpOk){
    body.innerHTML = '<div id="lbmsg">' +
      (res.error === 'not signed in' ? 'Sign in to see where you stand.' : esc(res.error || 'unavailable')) +
      '</div>';
    return;
  }
  if(!res.rows.length){
    body.innerHTML = '<div id="lbmsg">No scores yet. Clear a stage and the board is yours.</div>';
    return;
  }
  const body_ = res.rows.map((r, i) =>
    '<tr class="' + (r.name === res.me ? 'you' : '') + '">' +
      '<td class="rank">' + (i+1) + '</td>' +
      '<td>' + esc(r.name) + '</td>' +
      '<td class="num">' + r.stars + '</td>' +
      '<td class="num">' + r.done + '</td>' +
      '<td class="num">' + (r.rated ? fmtPar(r.overPar) : '&mdash;') + '</td>' +
      '<td class="num">' + fmtAgo(r.lastAt) + '</td>' +
    '</tr>').join('');
  let self = '';
  if(res.you) self = 'You are #' + res.you + ' of ' + res.total + '.';
  else if(BOARD_PREF) self = 'You have no scored stages yet.';
  else self = 'You are hidden from the board.';
  body.innerHTML =
    '<table id="lbtable"><thead><tr><th>#</th><th>player</th>' +
    '<th class="num">★</th><th class="num">stages</th>' +
    '<th class="num">&plusmn;par</th><th class="num">last</th></tr></thead>' +
    '<tbody>' + body_ + '</tbody></table>' +
    '<div id="lbself">' + self + '</div>';
}
function openBoard(){
  document.getElementById('lbshow').checked = BOARD_PREF;
  document.getElementById('lb').classList.add('show');
  renderBoard();
}
function closeBoard(){
  document.getElementById('lb').classList.remove('show');
  const ae = document.activeElement; if(ae && ae.blur) ae.blur();
}
async function setBoardPref(show){
  BOARD_PREF = show;
  try{
    const r = await api('prefs', 'PUT', {leaderboard: show});
    if(r.httpOk) BOARD_PREF = r.leaderboard;
  }catch(e){}
  document.getElementById('lbshow').checked = BOARD_PREF;
  renderBoard();
}
async function resetProgress(){
  if(!confirm('Erase every star and best score, here and on the server?\n\nThis cannot be undone.')) return;
  clearTimeout(syncTimer); // a pending push would otherwise re-upload what we just erased
  try{
    const r = await api('progress/reset', 'POST', {});
    if(!r.httpOk){ toast(r.error || 'reset failed', true); render(); return; }
  }catch(e){ toast('network error — nothing was reset', true); render(); return; }
  for(const k in store) delete store[k];
  saveStore();
  renderLevels(); renderTotal(); loadLevel(0);
  renderBoard();
}
document.getElementById('btnboard').addEventListener('click', function(){ openBoard(); this.blur(); });
document.getElementById('btnlbclose').addEventListener('click', closeBoard);
document.getElementById('btnlbreset').addEventListener('click', function(){ this.blur(); resetProgress(); });
document.getElementById('lbshow').addEventListener('change', function(){ setBoardPref(this.checked); });

/* ============================== BOOT ============================== */
let startIdx = 0;
for(let i=0;i<LEVELS.length;i++){
  if(LEVELS[i].type==='free') continue;
  if(unlocked(i) && !stars(LEVELS[i].id)){ startIdx = i; break; }
}
loadLevel(startIdx);
renderAuth();
refreshAuth();
