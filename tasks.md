# Task Queue

# One task per line. Markers:
#   - [ ]  pending — picked up by scripts/run_queue.py, in file order
#   - [x]  done    — PASS verdict
#   - [~]  failed  — hard fail after the iteration cap
# Blank lines and lines starting with "#" are ignored by the runner.
#
# Run with:
#   .venv/bin/python scripts/run_queue.py --max-iterations 3 --max-seconds 5400
#
# Chaining is the default since agent-loop 0.4.0. Keep it: all three tasks touch the same
# register and key-recording machinery.
#
# Launch with .venv/bin/python, never `python3`. Do not pipe the output through `tail`.
#
# BATCH 4 — registers and macros. Held back from batch 3 because vim's scripted -es mode
# cannot record a macro; `vim -s keyfile` replays keystrokes as if typed and can, so every
# expected value below is measured against real vim 9.1 like every other spec here.
#
# This is the first batch that MODIFIES existing behaviour rather than adding alongside it.
# S.reg is what y, d, p and P already use and 125 stages at exact par depend on. Task 1 must
# leave the unnamed register working exactly as it does today.

- [x] Add named registers to public/engine.js. A `"` followed by a letter a-z selects the register for the next yank, delete or put: `"ay` and `"ad` write into it, `"ap` and `"aP` read from it. Registers are independent of each other and of the unnamed register. The engine currently has a single `S.reg` of shape {text, line}; generalise it to a map keyed by register name while keeping the unnamed register as the default, so that plain `yy`, `dd`, `p` and `P` behave EXACTLY as they do now — 125 stages at exact par and tools/test-semantics.js both depend on that and a regression will be caught, not tolerated. Verified against real vim (measured with `vim -s`): on ['one','two'], `"ayyj"ap` gives ['one','two','one']; on ['one','two','three'], `"addj"ap` gives ['two','three','one']; on ['foo bar'], `"ayw$"ap` gives ['foo barfoo ']; on ['AA','BB','zz'], `"ayyj"byyG"ap"bp` gives ['AA','BB','zz','AA','BB']. Add assertions to tools/test-semantics.js for those four plus one proving plain `yy j p` still duplicates a line into the unnamed register. Do not hand-edit DERIVED or SOLUTIONS in public/levels.js, and leave the full gate green (`.venv/bin/python -m pytest`).

- [x] Add macro recording and playback to public/engine.js. `q` followed by a letter a-z starts recording keystrokes into that register; a bare `q` while recording stops. `@` followed by that letter replays the recorded keystrokes. The engine already records keys for the `.` command via S.recKeys and replays them under an S.replaying flag — reuse that replay path rather than writing a second one. Replayed keystrokes must NOT be counted toward S.keys, exactly as `.` does not count what it replays: `@a` costs the two keystrokes you actually typed, however long the macro is. That matters because par is measured in keystrokes. Verified against real vim (measured with `vim -s`): on ['aa','bb','cc'], `qaxqj@a` gives ['a','b','cc']; on ['a','b','c'], recording `A;<Esc>j` as `qaA;<Esc>jq` then `@a` gives ['a;','b;','c']. Add assertions to tools/test-semantics.js for both, plus one proving `.` still repeats the last change independently of any macro. Do not hand-edit DERIVED or SOLUTIONS in public/levels.js, and leave the full gate green.

- [x] Add `@@` and a count for macro playback to public/engine.js. `@@` replays the most recently played macro register, and `{n}@a` plays register a n times. Both build on the playback added in the previous task. As with `@a`, replayed keystrokes are not counted toward S.keys — `2@a` costs three keystrokes regardless of the macro's length. Verified against real vim (measured with `vim -s`): on ['aa','bb','cc'], `qaxqj@aj@@` gives ['a','b','c']; on ['aa','bb','cc','dd'], `qaxqj2@a` gives ['a','','cc','dd'] — note the second line is emptied because x runs twice on a two-character line. Add assertions to tools/test-semantics.js for both, plus one confirming `@@` before any macro has been played is a no-op rather than an error. Do not hand-edit DERIVED or SOLUTIONS in public/levels.js, and leave the full gate green.
