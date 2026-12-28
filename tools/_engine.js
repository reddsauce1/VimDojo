// Shared engine loader for the tools.
//
// Every tool needs the same thing: the game's own code, running headless, with the real
// semantics. Each used to regex the <script> block out of index.html and carry its own copy
// of the DOM stubs. Now that the page is three files, the loader lives here — the tools
// depend on the engine, not on the shape of the HTML.
//
// The concatenation order mirrors index.html's script tags and is load-bearing: levels.js
// defines LEVELS, which engine.js and app.js close over.
'use strict';

const fs = require('fs');
const path = require('path');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PARTS = ['levels.js', 'engine.js', 'app.js'];

const LEVELS_PATH = path.join(PUBLIC_DIR, 'levels.js');

function source() {
  return PARTS.map(f => fs.readFileSync(path.join(PUBLIC_DIR, f), 'utf8')).join('\n');
}

const mkEl = () => ({ classList:{add(){},remove(){},contains:()=>false}, style:{}, innerHTML:'', textContent:'', className:'', open:false, addEventListener(){}, querySelectorAll:()=>[], blur(){} });

/* Load the engine and return its internals.
   `opts.quiet` neuters the render functions. They are reassignable because they are function
   declarations in the eval scope, and they are ~all of the per-keystroke cost with none of
   the semantics — the difference between a solver run taking minutes and seconds. */
function load(opts) {
  const o = opts || {};
  const els = {};
  global.document = { getElementById: id => (els[id] ||= mkEl()), activeElement: null };
  global.window = { addEventListener(){} };
  global.localStorage = { getItem: () => null, setItem(){} };

  const quiet = o.quiet
    ? 'render=function(){};renderSide=function(){};renderLevels=function(){};' +
      'renderTotal=function(){};showOverlay=function(){};toast=function(){};'
    : '';

  eval(source() + '\n;' + quiet +
    'globalThis.__T = { loadLevel, handleKey, LEVELS, GROUPS, parCommands, getS: () => S, setS: v => { S = v } };');
  return globalThis.__T;
}

/* Read and write the generated blobs. Both live in levels.js; nothing else may edit them,
   and nothing should hand-edit them at all (see CLAUDE.md's golden rule). */
function readBlob(name) {
  const src = fs.readFileSync(LEVELS_PATH, 'utf8');
  const m = src.match(new RegExp('const ' + name + ' = (\\{[\\s\\S]*?\\});'));
  if (!m) throw new Error(`no ${name} block in levels.js`);
  return JSON.parse(m[1]);
}

function writeBlob(name, obj) {
  const src = fs.readFileSync(LEVELS_PATH, 'utf8');
  const line = 'const ' + name + ' = ' + JSON.stringify(obj) + ';';
  const re = new RegExp('const ' + name + ' = \\{[\\s\\S]*?\\};');
  if (!re.test(src)) throw new Error(`no ${name} block in levels.js to replace`);
  fs.writeFileSync(LEVELS_PATH, src.replace(re, line));
  return line.length;
}

module.exports = { load, source, readBlob, writeBlob, LEVELS_PATH, PUBLIC_DIR };
