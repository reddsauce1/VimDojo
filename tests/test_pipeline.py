"""Expose the node verification pipeline as a pytest gate.

This project's real gate is four node tools, so pytest is a thin shell over them: a
green pytest here means the whole pipeline is green.

agent-loop 0.2.0 added a `test_command` config key, so this shim is no longer *required*
to gate a JavaScript project. It is kept because it does something a plain command chain
cannot: test_generator_is_a_noop_and_warning_free byte-compares levels.js before and
after regeneration to prove the committed DERIVED is not stale, restoring the file if it
differs. A configured command is judged on exit code alone, which would lose that — and
lose the named failures that say *which* invariant broke.

Runnable without pytest too: `python3 tests/test_pipeline.py`.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

PROJECT_ROOT = Path(__file__).parent.parent.resolve()
LEVELS_JS = PROJECT_ROOT / "public" / "levels.js"


def _run(*args: str) -> "subprocess.CompletedProcess[str]":
    return subprocess.run(
        ["node", *args],
        cwd=str(PROJECT_ROOT),
        capture_output=True,
        text=True,
        timeout=900,
    )


def test_generator_is_a_noop_and_warning_free() -> None:
    """DERIVED must already match what the solutions produce.

    gen-derived.js rewrites public/levels.js in place. If that rewrite changes anything, the
    committed DERIVED is stale relative to the stages' sol — the exact drift the golden
    rule in CLAUDE.md exists to prevent. The file is restored before failing so a red test
    never leaves the working tree modified.
    """
    before = LEVELS_JS.read_bytes()
    result = _run("tools/gen-derived.js")
    after = LEVELS_JS.read_bytes()
    if after != before:
        LEVELS_JS.write_bytes(before)
    assert result.returncode == 0, f"gen-derived.js failed:\n{result.stdout}\n{result.stderr}"
    assert "=== no warnings ===" in result.stdout, (
        "gen-derived.js reported warnings — a stage's solution does something unintended:\n"
        + result.stdout[-2000:]
    )
    assert after == before, (
        "gen-derived.js changed levels.js, so the committed DERIVED is stale. "
        "Run `node tools/gen-derived.js` and commit the result."
    )


def test_every_stage_completes_at_exactly_par() -> None:
    result = _run("tools/test-dojo.js")
    assert result.returncode == 0, f"test-dojo.js failed:\n{result.stdout}\n{result.stderr}"
    assert "135/135 stages complete at exactly par" in result.stdout, (
        "not every stage completes at its par:\n" + result.stdout[-2000:]
    )


def test_engine_survives_random_input() -> None:
    result = _run("tools/fuzz-dojo.js")
    assert result.returncode == 0, f"fuzz-dojo.js crashed:\n{result.stdout}\n{result.stderr}"
    assert "fuzz clean" in result.stdout, result.stdout[-2000:]


def test_intentional_semantics_are_preserved() -> None:
    """The engine's deliberate deviations from naive vim.

    Kept separate from the par gate because the par gate's symptom is misleading: breaking
    `cw` shows up as eight unrelated stages failing, not as "you changed cw".
    """
    result = _run("tools/test-semantics.js")
    assert result.returncode == 0, (
        "an intentional engine behaviour changed. If deliberate, update "
        "tools/test-semantics.js AND CLAUDE.md together:\n" + result.stdout[-3000:]
    )


def test_short_transform_pars_are_still_optimal() -> None:
    """These pars are proven, so a shorter line means the stage or the engine changed.

    Only stages the solver exhausts in a second or so are listed. It exits non-zero if a line
    it claims does not replay in the real engine.
    """
    stages = (
        "l10 l10b l10d l11d l16b l21d l22 l22e l23 l23b l24 l24b l24d l25 l25b l25c"
    ).split()
    result = _run("tools/solve-transforms.js", *stages, "--width", "12000")
    assert result.returncode == 0, (
        f"solve-transforms.js failed:\n{result.stdout}\n{result.stderr}"
    )
    assert f"{len(stages)} proven optimal, 0 beatable, 0 unproven" in result.stdout, (
        "a par that was proven optimal no longer is:\n" + result.stdout[-2000:]
    )


if __name__ == "__main__":
    failures = 0
    for name, fn in sorted(globals().items()):
        if not name.startswith("test_") or not callable(fn):
            continue
        try:
            fn()
            print("ok   " + name)
        except AssertionError as exc:
            failures += 1
            print("FAIL " + name + "\n     " + str(exc).splitlines()[0])
    print(("\n%d check(s) failed" % failures) if failures else "\nall pipeline checks passed")
    sys.exit(1 if failures else 0)
