#!/usr/bin/env node
// Guard the engine's INTENTIONAL deviations from naive vim.
//
// These behaviours are deliberate and documented in CLAUDE.md. They look like bugs to
// anyone reading the engine cold — which is exactly the problem: an agent (or a person)
// asked to "fix" the engine will helpfully break them, and the 80/80 par gate only catches
// it indirectly, if some stage happens to depend on the behaviour. Every assertion here was
// captured from the engine as it actually behaves, not transcribed from prose.
//
// A failure means either a real regression or a deliberate semantics change. If deliberate,
// update this file AND CLAUDE.md in the same commit.
'use strict';

const engine = require('./_engine');
const { loadLevel, handleKey, LEVELS, parCommands, getS } = require('./_engine').load({quiet:true});

const SANDBOX = LEVELS.findIndex(l => l.type === 'free');
if (SANDBOX < 0) { console.error('no free-type level to use as a scratch buffer'); process.exit(1); }

// The sandbox level is type 'free', so postKey neither restores the buffer (as it does for
// move stages) nor tests for completion (as it does for transform stages).
function run(lines, r, c, keys) {
  loadLevel(SANDBOX);
  const S = getS();
  S.lines = lines.slice(); S.r = r; S.c = c; S.goal = c; S.mode = 'normal';
  for (const k of keys) handleKey(k);
  const T = getS();
  return { lines: T.lines.slice(), r: T.r, c: T.c, mode: T.mode };
}

// run()'s returned shape deliberately omits keys — most checks above compare it whole
// against a lines/r/c/mode literal, and a keys field would have to be threaded through every
// one of them. Macro checks need S.keys read out separately: par is measured in keystrokes,
// so a replayed key (via `.` or `@`) must never inflate it, or `@a` would cost as much as the
// macro it replays instead of the two keystrokes it actually took to invoke.
function runCounted(lines, r, c, keys) {
  const result = run(lines, r, c, keys);
  return { ...result, keys: getS().keys };
}

let failed = 0;
function check(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log(`  ok   ${name}`); return; }
  console.log(`  FAIL ${name}\n         expected ${e}\n         actual   ${a}`);
  failed++;
}

console.log('cw behaves like ce, not like dw (real vim)');
check('cw stops at word end, leaving the space',
  run(['foo bar'], 0, 0, ['c', 'w', '<Esc>']).lines, [' bar']);
check('ce matches cw exactly',
  run(['foo bar'], 0, 0, ['c', 'e', '<Esc>']).lines, [' bar']);
check('dw does consume the trailing space',
  run(['foo bar'], 0, 0, ['d', 'w']).lines, ['bar']);

console.log('dw at end of line stops at EOL instead of joining');
check('dw on the last word leaves an empty line',
  run(['foo', 'bar'], 0, 0, ['d', 'w']).lines, ['', 'bar']);

console.log('t{c} searches from cursor+2, so it does not advance on repeat');
check('tx lands before the second x, skipping the first',
  run(['axbxc'], 0, 0, ['t', 'x']).c, 2);
check('a repeated tx does not advance',
  run(['axbxc'], 0, 0, ['t', 'x', 't', 'x']).c, 2);
check('; after t does not advance either',
  run(['axbxc'], 0, 0, ['t', 'x', ';']).c, 2);

console.log('ci" / ci( do not seek forward — the cursor must already be in range');
check('ci" works with the cursor before the opening quote',
  run(['say "hi" now'], 0, 0, ['c', 'i', '"']).lines, ['say "" now']);
check('ci" with the cursor past the closing quote does not enter insert',
  run(['say "hi" now'], 0, 10, ['c', 'i', '"']).mode, 'normal');
check('ci" with the cursor past the closing quote leaves the buffer alone',
  run(['say "hi" now'], 0, 10, ['c', 'i', '"']).lines, ['say "hi" now']);
check('ci( works with the cursor inside the parens',
  run(['f(a) tail'], 0, 2, ['c', 'i', '(']).lines, ['f() tail']);
check('ci( with the cursor past the parens does not enter insert',
  run(['f(a) tail'], 0, 6, ['c', 'i', '(']).mode, 'normal');

console.log('i`/a` share the "/\' text-object path; a` also eats one run of trailing whitespace');
check('di` deletes just the backtick-delimited span, verified against real vim',
  run(['say `hi` now'], 0, 5, ['d', 'i', '`']).lines, ['say `` now']);
check('da` also consumes the trailing space, verified against real vim',
  run(['say `hi` now'], 0, 5, ['d', 'a', '`']).lines, ['say now']);
check('ci` works with the cursor before the opening backtick',
  run(['say `hi` now'], 0, 0, ['c', 'i', '`']).lines, ['say `` now']);
check('ci` with the cursor past the closing backtick does not enter insert',
  run(['say `hi` now'], 0, 10, ['c', 'i', '`']).mode, 'normal');
check('ci` with the cursor past the closing backtick leaves the buffer alone',
  run(['say `hi` now'], 0, 10, ['c', 'i', '`']).lines, ['say `hi` now']);
check('da` does not fall back to leading whitespace when there is none trailing, unlike aW',
  run(['say `hi`'], 0, 5, ['d', 'a', '`']).lines, ['say ']);
check('da" is unchanged — no trailing-whitespace extension for the quote pair',
  run(['say "hi" now'], 0, 5, ['d', 'a', '"']).lines, ['say  now']);
check("da' is unchanged — no trailing-whitespace extension for the quote pair",
  run(["say 'hi' now"], 0, 5, ['d', 'a', "'"]).lines, ['say  now']);

console.log('i</a> reuse the i(/a( bracket-pair path; unlike a`, a< takes no trailing whitespace');
check('di< deletes just the angle-bracket-delimited span, verified against real vim',
  run(['x<a> tail'], 0, 2, ['d', 'i', '<']).lines, ['x<> tail']);
check('da< deletes both delimiters with no trailing-whitespace extension, verified against real vim',
  run(['x<a> tail'], 0, 2, ['d', 'a', '<']).lines, ['x tail']);
check('di< with the cursor before the opening bracket does not seek forward, matching ci(',
  run(['x<a> tail'], 0, 0, ['d', 'i', '<']).lines, ['x<a> tail']);
check('da< leaves a lone trailing space untouched — no trailing-whitespace extension, unlike a`',
  run(['x<a> '], 0, 2, ['d', 'a', '<']).lines, ['x ']);
check('ci< also drives the change operator',
  run(['x<a> tail'], 0, 2, ['c', 'i', '<']), {lines:['x<> tail'], r:0, c:2, mode:'insert'});
check('di> is an accepted synonym for di<',
  run(['x<a> tail'], 0, 2, ['d', 'i', '>']).lines, ['x<> tail']);
check('di< on nested angle brackets only deletes the innermost span (engine-captured)',
  run(['x<a<b>c> tail'], 0, 4, ['d', 'i', '<']).lines, ['x<a<>c> tail']);
check('di( is unaffected by the new < / > entries in the bracket-pair table',
  run(['f(a) tail'], 0, 2, ['d', 'i', '(']).lines, ['f() tail']);
check('da( is unaffected by the new < / > entries in the bracket-pair table',
  run(['f(a) tail'], 0, 2, ['d', 'a', '(']).lines, ['f tail']);

console.log('iW/aW are WORD text objects — delimited only by whitespace, unlike iw/aw');
check('diW at the punctuation-containing WORD leaves both surrounding spaces, verified against real vim',
  run(['a.b c.d e.f'], 0, 4, ['d', 'i', 'W']).lines, ['a.b  e.f']);
check('daW consumes one run of trailing whitespace along with the WORD, verified against real vim',
  run(['a.b c.d e.f'], 0, 4, ['d', 'a', 'W']).lines, ['a.b e.f']);
check('diw on the same buffer still splits on the punctuation class, unlike diW',
  run(['a.b c.d e.f'], 0, 4, ['d', 'i', 'w']).lines, ['a.b .d e.f']);
check('diW is the same WORD regardless of which non-blank char inside it the cursor sits on',
  run(['a.b c.d e.f'], 0, 5, ['d', 'i', 'W']).lines, ['a.b  e.f']);
check('daW falls back to leading whitespace when there is no trailing whitespace',
  run(['a.b c.d'], 0, 4, ['d', 'a', 'W']).lines, ['a.b']);

console.log('after $, the goal column is sticky-infinite: j/k ride line ends');
check('$ then j lands on the end of a shorter line',
  run(['long line here', 'ab', 'another long one'], 0, 0, ['$', 'j']).c, 1);
check('$ then j j rides back out to the end of a longer line',
  run(['long line here', 'ab', 'another long one'], 0, 0, ['$', 'j', 'j']).c, 15);

console.log('% jumps to the matching bracket, respecting nesting; no-op if none');
check('% from an opening paren jumps forward to its close',
  run(['f(abc)'], 0, 1, ['%']).c, 5);
check('% from a closing paren jumps backward to its open',
  run(['f(abc)'], 0, 5, ['%']).c, 1);
check('% from the outer opening paren skips over inner nesting to the outer close',
  run(['f(a(b)c)'], 0, 1, ['%']).c, 7);
check('% from the outer closing paren skips over inner nesting back to the outer open',
  run(['f(a(b)c)'], 0, 7, ['%']).c, 1);
check('% seeks forward from before the bracket to find it, then jumps to its match',
  run(['xxx(abc)'], 0, 0, ['%']).c, 7);
check('% is a no-op when there is no bracket at or after the cursor on the line',
  run(['no brackets here'], 0, 0, ['%']), {lines:['no brackets here'], r:0, c:0, mode:'normal'});
check('% is a no-op when the bracket found has no match',
  run(['f(abc'], 0, 1, ['%']), {lines:['f(abc'], r:0, c:1, mode:'normal'});
check('d% with the cursor on the opening bracket deletes the whole bracketed span, inclusive',
  run(['f(abc) tail'], 0, 1, ['d', '%']).lines, ['f tail']);
check('d% with the cursor on the closing bracket deletes the same span, inclusive',
  run(['f(abc) tail'], 0, 5, ['d', '%']).lines, ['f tail']);

console.log('| jumps to a 1-based column, clamping past EOL, exclusive as an operator motion');
check('5| lands on the 0-based index for column 5',
  run(['abcdefghij'], 0, 0, ['5', '|']).c, 4);
check('bare | with no count goes to column 1',
  run(['abcdefghij'], 0, 6, ['|']).c, 0);
check('a count past the line length clamps to the last character',
  run(['abc'], 0, 0, ['9', '9', '|']).c, 2);
check('| on an empty line stays at column 0',
  run([''], 0, 0, ['|']).c, 0);
check('d5| deletes exclusive of the target column',
  run(['abcdefg'], 0, 0, ['d', '5', '|']).lines, ['efg']);
check('5| does not set a sticky goal column — j lands on column 4, not the longer line\'s end',
  run(['abcdefghij', 'klmnopqrstuvwxyz'], 0, 0, ['5', '|', 'j']).c, 4);

// _, +, - are standard vim, not deviations — they're guarded here anyway because they're
// new motions with no other regression coverage, and this file is where the engine's
// motion behaviour already gets exercised key-by-key.
console.log('_, +, - are linewise motions landing on the first non-blank, count-relative');
check('_ from mid-line stays on the row and lands on the first non-blank',
  run(['  alpha beta','foo.bar(baz) qux'], 0, 8, ['_']), {lines:['  alpha beta','foo.bar(baz) qux'], r:0, c:2, mode:'normal'});
check('+ with no count moves one line down to its first non-blank',
  run(['  alpha beta','foo.bar(baz) qux'], 0, 0, ['+']), {lines:['  alpha beta','foo.bar(baz) qux'], r:1, c:0, mode:'normal'});
check('- with no count moves one line up to its first non-blank',
  run(['  alpha beta','foo.bar(baz) qux'], 1, 0, ['-']), {lines:['  alpha beta','foo.bar(baz) qux'], r:0, c:2, mode:'normal'});
check('2_ moves n-1 lines down, so 2_ is one line down',
  run(['  alpha beta','foo.bar(baz) qux'], 0, 0, ['2','_']), {lines:['  alpha beta','foo.bar(baz) qux'], r:1, c:0, mode:'normal'});
check('d+ is linewise, deleting both the current and next line whole',
  run(['  alpha beta','foo.bar(baz) qux','third line'], 0, 0, ['d','+']).lines, ['third line']);
check('- clamps at the first line instead of going negative',
  run(['  alpha beta','foo.bar(baz) qux'], 0, 8, ['-']), {lines:['  alpha beta','foo.bar(baz) qux'], r:0, c:2, mode:'normal'});
check('+ clamps at the last line',
  run(['  alpha beta','foo.bar(baz) qux'], 1, 0, ['+']), {lines:['  alpha beta','foo.bar(baz) qux'], r:1, c:0, mode:'normal'});
check('9+ clamps at the last line rather than throwing',
  run(['  alpha beta','foo.bar(baz) qux'], 0, 0, ['9','+']), {lines:['  alpha beta','foo.bar(baz) qux'], r:1, c:0, mode:'normal'});

console.log('{ and } jump to empty-line paragraph boundaries, landing at column 0');
{
  const PARA = ['  alpha beta','foo.bar(baz) qux','','second para. Another one! Third?','  indented','','last foo here'];
  const at = ({r,c}) => ({r,c});
  check('} from (0,0) lands on the first empty line',
    at(run(PARA, 0, 0, ['}'])), {r:2, c:0});
  check('} from (3,0) lands on the second empty line',
    at(run(PARA, 3, 0, ['}'])), {r:5, c:0});
  check('{ from (6,0) lands on the preceding empty line',
    at(run(PARA, 6, 0, ['{'])), {r:5, c:0});
  check('{ from (3,0) lands on the preceding empty line',
    at(run(PARA, 3, 0, ['{'])), {r:2, c:0});
  check('} past the last empty line clamps to the last line, column 0',
    at(run(PARA, 5, 0, ['}'])), {r:6, c:0});
  check('{ before the first empty line clamps to line 0, column 0',
    at(run(PARA, 1, 0, ['{'])), {r:0, c:0});
  check('2} from (0,0) skips to the second boundary',
    at(run(PARA, 0, 0, ['2', '}'])), {r:5, c:0});
  check('d} is exclusive — deletes up to but not including the boundary line',
    run(PARA, 0, 0, ['d', '}']).lines,
    ['', 'second para. Another one! Third?', '  indented', '', 'last foo here']);
}

console.log('( and ) are sentence motions — . ! ? followed by whitespace/EOL, landing at the next non-blank');
{
  const SENT = 'second para. Another one! Third?';
  check(') from col 0 lands at the start of the next sentence, verified against real vim',
    run([SENT], 0, 0, [')']).c, 13);
  check(') from col 13 lands at the start of the sentence after that, verified against real vim',
    run([SENT], 0, 13, [')']).c, 26);
  check('( from col 26 lands back at the start of the current sentence, verified against real vim',
    run([SENT], 0, 26, ['(']).c, 13);
  check('( from col 13 lands back at the start of the first sentence, verified against real vim',
    run([SENT], 0, 13, ['(']).c, 0);
  // The remaining checks in this block have no further sentence to land on (or are already
  // at the first), so there is nothing to verify against real vim — captured from the engine.
  check(') past the last sentence clamps to the last character of the last line (engine-captured)',
    run([SENT], 0, 26, [')']).c, 31);
  check('( before the first sentence clamps to column 0 (engine-captured)',
    run([SENT], 0, 0, ['(']).c, 0);
  check('2) from col 0 chains two sentence-forward hops (engine-captured)',
    run([SENT], 0, 0, ['2', ')']).c, 26);
  check('ci( still resolves via the text-object path, not the new ( sentence motion',
    run(['f(a) tail'], 0, 2, ['c', 'i', '(']).lines, ['f() tail']);
}

console.log('W/B/E are WORD motions — delimited only by whitespace, unlike w/b/e');
{
  const WORDS = 'foo.bar(baz) qux';
  check('W from col 0 lands on the next WORD (whitespace-delimited)',
    run([WORDS], 0, 0, ['W']).c, 13);
  check('w from col 0 stops at the punctuation boundary instead',
    run([WORDS], 0, 0, ['w']).c, 3);
  check('E from col 0 lands on the end of the current WORD',
    run([WORDS], 0, 0, ['E']).c, 11);
  check('e from col 0 stops at the end of the punctuation-delimited word instead',
    run([WORDS], 0, 0, ['e']).c, 2);
  check('B from col 13 lands on the start of the previous WORD',
    run([WORDS], 0, 13, ['B']).c, 0);
  check('b from col 13 stops at the punctuation-delimited word instead',
    run([WORDS], 0, 13, ['b']).c, 11);
  check('dW deletes the whole punctuation-containing WORD plus trailing space',
    run([WORDS], 0, 0, ['d', 'W']).lines, ['qux']);
  check('dw deletes only up to the first punctuation boundary',
    run([WORDS], 0, 0, ['d', 'w']).lines, ['.bar(baz) qux']);
  check('2W chains two WORD-forward hops, clamping at the last WORD',
    run([WORDS], 0, 0, ['2', 'W']).c, 15);
  check('2W matches W applied twice',
    run([WORDS], 0, 0, ['2', 'W']).c, run([WORDS], 0, 0, ['W', 'W']).c);
  check('2E chains two WORD-end hops, clamping at the last WORD',
    run([WORDS], 0, 0, ['2', 'E']).c, 15);
  check('2E matches E applied twice',
    run([WORDS], 0, 0, ['2', 'E']).c, run([WORDS], 0, 0, ['E', 'E']).c);
  check('2B chains two WORD-back hops, clamping at column 0',
    run([WORDS], 0, 15, ['2', 'B']).c, 0);
  check('2B matches B applied twice',
    run([WORDS], 0, 15, ['2', 'B']).c, run([WORDS], 0, 15, ['B', 'B']).c);
  check('W on the last WORD of the buffer clamps to the last character',
    run([WORDS], 0, 13, ['W']).c, 15);
  check('B at column 0 stays at column 0',
    run([WORDS], 0, 0, ['B']).c, 0);
  check('dW on the last WORD of a multi-line buffer stops at EOL instead of joining',
    run(['foo', 'bar'], 0, 0, ['d', 'W']).lines, ['', 'bar']);
  check('cW acts like cE, not like dW (mirrors cw/ce)',
    run(['foo bar'], 0, 0, ['c', 'W', '<Esc>']).lines, [' bar']);
  check('cE matches cW exactly',
    run(['foo bar'], 0, 0, ['c', 'E', '<Esc>']).lines, [' bar']);
}

console.log('* and # search for the keyword under the cursor, sharing S.search with n/N');
{
  const PARA = ['  alpha beta','foo.bar(baz) qux','','second para. Another one! Third?','  indented','','last foo here'];
  check('* on "foo" at (1,0) finds the next occurrence, verified against real vim',
    (({r,c}) => ({r,c}))(run(PARA, 1, 0, ['*'])), {r:6, c:5});
  check('# on "foo" at (6,5) finds the previous occurrence, verified against real vim',
    (({r,c}) => ({r,c}))(run(PARA, 6, 5, ['#'])), {r:1, c:0});
  check('* on punctuation (the "." in "foo.bar") is a total no-op',
    run(PARA, 1, 3, ['*']), {lines:PARA, r:1, c:3, mode:'normal'});
  check('* anchors the search at the word start, so mid-word "*" still finds the next "foo"',
    (({r,c}) => ({r,c}))(run(PARA, 1, 1, ['*'])), {r:6, c:5});
  check('# anchors the search at the word start, so mid-word "#" does not re-find its own word',
    (({r,c}) => ({r,c}))(run(PARA, 6, 6, ['#'])), {r:1, c:0});
  check('# on a word with a single occurrence wraps around and re-finds itself, so the cursor does not move',
    (({r,c}) => ({r,c}))(run(PARA, 4, 2, ['#'])), {r:4, c:2});
  check('n repeats a "*" search, wrapping around the buffer',
    (({r,c}) => ({r,c}))(run(PARA, 1, 0, ['*', 'n'])), {r:1, c:0});

  const THREE = ['foo a','bar foo','foo b'];
  check('* from the first "foo" finds the second occurrence',
    (({r,c}) => ({r,c}))(run(THREE, 0, 0, ['*'])), {r:1, c:4});
  check('n after * finds the third occurrence',
    (({r,c}) => ({r,c}))(run(THREE, 0, 0, ['*', 'n'])), {r:2, c:0});
}

console.log('ip/ap select a paragraph — a maximal run of non-empty lines — and are linewise');
{
  const PARA2 = ['one', 'two', '', 'three', 'four'];
  check('dip at the paragraph start removes both its lines, verified against real vim',
    run(PARA2, 0, 0, ['d', 'i', 'p']).lines, ['', 'three', 'four']);
  check('dap at the paragraph start also consumes the trailing blank line, verified against real vim',
    run(PARA2, 0, 0, ['d', 'a', 'p']).lines, ['three', 'four']);
  check('dip from the middle of the paragraph removes the whole paragraph, not just that line',
    run(PARA2, 1, 0, ['d', 'i', 'p']).lines, ['', 'three', 'four']);
  check('dap with no trailing blank falls back to consuming the leading blank line',
    run(PARA2, 3, 0, ['d', 'a', 'p']).lines, ['one', 'two']);
  check('dip on a blank line removes just that line',
    run(PARA2, 2, 0, ['d', 'i', 'p']).lines, ['one', 'two', 'three', 'four']);
  check('dap on a blank line consumes it plus the following paragraph',
    run(PARA2, 2, 0, ['d', 'a', 'p']).lines, ['one', 'two']);

  const PARA3 = ['one', 'two', '', '', 'three', 'four'];
  check('dap consumes the whole run of separating blank lines, not just one, verified against real vim',
    run(PARA3, 0, 0, ['d', 'a', 'p']).lines, ['three', 'four']);
  check('dip on the same buffer leaves the blank run untouched',
    run(PARA3, 0, 0, ['d', 'i', 'p']).lines, ['', '', 'three', 'four']);
  check('dap on the second paragraph with no trailing blank consumes the whole leading run',
    run(PARA3, 4, 0, ['d', 'a', 'p']).lines, ['one', 'two']);
  check('dip on the blank run selects just the run',
    run(PARA3, 2, 0, ['d', 'i', 'p']).lines, ['one', 'two', 'three', 'four']);
  check('dap from the blank run still adds the following paragraph',
    run(PARA3, 2, 0, ['d', 'a', 'p']).lines, ['one', 'two']);

  const PARA4 = ['one', 'two', '', '', '', 'three', 'four'];
  check('dap consumes a three-line blank run, so the run-eating loop is not off-by-one',
    run(PARA4, 0, 0, ['d', 'a', 'p']).lines, ['three', 'four']);

  const INDENTED = ['one', 'two', '', '  three', 'four'];
  const afterDap = run(INDENTED, 0, 0, ['d', 'a', 'p']);
  check('dap leaves the cursor at firstNB of the surviving line',
    { lines: afterDap.lines, r: afterDap.r, c: afterDap.c },
    { lines: ['  three', 'four'], r: 0, c: 2 });

  const ONEPARA = ['alpha', 'beta', 'gamma'];
  check('ip on a buffer with no blank lines selects everything',
    run(ONEPARA, 1, 0, ['d', 'i', 'p']).lines, ['']);
  check('ap degrades to ip when the paragraph fills the buffer',
    run(ONEPARA, 1, 0, ['d', 'a', 'p']).lines, ['']);
  check('cip on a whole-buffer paragraph leaves exactly one empty line and enters insert mode',
    (({ lines, mode }) => ({ lines, mode }))(run(ONEPARA, 0, 0, ['c', 'i', 'p'])),
    { lines: [''], mode: 'insert' });

  loadLevel(SANDBOX);
  const regS = getS();
  regS.lines = PARA2.slice(); regS.r = 0; regS.c = 0; regS.goal = 0; regS.mode = 'normal';
  handleKey('y'); handleKey('i'); handleKey('p');
  check('yip yanks linewise (the unnamed register\'s .line is true), so p pastes whole lines',
    getS().regs['"'].line, true);
  check('yip then j j p pastes the yanked lines below the blank line',
    run(PARA2, 0, 0, ['y', 'i', 'p', 'j', 'j', 'p']).lines,
    ['one', 'two', '', 'one', 'two', 'three', 'four']);
}

console.log('is/as are sentence text objects, sharing the (/) terminator rule; is includes the terminator, as adds trailing whitespace');
{
  const SENT2 = 'One. Two. Three.';
  check('dis on the middle sentence leaves both surrounding spaces, verified against real vim',
    run([SENT2], 0, 6, ['d', 'i', 's']).lines, ['One.  Three.']);
  check('das on the middle sentence also consumes the trailing space, verified against real vim',
    run([SENT2], 0, 6, ['d', 'a', 's']).lines, ['One. Three.']);
  check('dis from exactly the sentence start matches dis from mid-sentence, pinning the <= start comparison',
    run([SENT2], 0, 5, ['d', 'i', 's']).lines, ['One.  Three.']);
  check('das from exactly the sentence start matches das from mid-sentence',
    run([SENT2], 0, 5, ['d', 'a', 's']).lines, ['One. Three.']);
  check('dis with the cursor on the sentence-ending "." still selects the whole sentence, not just the terminator',
    run([SENT2], 0, 8, ['d', 'i', 's']).lines, ['One.  Three.']);
  check('dis on the first sentence removes up to but not past its own terminator',
    run([SENT2], 0, 0, ['d', 'i', 's']).lines, [' Two. Three.']);
  check('das on the first sentence also consumes its one trailing space',
    run([SENT2], 0, 0, ['d', 'a', 's']).lines, ['Two. Three.']);
  check('dis on the last sentence has no trailing whitespace to eat, so it matches das',
    run([SENT2], 0, 10, ['d', 'i', 's']).lines, ['One. Two. ']);
  check('das on the last sentence matches dis — nothing left to absorb',
    run([SENT2], 0, 10, ['d', 'a', 's']).lines, ['One. Two. ']);
  check('cis deletes the sentence and enters insert mode at its start',
    run([SENT2], 0, 6, ['c', 'i', 's']), {lines: ['One.  Three.'], r: 0, c: 5, mode: 'insert'});
  check('2dis is the same as dis — counts are not applied to text objects',
    run([SENT2], 0, 6, ['2', 'd', 'i', 's']).lines,
    run([SENT2], 0, 6, ['d', 'i', 's']).lines);

  check('das does not cross a line break even when the sentence ends right at EOL (engine-captured)',
    run(['One.', 'Two three.'], 0, 0, ['d', 'a', 's']).lines, ['', 'Two three.']);

  check('dis falls back to the last non-blank character when the sentence is bounded by an empty line rather than a terminator (engine-captured)',
    run(['hello', '', 'world'], 0, 0, ['d', 'i', 's']).lines, ['', '', 'world']);
}

console.log('it/at are tag text objects; pairing is nesting-aware over a flattened, multi-line-safe buffer');
{
  const TAG = '<b>hi</b> tail';
  check('dit removes just the tag content, verified against real vim',
    run([TAG], 0, 4, ['d', 'i', 't']).lines, ['<b></b> tail']);
  check('dat removes the whole element including both tags, verified against real vim',
    run([TAG], 0, 4, ['d', 'a', 't']).lines, [' tail']);
  check('cit drives the change operator, entering insert at the content start',
    run([TAG], 0, 4, ['c', 'i', 't']), {lines: ['<b></b> tail'], r: 0, c: 3, mode: 'insert'});
  check('cit with the cursor outside the element does not enter insert mode, matching ci"/ci(',
    run([TAG], 0, 10, ['c', 'i', 't']).mode, 'normal');
  check('cit with the cursor outside the element leaves the buffer alone',
    run([TAG], 0, 10, ['c', 'i', 't']).lines, [TAG]);
  check('cat with the cursor outside the element does not enter insert mode either',
    run([TAG], 0, 10, ['c', 'a', 't']).mode, 'normal');
  check('2dit matches dit — counts are not applied to text objects',
    run([TAG], 0, 4, ['2', 'd', 'i', 't']).lines,
    run([TAG], 0, 4, ['d', 'i', 't']).lines);

  const NESTED = '<b>one<b>two</b>three</b>';
  check('dit inside the inner element only removes the inner content — pairing is nesting-aware (engine-captured)',
    run([NESTED], 0, 9, ['d', 'i', 't']).lines, ['<b>one<b></b>three</b>']);
  check('dat inside the inner element only removes the inner element, leaving the outer tags intact (engine-captured)',
    run([NESTED], 0, 9, ['d', 'a', 't']).lines, ['<b>onethree</b>']);
  check('dit inside the outer element but before the inner tag selects the outer content, not the first "</b>" found (engine-captured)',
    run([NESTED], 0, 4, ['d', 'i', 't']).lines, ['<b></b>']);

  const MULTI = ['<div>', '  body', '</div>'];
  check('dat on a tag spanning lines empties the buffer to a single blank line (engine-captured)',
    run(MULTI, 1, 2, ['d', 'a', 't']).lines, ['']);
  check('dit on a tag spanning lines removes the body and joins the tags onto one line, same as any other multi-row charwise delete (engine-captured)',
    run(MULTI, 1, 2, ['d', 'i', 't']).lines, ['<div></div>']);
  check("dit still matches across a line break inside the opening tag's attributes — [^>]* is deliberately allowed to cross \\n (engine-captured)",
    run(['<div', 'class="x">body</div>'], 1, 12, ['d', 'i', 't']).lines, ['<div', 'class="x"></div>']);

  check('dit is a no-op on a stray closing tag with no opener (engine-captured)',
    run(['</b> hi'], 0, 0, ['d', 'i', 't']), {lines: ['</b> hi'], r: 0, c: 0, mode: 'normal'});
  check('dit is a no-op on an unclosed opening tag (engine-captured)',
    run(['<b> hi'], 0, 0, ['d', 'i', 't']), {lines: ['<b> hi'], r: 0, c: 0, mode: 'normal'});

  check('a self-closing tag is never pushed as an opener, so dit spans past it to the real closing tag (engine-captured)',
    run(['<div>a<br/>b</div>'], 0, 8, ['d', 'i', 't']).lines, ['<div></div>']);

  check('dit on an empty element is a no-op — opChar has nothing to delete (engine-captured; differs from real vim, which selects the tags themselves)',
    run(['<b></b>'], 0, 1, ['d', 'i', 't']).lines, ['<b></b>']);
  check('cit on an empty element still enters insert mode between the tags (engine-captured)',
    run(['<b></b>'], 0, 1, ['c', 'i', 't']), {lines: ['<b></b>'], r: 0, c: 3, mode: 'insert'});
}

console.log('gU/gu/g~ are case operators, composing with every motion and text object like d/c/y');
{
  check('gUw uppercases the word under the cursor, verified against real vim',
    run(['hello world'], 0, 0, ['g', 'U', 'w']).lines, ['HELLO world']);
  check('guw lowercases the word under the cursor, verified against real vim',
    run(['HELLO WORLD'], 0, 0, ['g', 'u', 'w']).lines, ['hello WORLD']);
  check('gUiw uppercases just the inner-word text object, verified against real vim',
    run(['foo.bar'], 0, 0, ['g', 'U', 'i', 'w']).lines, ['FOO.bar']);
  check('g~w flips the case of the word under the cursor, verified against real vim',
    run(['hello there'], 0, 0, ['g', '~', 'w']).lines, ['HELLO there']);
  check('g~w flips per character, mixed-case input — non-letters untouched',
    run(['Ab1 cD2!'], 0, 0, ['g', '~', 'w']).lines, ['aB1 cD2!']);
  check('g~iw flips just the inner-word text object, proving text-object composition',
    run(['foo.bar'], 0, 0, ['g', '~', 'i', 'w']).lines, ['FOO.bar']);
  check('g then g still jumps to the first line — gU/gu/g~ did not steal the gg prefix',
    (({r,lines}) => ({r,lines}))(run(['one','two','three'], 2, 0, ['g', 'g'])),
    {r:0, lines:['one','two','three']});
}

console.log('gU/gu/g~ are engine decisions beyond the vim facts above: cursor-at-range-start, no register write, no insert mode, linewise ip/ap');
{
  check('gUw leaves the cursor at the start of the changed range',
    (({r,c}) => ({r,c}))(run(['hello world'], 0, 0, ['g', 'U', 'w'])), {r:0, c:0});
  check('gUw stays in normal mode',
    run(['hello world'], 0, 0, ['g', 'U', 'w']).mode, 'normal');
  check('gU does not clobber the unnamed register — a prior yank still pastes after it',
    run(['abc', 'def', 'ghi'], 0, 0, ['y', 'y', 'j', 'g', 'U', 'w', 'p']).lines,
    ['abc', 'DEF', 'abc', 'ghi']);
  check('gUip is linewise and lands the cursor at the paragraph\'s first non-blank',
    (({lines,r,c}) => ({lines,r,c}))(run(['  foo bar', 'baz'], 0, 0, ['g', 'U', 'i', 'p'])),
    {lines:['  FOO BAR', 'BAZ'], r:0, c:2});
  check('g~w leaves the cursor at the start of the changed range and stays in normal mode',
    (({r,c,mode}) => ({r,c,mode}))(run(['hello there'], 0, 0, ['g', '~', 'w'])),
    {r:0, c:0, mode:'normal'});
  check('g~ does not clobber the unnamed register — a prior yank still pastes after it',
    run(['abc', 'def', 'ghi'], 0, 0, ['y', 'y', 'j', 'g', '~', 'w', 'p']).lines,
    ['abc', 'DEF', 'abc', 'ghi']);
}

console.log('>>/<< are indent operators; one shift is four spaces, verified against real vim with `set sw=4 expandtab`');
{
  check('>> indents a line by one shift, verified against real vim',
    run(['line'], 0, 0, ['>', '>']).lines, ['    line']);
  check('<< removes one shift of leading whitespace, verified against real vim',
    run(['    line'], 0, 0, ['<', '<']).lines, ['line']);
  check('2>> indents the current line and the next, verified against real vim',
    run(['a', 'b'], 0, 0, ['2', '>', '>']).lines, ['    a', '    b']);
  check('<< on a line with no leading whitespace is a no-op, verified against real vim',
    run(['line'], 0, 0, ['<', '<']).lines, ['line']);
}

console.log('>>/<< are engine decisions beyond the vim facts above: cursor-at-first-non-blank, no register write, empty-line no-op, motion composition, non-composing after another operator');
{
  check('>> leaves the cursor at the first non-blank of the shifted line and stays in normal mode',
    (({r,c,mode}) => ({r,c,mode}))(run(['line'], 0, 0, ['>', '>'])), {r:0, c:4, mode:'normal'});
  check('<< removes at most one shift, leaving the remainder',
    run(['      x'], 0, 0, ['<', '<']).lines, ['  x']);
  check('<< removes a short run of leading spaces whole rather than padding',
    run(['  x'], 0, 0, ['<', '<']).lines, ['x']);
  check('>> leaves an empty line empty — no trailing whitespace introduced',
    run(['', 'a'], 0, 0, ['>', '>']).lines, ['', 'a']);
  check('indent does not clobber the unnamed register — a prior yank still pastes after it',
    run(['abc', 'def', 'ghi'], 0, 0, ['y', 'y', 'j', '>', '>', 'p']).lines,
    ['abc', '    def', 'abc', 'ghi']);
  check('> composes linewise through a motion — >j shifts the current and next line only',
    run(['a', 'b', 'c'], 0, 0, ['>', 'j']).lines, ['    a', '    b', 'c']);
  check('d> is a no-op that clears pending state instead of composing',
    run(['line'], 0, 0, ['d', '>']), {lines:['line'], r:0, c:0, mode:'normal'});
}

console.log('R enters Replace mode: overwrite-and-advance, not insert, verified against real vim');
{
  check('R enters mode "replace", not "insert"',
    run(['abc'], 0, 0, ['R']).mode, 'replace');
  check('R then XY then Esc on abcdef from column 0 gives XYcdef, verified against real vim',
    run(['abcdef'], 0, 0, ['R', 'X', 'Y', '<Esc>']).lines, ['XYcdef']);
  check('R then XY then Esc leaves the cursor on the last overwritten column, in normal mode',
    (({r,c,mode}) => ({r,c,mode}))(run(['abcdef'], 0, 0, ['R', 'X', 'Y', '<Esc>'])), {r:0, c:1, mode:'normal'});
  check('typing past the end of the line in Replace mode appends instead of stopping',
    run(['ab'], 0, 0, ['R', 'X', 'Y', 'Z', '<Esc>']).lines, ['XYZ']);
  check('plain i still inserts rather than overwrites — insertKey is untouched by Replace mode',
    run(['abcdef'], 0, 0, ['i', 'X', 'Y', '<Esc>']).lines, ['XYabcdef']);
}

console.log('R is an engine decision beyond the vim fact above: backspace does not restore, no count, no register write, undo/dot-repeat via the existing machinery');
{
  check('Backspace in Replace mode only moves left; it does not restore the overwritten character (deviates from real vim)',
    run(['abcdef'], 0, 0, ['R', 'X', 'Y', '<BS>', '<Esc>']).lines, ['XYcdef']);
  check('...and leaves the cursor back at the column of the un-restored character',
    (({r,c,mode}) => ({r,c,mode}))(run(['abcdef'], 0, 0, ['R', 'X', 'Y', '<BS>', '<Esc>'])), {r:0, c:0, mode:'normal'});
  check('Backspace at column 0 in Replace mode is a no-op — no join, no move to the previous row',
    run(['ab', 'cd'], 1, 0, ['R', '<BS>', '<BS>']), {lines:['ab', 'cd'], r:1, c:0, mode:'replace'});
  check('u after a replace session restores the original buffer in one step',
    run(['abcdef'], 0, 0, ['R', 'X', 'Y', '<Esc>', 'u']).lines, ['abcdef']);
  check('dR is a no-op that clears pending state instead of composing',
    run(['abc'], 0, 0, ['d', 'R']), {lines:['abc'], r:0, c:0, mode:'normal'});
  check('a count before R is discarded — 3R behaves the same as R',
    run(['abcdef'], 0, 0, ['3', 'R', 'X', '<Esc>']).lines, ['Xbcdef']);
}

console.log('named registers "a-"z select the register for the next yank/delete/put, verified against real vim (vim -s)');
{
  check('"ayyj"ap: yank into a, put after on the next line, verified against real vim',
    run(['one', 'two'], 0, 0, ['"', 'a', 'y', 'y', 'j', '"', 'a', 'p']).lines,
    ['one', 'two', 'one']);
  check('"addj"ap: delete into a, put after on the next line, verified against real vim',
    run(['one', 'two', 'three'], 0, 0, ['"', 'a', 'd', 'd', 'j', '"', 'a', 'p']).lines,
    ['two', 'three', 'one']);
  check('"ayw$"ap: charwise yank into a, put after at end of line, verified against real vim',
    run(['foo bar'], 0, 0, ['"', 'a', 'y', 'w', '$', '"', 'a', 'p']).lines,
    ['foo barfoo ']);
  check('registers are independent of each other: "ayy then "byy then both put back, verified against real vim',
    run(['AA', 'BB', 'zz'], 0, 0, ['"', 'a', 'y', 'y', 'j', '"', 'b', 'y', 'y', 'G', '"', 'a', 'p', '"', 'b', 'p']).lines,
    ['AA', 'BB', 'zz', 'AA', 'BB']);
  check('plain yy j p still duplicates a line via the unnamed register (unchanged by named registers)',
    run(['one', 'two'], 0, 0, ['y', 'y', 'j', 'p']).lines,
    ['one', 'two', 'one']);
}

console.log('named registers: a named write also feeds the unnamed one (real vim), invalid names are inert, no composition with a pending operator');
{
  check('a named write also sets the unnamed register, matching real vim: "byy after yy leaves plain p using the NEWER value',
    run(['one', 'two'], 0, 0, ['y', 'y', 'j', '"', 'b', 'y', 'y', 'p']).lines,
    ['one', 'two', 'two']);
  check('" followed by a digit is an inert no-op — buffer and mode untouched',
    run(['abc'], 0, 0, ['"', '1']), {lines:['abc'], r:0, c:0, mode:'normal'});
  check('" followed by Esc is an inert no-op — buffer and mode untouched',
    run(['abc'], 0, 0, ['"', '<Esc>']), {lines:['abc'], r:0, c:0, mode:'normal'});
  check('" while an operator is pending clears pending instead of composing (same shape as dgU/d>/dR)',
    run(['abc'], 0, 0, ['d', '"']), {lines:['abc'], r:0, c:0, mode:'normal'});
  check('putting from a never-written register is a no-op, same as an empty unnamed register',
    run(['abc'], 0, 0, ['"', 'z', 'p']), {lines:['abc'], r:0, c:0, mode:'normal'});
}

console.log('q{a-z} records macro keystrokes into a register; @{a-z} replays them through the shared `.` replay path, and @@ / a count repeat that playback, so replayed keys never count against S.keys — the par gate measures keystrokes, and this is what makes @a cost exactly the two keys it took to invoke, however long the macro is, and {n}@a cost exactly one more than that');
{
  check('qaxqj@a on aa/bb/cc: record x, stop, move down, replay — deletes the first char of rows 1 and 3, verified against real vim (vim -s)',
    run(['aa', 'bb', 'cc'], 0, 0, ['q', 'a', 'x', 'q', 'j', '@', 'a']).lines,
    ['a', 'b', 'cc']);
  check('qaA;<Esc>jq then @a on a/b/c: recording is mode-agnostic — ; and <Esc> are captured mid-insert, verified against real vim (vim -s)',
    run(['a', 'b', 'c'], 0, 0, ['q', 'a', 'A', ';', '<Esc>', 'j', 'q', '@', 'a']).lines,
    ['a;', 'b;', 'c']);
  check('plain xj. (no macro involved) repeats the last change x, verified against real vim',
    run(['aaa', 'bbb'], 0, 0, ['x', 'j', '.']).lines,
    ['aa', 'bb']);
  check('qaxqj@aj. — . still repeats the last change (x), independent of the q/@ invocation keys (recSkip keeps q/@ out of S.lastChange)',
    run(['aaa', 'bbb', 'ccc'], 0, 0, ['q', 'a', 'x', 'q', 'j', '@', 'a', 'j', '.']).lines,
    ['aa', 'bb', 'cc']);
  check('qaxqj@a costs exactly the 7 keystrokes typed — the replayed x is not double-counted',
    runCounted(['aa', 'bb', 'cc'], 0, 0, ['q', 'a', 'x', 'q', 'j', '@', 'a']).keys, 7);
  check('qaA;<Esc>jq@a costs exactly the 9 keystrokes typed — the 3 replayed keys (A;<Esc>) are not double-counted',
    runCounted(['a', 'b', 'c'], 0, 0, ['q', 'a', 'A', ';', '<Esc>', 'j', 'q', '@', 'a']).keys, 9);
  check('qaxqj@aj@@ on aa/bb/cc: @@ repeats the register last played (a) — deletes the first char of rows 1 and 2 after the cursor moves down twice, verified against real vim (vim -s)',
    run(['aa', 'bb', 'cc'], 0, 0, ['q', 'a', 'x', 'q', 'j', '@', 'a', 'j', '@', '@']).lines,
    ['a', 'b', 'c']);
  check('qaxqj2@a on aa/bb/cc/dd: the count repeats the macro (x runs twice on row 1, emptying its two chars), not passed into it — verified against real vim (vim -s)',
    run(['aa', 'bb', 'cc', 'dd'], 0, 0, ['q', 'a', 'x', 'q', 'j', '2', '@', 'a']).lines,
    ['a', '', 'cc', 'dd']);
  check('qaxqj2@a costs exactly the 8 keystrokes typed — the count multiplies the replay, not S.keys',
    runCounted(['aa', 'bb', 'cc', 'dd'], 0, 0, ['q', 'a', 'x', 'q', 'j', '2', '@', 'a']).keys, 8);
  check('qaxqj@aj@@ costs exactly the 10 keystrokes typed — @@ costs one key like @a, regardless of macro length',
    runCounted(['aa', 'bb', 'cc'], 0, 0, ['q', 'a', 'x', 'q', 'j', '@', 'a', 'j', '@', '@']).keys, 10);
}

console.log('q/@ are engine decisions beyond the vim facts above: q needs a-z to start recording, @ on an unwritten register is inert, @@ before any macro has been played is inert, no composition with a pending operator, recording is mode-agnostic, self-invoking macros terminate');
{
  check('q followed by a digit does not start a recording — buffer, cursor and mode untouched (engine-captured)',
    run(['abc'], 0, 0, ['q', '1']), {lines:['abc'], r:0, c:0, mode:'normal'});
  check('q followed by Esc does not start a recording either (engine-captured)',
    run(['abc'], 0, 0, ['q', '<Esc>']), {lines:['abc'], r:0, c:0, mode:'normal'});
  check('@ on a register that was never recorded is a no-op (engine-captured)',
    run(['abc'], 0, 0, ['@', 'z']), {lines:['abc'], r:0, c:0, mode:'normal'});
  check('@@ before any macro has been played is an inert no-op, not an error, same as @ on an unwritten register (engine-captured)',
    run(['abc'], 0, 0, ['@', '@']), {lines:['abc'], r:0, c:0, mode:'normal'});
  check('@@ is still a no-op when a macro was recorded but never played — lastMacroReg tracks playback, not recording (engine-captured)',
    run(['abc'], 0, 0, ['q', 'a', 'x', 'q', '@', '@']), {lines:['bc'], r:0, c:0, mode:'normal'});
  check('dq is a no-op that clears pending state instead of composing, same shape as dgU/d>/dR/d"',
    run(['abc'], 0, 0, ['d', 'q']), {lines:['abc'], r:0, c:0, mode:'normal'});
  check('d@ is a no-op that clears pending state instead of composing, same shape as dgU/d>/dR/d"',
    run(['abc'], 0, 0, ['d', '@']), {lines:['abc'], r:0, c:0, mode:'normal'});
  check('a q typed mid-insert is recorded as literal text, not mistaken for the recording-stop key (engine-captured)',
    run(['abc'], 0, 0, ['i', 'q', '<Esc>']).lines, ['qabc']);
  check('a macro that invokes itself terminates via the replay-depth guard instead of recursing forever (engine-captured; MACRO_MAX_DEPTH has no vim counterpart)',
    run(['abc'], 0, 0, ['q', 'a', '@', 'a', 'q', '@', 'a']), {lines:['abc'], r:0, c:0, mode:'normal'});
}

console.log('move stages are read-only drills — any mutation is restored');
{
  const idx = LEVELS.findIndex(l => l.type === 'move');
  loadLevel(idx);
  const before = LEVELS[idx].start.join('\n');
  handleKey('x');
  check('x on a move stage leaves the buffer untouched', getS().lines.join('\n'), before);
}

console.log('transform stages complete the instant the buffer matches');
{
  // Par is derived from first-match, so a solution's trailing Esc is often never paid for.
  // At least one stage must actually exercise that, or the property is untested in practice.
  let early = 0, checked = 0;
  for (let i = 0; i < LEVELS.length; i++) {
    const lv = LEVELS[i];
    if (lv.type !== 'transform') continue;
    checked++;
    const total = lv.sol.reduce((n, seg) => n + [...seg].length, 0);
    if (lv.par < total) early++;
    if (lv.par > total) { console.log(`  FAIL ${lv.id}: par ${lv.par} exceeds its solution length ${total}`); failed++; }
  }
  check(`some of the ${checked} transform stages complete before their solution ends`, early > 0, true);
}

console.log('a named write also sets the unnamed register; a plain write does not clobber a named one');
check('"ayy then plain p pastes the yanked line, matching real vim',
  run(['one', 'two'], 0, 0, ['"', 'a', 'y', 'y', 'j', 'p']).lines, ['one', 'two', 'one']);
check('"add then plain p pastes the deleted line, matching real vim',
  run(['one', 'two', 'three'], 0, 0, ['"', 'a', 'd', 'd', 'j', 'p']).lines, ['two', 'three', 'one']);
check('a plain yy does NOT clobber register a — the relationship is asymmetric',
  run(['AA', 'BB', 'zz'], 0, 0, ['"', 'a', 'y', 'y', 'j', 'y', 'y', 'G', '"', 'a', 'p']).lines,
  ['AA', 'BB', 'zz', 'AA']);

console.log('a stage may require a technique par cannot force (lv.requires)');
{
  const idx = LEVELS.findIndex(l => l.id === 'l26c');
  const play = keys => { loadLevel(idx); for (const k of keys) { if (getS().done) break; handleKey(k); } return getS(); };
  // Registers never win on keystrokes: pasted text lands back in the buffer, so the buffer
  // is free storage and re-ordering beats them. `requires` is what makes the lesson binding.
  const bypass = play(['j','d','d','k','y','y','G','p']);
  check('l26c: the shorter no-register route reaches the target buffer',
    bypass.lines.join('|'), 'save me|keep this|save me');
  check('l26c: but it does NOT complete, because the register was never used',
    bypass.done, false);
  const proper = play(['"','a','y','y','j','d','d','G','"','a','p']);
  check('l26c: the register route completes', proper.done, true);
  const token = play(['"','a','y','y','j','d','d','G','p']);
  check('l26c: naming a register but putting the wrong one does NOT complete',
    [token.lines.join('|'), token.done], ['save me|keep this|junk', false]);
}
{
  const idx = LEVELS.findIndex(l => l.id === 'l27');
  const play = keys => { loadLevel(idx); for (const k of keys) { if (getS().done) break; handleKey(k); } return getS(); };
  const dots = play(['A', ';', '<Esc>', 'j', '.', 'j', '.']);
  check('l27: dot reaches the target buffer but does NOT complete, because no macro was played',
    [dots.lines.join('|'), dots.done], ['alpha;|beta;|gamma;', false]);
  check('l27: playing an unrecorded macro does not count as playing one',
    play(['A', ';', '<Esc>', 'j', '.', 'j', '.', '@', 'a']).done, false);
  check('l27: the macro route completes',
    play(['q', 'a', 'A', ';', '<Esc>', 'j', 'q', '@', 'a', '@', 'a']).done, true);
}

console.log('the finish screen splits an attempt into whole commands');
{
  const commandsOf = keys => { run(['one "two" three four', 'five'], 0, 0, keys); return getS().commands.map(c => c.join('')); };
  check('counts, operators and text objects each stay in one piece',
    commandsOf([...'2wd2w', 'd', 'i', '"', 'g', 'g', 'f', 'x']), ['2w', 'd2w', 'di"', 'gg', 'fx']);
  check('an insert runs to its Esc, a search to its Enter, a selection to its operator',
    commandsOf(['c', 'w', 'h', 'i', '<Esc>', '/', 'f', '<CR>', 'v', 'e', 'd']), ['cwhi<Esc>', '/f<CR>', 'ved']);
  check('dot counts as the one key typed, not the keys it replays',
    commandsOf(['x', '.']), ['x', '.']);
  const wrong = LEVELS.map((lv, i) => {
    if (lv.type === 'free') return null;
    loadLevel(i);
    const before = getS();
    const total = parCommands(i).flat().length;
    return total === lv.par && getS() === before && before.keys === 0 ? null : lv.id;
  }).filter(Boolean);
  check('every par answer shows exactly par keys and leaves the live attempt alone', wrong, []);
}

console.log(failed ? `\n${failed} semantics check(s) FAILED` : '\nall semantics checks passed');
process.exit(failed ? 1 : 0);
