# Vim Dojo 🥋

An interactive, in-browser vim trainer. Sixteen belts × five stages (learn → drill →
apply → stretch → golf) = **80 par-scored challenges**, driven by a real modal-editing
engine written in vanilla JS: normal/insert/visual modes, operators (`d c y`), motions,
counts, registers, text objects, search, undo/redo, and dot-repeat. Everything you learn
transfers 1:1 to real vim.

Live at **https://vim.guzzle.town** — create an account to sync your stars across
devices, or play anonymously with progress stored in your browser.

## How scoring works

Every stage has a **par** keystroke count. Finishing earns 1★; matching par earns 3★.
Clearing stage 3 of a belt unlocks the next belt; stages 4–5 are optional mastery.
Arrow keys are disabled, on principle.

## Running it

```sh
node server.js            # http://127.0.0.1:5010
PORT=8080 node server.js  # custom port
```

No dependencies. The server serves `public/index.html` and a small JSON API
(`/api/register|login|logout|me|progress`). Accounts use scrypt-hashed passwords and
httpOnly session cookies; data lives in `data/store.json`. The game is fully playable
without the API — open `public/index.html` and progress stays in localStorage.

## How stages are authored

Stages in `public/index.html` (`GROUPS`) store only a start buffer and the intended
**solution keystrokes**. `tools/gen-derived.js` plays each solution through the real
engine and bakes the resulting targets/final buffer and par back into the file — so
every stage is solvable at par by construction.

```sh
node tools/gen-derived.js   # regenerate DERIVED after editing stages (review its report!)
node tools/test-dojo.js     # all 80 stages must complete at exactly par
node tools/fuzz-dojo.js     # 85k random keystrokes, must not crash
```

## Deployment

`deploy/com.example.vimdojo.plist` is a template launchd agent for macOS. Replace
`/path/to/VimDojo` and the label with your own, then copy it to `~/Library/LaunchAgents/`.
