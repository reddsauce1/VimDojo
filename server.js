#!/usr/bin/env node
// VimDojo server — zero-dependency Node http server.
// Serves the game (public/index.html) and a small JSON API for accounts + progress sync.
// Auth: scrypt-hashed passwords, random session tokens in httpOnly cookies.
// Storage: single JSON file (DATA_DIR/store.json), written atomically.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '5010', 10);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
const USERNAME_RE = /^[A-Za-z0-9_-]{3,20}$/;
const MAX_BODY = 64 * 1024;
const MAX_PROGRESS_ENTRIES = 500;

/* ---------- store ---------- */
let db = { users: {}, progress: {}, sessions: {} };
try {
  db = Object.assign(db, JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')));
} catch (e) { /* first run */ }
fs.mkdirSync(DATA_DIR, { recursive: true });

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = STORE_PATH + '.tmp';
    fs.writeFile(tmp, JSON.stringify(db), err => {
      if (err) return console.error('save failed:', err.message);
      fs.rename(tmp, STORE_PATH, err2 => err2 && console.error('rename failed:', err2.message));
    });
  }, 250);
}

/* ---------- auth helpers ---------- */
function hashPassword(password, salt) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, (err, key) => err ? reject(err) : resolve(key)));
}
function newToken() { return crypto.randomBytes(32).toString('hex'); }

function purgeSessions() {
  const now = Date.now();
  for (const t in db.sessions) if (db.sessions[t].exp < now) delete db.sessions[t];
}
setInterval(() => { purgeSessions(); save(); }, 3600 * 1000).unref();

function sessionUser(req) {
  const cookies = req.headers.cookie || '';
  const m = cookies.match(/(?:^|;\s*)vimdojo_session=([a-f0-9]{64})/);
  if (!m) return null;
  const s = db.sessions[m[1]];
  if (!s || s.exp < Date.now()) return null;
  return s.user;
}
function setSession(res, req, user) {
  purgeSessions();
  const token = newToken();
  db.sessions[token] = { user, exp: Date.now() + SESSION_TTL_MS };
  save();
  const secure = (req.headers['x-forwarded-proto'] === 'https') ? '; Secure' : '';
  res.setHeader('Set-Cookie',
    `vimdojo_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`);
}
function clearSession(res, req) {
  const cookies = req.headers.cookie || '';
  const m = cookies.match(/(?:^|;\s*)vimdojo_session=([a-f0-9]{64})/);
  if (m) { delete db.sessions[m[1]]; save(); }
  res.setHeader('Set-Cookie', 'vimdojo_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
}

/* ---------- rate limiting (auth endpoints) ---------- */
const rl = new Map(); // ip -> {count, windowStart}
function rateLimited(req) {
  const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '?';
  const now = Date.now();
  let e = rl.get(ip);
  if (!e || now - e.windowStart > 15 * 60 * 1000) { e = { count: 0, windowStart: now }; rl.set(ip, e); }
  e.count++;
  if (rl.size > 10000) rl.clear();
  return e.count > 30;
}

/* ---------- par table ----------
   Par lives in the DERIVED blob baked into index.html by tools/gen-derived.js, which
   makes that the single source of truth. Reading it here (rather than emitting a second
   artifact) means the leaderboard can never rank against a stale par. Cached on mtime,
   same as sendIndex. */
let parById = null, parMtime = -1;
function pars() {
  const p = path.join(PUBLIC_DIR, 'levels.js');
  try {
    const mtime = fs.statSync(p).mtimeMs;
    if (parById && mtime === parMtime) return parById;
    const m = fs.readFileSync(p, 'utf8').match(/const DERIVED = (\{[\s\S]*?\});/);
    if (!m) throw new Error('no DERIVED block in levels.js');
    const derived = JSON.parse(m[1]);
    const table = {};
    for (const id in derived) if (Number.isInteger(derived[id].par)) table[id] = derived[id].par;
    parById = table;
    parMtime = mtime;
  } catch (e) {
    // Degrade rather than take the game down: the board loses its ±par column, nothing else.
    console.error('par table load failed:', e.message);
    if (!parById) parById = {};
  }
  return parById;
}

/* ---------- leaderboard ----------
   Ranked by stars desc, then strokes-over-par asc.

   Stars first is deliberate. Ranking on ±par alone lets someone who cleared a single
   stage at par (0 over) outrank someone who cleared all 80 at +5 — the emptier the
   account, the better the score. Stars can't be gamed that way: they only accumulate by
   clearing stages, and starsFor() already folds efficiency in (3 stars = at or under
   par). ±par then breaks ties once players saturate at 240.

   Under-par counts as negative on purpose: par is derived from the *authored* solution,
   so a genuinely shorter line is possible and should be rewarded. */
function leaderboard() {
  const table = pars();
  const rows = [];
  for (const key in db.users) {
    const u = db.users[key];
    if (u.board === false) continue;
    const pg = db.progress[key] || {};
    let stars = 0, done = 0, overPar = 0, rated = 0, lastAt = 0;
    for (const id in pg) {
      const e = pg[id];
      if (!e || !e.stars) continue;
      done++;
      stars += e.stars;
      if (Number.isInteger(table[id]) && Number.isInteger(e.best)) { overPar += e.best - table[id]; rated++; }
      if (e.ts > lastAt) lastAt = e.ts;
    }
    if (!done) continue; // no score yet — omit rather than pad the board with zeroes
    rows.push({ name: u.name, stars, done, overPar, rated, lastAt: lastAt || null });
  }
  rows.sort((a, b) => b.stars - a.stars || a.overPar - b.overPar || a.name.localeCompare(b.name));
  return rows;
}

/* ---------- progress validation/merge ---------- */
function mergeProgress(user, incoming) {
  const cur = db.progress[user] || {};
  if (incoming && typeof incoming === 'object') {
    let n = 0;
    for (const id of Object.keys(incoming)) {
      if (++n > MAX_PROGRESS_ENTRIES) break;
      if (typeof id !== 'string' || id.length > 24 || !/^[a-z0-9]+$/.test(id)) continue;
      const v = incoming[id];
      if (!v || typeof v !== 'object') continue;
      const stars = Number.isInteger(v.stars) ? Math.max(0, Math.min(3, v.stars)) : 0;
      const best = Number.isInteger(v.best) && v.best > 0 && v.best <= 1000000 ? v.best : null;
      const c = cur[id] || {};
      cur[id] = {
        stars: Math.max(c.stars || 0, stars),
        best: Math.min(c.best || Infinity, best || Infinity),
      };
      if (cur[id].best === Infinity) delete cur[id].best;
      // Stamp only when the record actually improves. Scores are client-asserted, so this
      // is the audit trail: 80 stages stamped within one second is not human play.
      if (cur[id].best !== undefined && cur[id].best !== c.best) cur[id].ts = Date.now();
      else if (c.ts) cur[id].ts = c.ts;
    }
  }
  db.progress[user] = cur;
  save();
  return cur;
}

/* ---------- http plumbing ---------- */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/* Static assets. An explicit allowlist rather than a path join against the request:
   the page is three scripts plus the HTML and nothing else, so there is no reason to
   let a URL select a file. Each is cached on mtime and re-read when it changes, so
   editing public/ is still live without a restart. */
const ASSETS = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/levels.js': ['levels.js', 'text/javascript; charset=utf-8'],
  '/engine.js': ['engine.js', 'text/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
};
const assetCache = new Map(); // name -> {buf, mtime}

/* Cache-busting for the three scripts.

   Cloudflare rewrites this server's `Cache-Control: no-cache` to `max-age=14400` on .js
   responses, so every visitor holds stale lessons for up to four hours after an update --
   which is how a fresh set of belts stayed invisible without a hard refresh. The page
   itself is served DYNAMIC and keeps its no-cache, so the fix is to make a changed script
   a changed URL: fresh HTML then points at a URL the edge has never seen (MISS) and the
   browser has no copy of. The 4h TTL still applies, but only to a URL whose content can no
   longer change. Needs no Cloudflare dashboard access. */
const VERSIONED = ['levels.js', 'engine.js', 'app.js'];
function assetMtime(name) {
  try { return Math.floor(fs.statSync(path.join(PUBLIC_DIR, name)).mtimeMs); } catch (e) { return 0; }
}
function versionedIndex(buf) {
  let html = buf.toString('utf8');
  for (const name of VERSIONED) {
    html = html.replace(`src="/${name}"`, `src="/${name}?v=${assetMtime(name).toString(36)}"`);
  }
  return Buffer.from(html, 'utf8');
}
function sendAsset(res, url) {
  const entry = ASSETS[url];
  if (!entry) return false;
  const [name, type] = entry;
  const p = path.join(PUBLIC_DIR, name);
  let hit;
  try {
    // The index's cache key folds in the scripts' mtimes: editing levels.js does not touch
    // index.html, but it must change the version stamped into its script tags.
    const mtime = name === 'index.html'
      ? fs.statSync(p).mtimeMs + ':' + VERSIONED.map(assetMtime).join(':')
      : fs.statSync(p).mtimeMs;
    hit = assetCache.get(name);
    if (!hit || hit.mtime !== mtime) {
      let buf = fs.readFileSync(p);
      if (name === 'index.html') buf = versionedIndex(buf);
      hit = { buf, mtime };
      assetCache.set(name, hit);
    }
  } catch (e) { res.writeHead(500); res.end(`${name} missing`); return true; }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': hit.buf.length,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(hit.buf);
  return true;
}

/* ---------- routes ---------- */
async function handleAPI(req, res, route) {
  if (route === 'POST /api/register' || route === 'POST /api/login') {
    if (rateLimited(req)) return sendJSON(res, 429, { error: 'too many attempts — try again later' });
    let body;
    try { body = JSON.parse(await readBody(req) || '{}'); } catch (e) { return sendJSON(res, 400, { error: 'bad request' }); }
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const key = username.toLowerCase();

    if (route === 'POST /api/register') {
      if (!USERNAME_RE.test(username)) return sendJSON(res, 400, { error: 'username: 3-20 chars, letters/digits/_/- only' });
      if (password.length < 8 || password.length > 100) return sendJSON(res, 400, { error: 'password must be 8-100 characters' });
      if (db.users[key]) return sendJSON(res, 409, { error: 'that username is taken' });
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = (await hashPassword(password, salt)).toString('hex');
      db.users[key] = { name: username, salt, hash, created: Date.now() };
      save();
      setSession(res, req, key);
      return sendJSON(res, 200, { user: username });
    }

    // login
    const u = db.users[key];
    if (u) {
      const hash = await hashPassword(password, u.salt);
      if (crypto.timingSafeEqual(hash, Buffer.from(u.hash, 'hex'))) {
        setSession(res, req, key);
        return sendJSON(res, 200, { user: u.name });
      }
    } else {
      await hashPassword(password, 'dummy-salt'); // constant-time-ish for unknown users
    }
    return sendJSON(res, 401, { error: 'invalid username or password' });
  }

  if (route === 'POST /api/logout') { clearSession(res, req); return sendJSON(res, 200, { ok: true }); }

  const user = sessionUser(req);
  if (route === 'GET /api/me') {
    if (!user) return sendJSON(res, 401, { error: 'not signed in' });
    const u = db.users[user];
    return sendJSON(res, 200, { user: u ? u.name : user, leaderboard: !u || u.board !== false });
  }
  if (route === 'GET /api/leaderboard') {
    // Sign-in required: every scored player has an account anyway, and this keeps the
    // username list from being enumerable by anonymous visitors.
    if (!user) return sendJSON(res, 401, { error: 'not signed in' });
    const rows = leaderboard();
    const me = db.users[user] ? db.users[user].name : user;
    const rank = rows.findIndex(r => r.name === me);
    return sendJSON(res, 200, {
      rows: rows.slice(0, 200),
      total: rows.length,
      you: rank < 0 ? null : rank + 1,
      me,
    });
  }
  if (route === 'PUT /api/prefs') {
    if (!user) return sendJSON(res, 401, { error: 'not signed in' });
    let body;
    try { body = JSON.parse(await readBody(req) || '{}'); } catch (e) { return sendJSON(res, 400, { error: 'bad request' }); }
    const u = db.users[user];
    if (!u) return sendJSON(res, 401, { error: 'not signed in' });
    if (typeof body.leaderboard === 'boolean') { u.board = body.leaderboard; save(); }
    return sendJSON(res, 200, { leaderboard: u.board !== false });
  }
  if (route === 'POST /api/progress/reset') {
    // The merge is max(stars)/min(best), so a bad submission is otherwise permanent —
    // this is the only way back short of hand-editing store.json with the service stopped.
    if (!user) return sendJSON(res, 401, { error: 'not signed in' });
    db.progress[user] = {};
    save();
    return sendJSON(res, 200, { progress: {} });
  }
  if (route === 'GET /api/progress') {
    if (!user) return sendJSON(res, 401, { error: 'not signed in' });
    return sendJSON(res, 200, { progress: db.progress[user] || {} });
  }
  if (route === 'PUT /api/progress') {
    if (!user) return sendJSON(res, 401, { error: 'not signed in' });
    let body;
    try { body = JSON.parse(await readBody(req) || '{}'); } catch (e) { return sendJSON(res, 400, { error: 'bad request' }); }
    const merged = mergeProgress(user, body.progress);
    return sendJSON(res, 200, { progress: merged });
  }
  return sendJSON(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url.startsWith('/api/')) {
    handleAPI(req, res, `${req.method} ${url}`).catch(err => {
      console.error('api error:', err.message);
      if (!res.headersSent) sendJSON(res, 500, { error: 'server error' });
    });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  if (sendAsset(res, url)) return;
  if (url === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }
  res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found');
});

server.listen(PORT, HOST, () => console.log(`vimdojo listening on http://${HOST}:${PORT}`));
