# Vim Dojo 🥋

An interactive, in-browser vim trainer: 27 belts × five stages (learn → drill → apply →
stretch → golf) = **135 par-scored challenges**, plus an unscored sandbox. It is driven by
a real modal-editing engine written in vanilla JS: normal/insert/replace/visual modes,
operators, motions, counts, text objects, search, named registers, macros, undo/redo and
dot-repeat. It follows real vim closely; the few deliberate differences are asserted in
`tools/test-semantics.js`.

Live at **https://vim.guzzle.town** — create an account to sync your stars across
devices, or play anonymously with progress stored in your browser.

## How scoring works

Every stage has a **par** keystroke count. Finishing earns 1★, finishing within 1.5× par
earns 2★, and matching par earns 3★. Every stage is open from the start, so begin
wherever suits you. Arrow keys are disabled, on principle.

## Running it

```sh
node server.js            # http://127.0.0.1:5010
PORT=8080 node server.js  # custom port
```

No dependencies. The server serves the files in `public/` and a small JSON API for
accounts, progress sync and the leaderboard. Accounts use scrypt-hashed passwords and
httpOnly session cookies; data lives in `data/store.json`. Without an account, progress
stays in your browser's localStorage.

## How stages are authored

Stages in `public/levels.js` (`GROUPS`) store only a start buffer and the intended
**solution keystrokes**. `tools/gen-derived.js` plays each solution through the real
engine and bakes the resulting targets/final buffer and par back into the file — so
every stage is solvable at par by construction.

```sh
node tools/gen-derived.js   # regenerate DERIVED after editing stages (review its report!)
node tools/test-dojo.js     # all 135 stages must complete at exactly par
node tools/fuzz-dojo.js     # random keystrokes, must not crash
node tools/test-semantics.js  # intentional engine behaviour must be unchanged
```

## Deployment

`deploy/com.example.vimdojo.plist` is a template launchd agent for macOS. Replace
`/path/to/VimDojo` and the label with your own, then copy it to `~/Library/LaunchAgents/`.
