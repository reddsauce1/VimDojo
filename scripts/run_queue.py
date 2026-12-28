#!/usr/bin/env python3
"""
run_queue.py — a simple task queue runner for agent-loop.

Reads tasks.md (at the project root), finds the first unchecked task, calls
eval_loop.run() with the problem statement, then marks the task:

    - [ ]  unchecked  ->  - [x]  on PASS
                          - [~]  on hard FAIL (MAX_ITERATIONS reached)

An INTERRUPTED verdict (Ctrl+C during a run) leaves the task unchecked and
stops the queue, so an aborted task is not consumed.

The runner loops until every task is marked or the user presses Ctrl+C.

DB logging is inherited for free: eval_loop.run() already logs each run to
eval_loop_db (log_run_start / log_iteration / finalize_run). Nothing extra is
needed here.

--rescue mode: instead of running the queue, find the most recent
eval-loop/failed/* branch (by committer date), cherry-pick its changed files
onto main, run pytest, and — only if green — commit locally and flip the last
`- [~]` (failed) task in tasks.md to `- [x]`. On red, main is rolled back to
pristine and the failed branch is preserved for inspection. The commit is
local-only (never pushed) and the failed branch is never deleted, consistent
with the "never auto-merge or auto-push" workflow.

--prune N mode: instead of running the queue, delete run-log rows older than N
days and exit. Both retention windows are pruned with the same N here
(eval_loop_db.prune_runs and eval_loop_db.prune_graph_runs keep them
independent on purpose — graph history is cheap to keep and outlives the
per-iteration transcripts). tasks.md is not read, written, or created.

Stdlib only. Portable across macOS and Linux. Idempotent: re-running after all
tasks are marked is a no-op, a second --rescue of an already-rescued branch is
a clean no-op, and a second --prune of the same window deletes nothing.
"""

from __future__ import annotations

import argparse
import os
import subprocess
import re
import sys
import tempfile
import time
from pathlib import Path

# Make `import eval_loop` resolve regardless of the current working directory,
# mirroring how eval_loop.py imports eval_loop_db from the same scripts/ dir.
SCRIPTS_DIR = Path(__file__).parent.resolve()
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

PROJECT_ROOT = SCRIPTS_DIR.parent
DEFAULT_TASKS_FILE = PROJECT_ROOT / "tasks.md"

# Line-prefix markers. Trailing space is part of the marker so the problem
# statement that follows is preserved exactly.
UNCHECKED = "- [ ] "
DONE = "- [x] "
FAILED = "- [~] "

# Default contents written when tasks.md is missing, so the runner is safe to
# invoke in a fresh checkout (idempotent / self-bootstrapping).
#
# It contains NO pending tasks, deliberately. This file previously shipped
# three real ones -- "add a --version flag to scripts/eval_loop.py", a
# docstring-coverage check, a prune helper for eval_loop_db. Those are
# agent-loop's own backlog, naming agent-loop's own files. Installed into
# another project and run without a hand-written tasks.md, the loop would
# start implementing agent-loop features inside someone else's codebase --
# and by now two of the three are already done here, so it would have been
# reimplementing finished work, in the wrong repo, with an evaluator that had
# no way to know the task was nonsense.
#
# The example below is a comment. The runner ignores anything starting with
# "#", so it teaches the format without queueing anything.
STUB_TASKS = """# Task Queue
#
# One task per line. Markers:
#   - [ ]  pending — picked up by scripts/run_queue.py, in file order
#   - [x]  done    — PASS verdict
#   - [~]  failed  — hard fail after the iteration cap
# Blank lines and lines starting with "#" are ignored by the runner.
#
# Run it with the interpreter that has pytest installed: the gate runs the
# suite with whatever launched the queue, so a bare `python3` on macOS (3.9,
# no pytest) will be refused at startup.
#
#   .venv/bin/python scripts/run_queue.py --max-iterations 3 --max-seconds 1800
#
# Bound the first runs. At the default of 10 iterations a single task can run
# for over an hour unattended.
#
# Add tasks below, one per line, each a concrete change with its tests. For
# example -- delete the leading "#" to queue it:
#
# - [ ] add a --colour flag to the CLI that disables ANSI output, with tests in tests/test_cli.py
"""


def read_tasks(tasks_file) -> list[str]:
    """Return the raw lines of tasks.md (without trailing newlines).

    Comments and blank lines are preserved so that rewrites are lossless.
    """
    text = Path(tasks_file).read_text()
    return text.splitlines()


def write_tasks(tasks_file, lines: list[str]) -> None:
    """Atomically write the lines back to tasks.md.

    Writes to a temp file in the same directory then os.replace()s it into
    place, so a Ctrl+C mid-write cannot corrupt tasks.md.
    """
    tasks_file = Path(tasks_file)
    text = "\n".join(lines)
    if text and not text.endswith("\n"):
        text += "\n"
    fd, tmp_path = tempfile.mkstemp(
        dir=str(tasks_file.parent), prefix=".tasks-", suffix=".tmp"
    )
    try:
        with os.fdopen(fd, "w") as f:
            f.write(text)
        os.replace(tmp_path, tasks_file)
    except BaseException:
        # Clean up the temp file on any failure/interrupt.
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def find_next_unchecked(lines: list[str]):
    """Return (index, problem_statement) of the first unchecked task.

    Returns None when there are no more unchecked tasks.
    """
    for i, line in enumerate(lines):
        if line.startswith(UNCHECKED):
            problem = line[len(UNCHECKED):].strip()
            if problem:
                return i, problem
    return None


def mark_task(lines: list[str], index: int, marker: str,
              from_marker: str = UNCHECKED) -> list[str]:
    """Replace the `from_marker` prefix on lines[index] with `marker`.

    The problem text after the prefix is left untouched. Other lines are
    unchanged. Returns the (mutated) list for convenience. `from_marker`
    defaults to UNCHECKED to preserve the original behaviour.
    """
    line = lines[index]
    if line.startswith(from_marker):
        lines[index] = marker + line[len(from_marker):]
    return lines


def pending_tasks(lines: list[str]) -> list[str]:
    """Return the problem statements of all unchecked tasks, in order."""
    out = []
    for line in lines:
        if line.startswith(UNCHECKED):
            problem = line[len(UNCHECKED):].strip()
            if problem:
                out.append(problem)
    return out


def _counts(lines: list[str]):
    done = sum(1 for ln in lines if ln.startswith(DONE))
    failed = sum(1 for ln in lines if ln.startswith(FAILED))
    remaining = sum(
        1 for ln in lines
        if ln.startswith(UNCHECKED) and ln[len(UNCHECKED):].strip()
    )
    return done, failed, remaining


def _alias_suggestion(tasks_file) -> str:
    """Build a shell alias suggestion using a project-relative script path."""
    try:
        script_rel = Path(__file__).resolve().relative_to(PROJECT_ROOT)
    except ValueError:
        script_rel = Path(__file__).resolve()
    # sys.executable, not a bare "python3": the gate runs pytest with whatever
    # interpreter launched the queue, and on macOS `python3` is the system 3.9
    # with no pytest. Suggesting it would hand the user the exact trap the
    # startup guard exists to catch.
    return (
        "Tip: add a shell alias so you can start the queue from anywhere.\n"
        f"  alias runqueue='{sys.executable} {PROJECT_ROOT / script_rel}'\n"
        "Add it to ~/.bashrc or ~/.zshrc, then run:  runqueue"
    )


def _locate_pending(lines: list[str], problem: str):
    """Index of the first unchecked line whose problem text == problem, else None."""
    for i, line in enumerate(lines):
        if line.startswith(UNCHECKED) and line[len(UNCHECKED):].strip() == problem:
            return i
    return None


def _commit_marker(tasks_file, problem: str) -> None:
    """Commit the tasks.md marker so the tree is clean for the next task.

    Marking a task dirties a tracked file, and eval_loop.run() cuts each
    feature branch with `git checkout -b <branch> <base>`, which git refuses
    when a dirty tracked file differs between HEAD and that base. Without this,
    a queue started from any branch other than the base crashes on its *second*
    task — the first one marks tasks.md, and the next one cannot branch.

    Local only, never pushed, matching --rescue. Best-effort: failing to record
    queue bookkeeping must not stop the queue, but it is never silent.
    """
    result = _git(["add", "--", str(tasks_file)], check=False)
    if result.returncode != 0:
        print(f"  [queue warning] could not stage {tasks_file}: "
              f"{result.stderr.strip()}")
        return
    if _git(["diff", "--cached", "--quiet", "--", str(tasks_file)],
            check=False).returncode == 0:
        return  # nothing staged (e.g. tasks.md is untracked or outside the repo)
    result = _git(["commit", "-m", f"queue: {problem[:60]}"], check=False)
    if result.returncode != 0:
        print(f"  [queue warning] could not commit the task marker: "
              f"{result.stderr.strip()}")


def _mark_and_write(tasks_file, problem: str, marker: str) -> bool:
    """Re-read fresh, locate the pending task by text, mark it, and persist.

    Re-reading before each mark means manual edits during the run are not
    clobbered. Returns True if the task was marked, False if its line
    changed/vanished during the run.
    """
    lines = read_tasks(tasks_file)
    located = _locate_pending(lines, problem)
    if located is None:
        print("  [warning] task line changed during run — not marking.")
        return False
    mark_task(lines, located, marker)
    write_tasks(tasks_file, lines)
    _commit_marker(tasks_file, problem)
    return True


def _log_crash(problem: str) -> None:
    """Best-effort record of a queue-level crash to eval_loop_db.

    eval_loop.run() logs its own runs, but if run_fn raises before/around
    returning that logging may never happen, so record the crash here. Fully
    guarded: logging must never abort the queue.
    """
    try:
        import eval_loop_db
        rid = eval_loop_db.log_run_start(problem, "queue-crash")
        eval_loop_db.finalize_run(rid, "CRASH", 0.0)
    except Exception as e:
        # Still swallowed -- the queue must keep going -- but never silently.
        # A bare `except: pass` here hid the fact that crash records were being
        # lost, which is exactly the history you need after a crashing run.
        print(f"  [db warning] could not record the crash: {e!r}")


def run_queue(tasks_file, run_fn, max_seconds: float | None = None,
              chain: bool = True, branch_name_fn=None) -> int:
    """Process tasks one at a time until none remain or the user interrupts.

    `run_fn(problem)` must return a verdict string: "PASS", "FAIL", or
    "INTERRUPTED". Returns a process exit code.

    `chain` (the default) cuts each task from the previous *passing* task's
    branch, so a batch accumulates on one line of work.

    It defaults on because the alternative is not a neutral trade here. The
    loop never merges, so main only ever receives the `queue:` marker commits
    and stays frozen for the whole run — "cut from main" therefore means "cut
    from the state before any of this work existed", and every task after the
    first is blind to its predecessors by construction. Five tasks adding cases
    to one switch statement produced four guaranteed merge conflicts, found at
    merge time rather than edit time.

    Turning it off costs coupling: a task built on an earlier one cannot be
    discarded alone. That only bites for work which passed both the gate and
    the evaluator and was still rejected by a human, since the chain already
    refuses to advance past a failure. Use `chain=False` for a genuinely
    unrelated backlog, where separate branches are worth the collisions.

    run_graph.py's sequential mode has always chained for the same reason; a
    graph is the better tool when the dependencies are real enough to declare.

    When chaining, `branch_name_fn(problem)` supplies the branch name up front:
    run() returns only a verdict, and make_branch_name() folds in the current
    HEAD hash, so the name cannot be recomputed afterwards.

    `max_seconds` caps the whole queue and is checked *between* tasks, matching
    run_graph's --max-seconds. A task already running is never interrupted:
    killing a generator mid-edit would leave the branch in a state no later
    step could reason about. The task that would have started next is left
    unchecked, so nothing is consumed by the stop.

    Bounding the queue matters more than bounding a graph. A single task can
    reach MAX_ITERATIONS, and measured iterations on this project average ~400s
    — so one task is up to ~66 minutes and a queue of five is over five hours,
    with nothing but Ctrl+C able to stop it.
    """
    started = time.monotonic()
    base = "main"
    last_branch = None

    if chain and branch_name_fn is None:
        raise ValueError("chain=True requires branch_name_fn")

    def _report_chain():
        """Name the accumulated branch, on every exit path.

        A chained run produces one branch holding everything, not one per task,
        so saying which is the difference between a reviewable result and a
        hunt through `git branch`.
        """
        if chain and last_branch:
            print(f"\nAll passing work is on: {last_branch}")
            print(f"Review:  git diff main...{last_branch}")

    try:
        while True:
            # Re-read fresh each iteration so manual edits between runs are
            # respected and progress persists even if the process dies.
            lines = read_tasks(tasks_file)
            nxt = find_next_unchecked(lines)
            if nxt is None:
                done, failed, _ = _counts(lines)
                print(f"\nNothing to do — all tasks are marked "
                      f"({done} done, {failed} failed).")
                _report_chain()
                return 0

            index, problem = nxt

            # Checked here rather than after the run: the point is to decide
            # whether to *start* another task, and the elapsed time only tells
            # you that before you commit to one.
            if max_seconds is not None:
                elapsed = time.monotonic() - started
                if elapsed >= max_seconds:
                    print(f"\nBudget of {max_seconds:.0f}s reached after "
                          f"{elapsed:.0f}s — stopping before the next task.")
                    print("The task below was NOT started and is still pending:")
                    print(f"  {problem[:100]}")
                    break

            done, failed, remaining = _counts(lines)
            print(f"\n{'#'*60}")
            print(f"# Task {done + failed + 1} (line {index + 1}), "
                  f"{remaining} remaining")
            print(f"# {problem}")
            print(f"{'#'*60}")

            try:
                if chain:
                    branch = branch_name_fn(problem)
                    print(f"# base:   {base}")
                    print(f"# branch: {branch}")
                    verdict = run_fn(problem, base_branch=base, branch=branch)
                else:
                    verdict = run_fn(problem)
            except Exception as e:
                # One crashing task must not nuke the whole queue. Deliberate
                # policy: treat an unhandled crash as a hard fail ([~]) and keep
                # going so the queue still makes progress. KeyboardInterrupt is a
                # BaseException (not Exception), so it is NOT caught here — it
                # propagates to the outer handler and stops the queue cleanly.
                print(f"\n[ERROR] run_fn crashed on task:\n  {problem}\n  {e!r}")
                _log_crash(problem)
                if _mark_and_write(tasks_file, problem, FAILED):
                    print(f"  Marked as FAILED (crashed): {problem}")
                continue

            # Explicit, total mapping from verdict -> action. Only the two
            # sentinels below are ever written to disk; INTERRUPTED stops the
            # queue cleanly; anything else is treated as a bug and halts the
            # queue LOUDLY without guessing (never auto-mark as failed).
            if verdict == "INTERRUPTED":
                print("\nRun was interrupted — leaving task unchecked and "
                      "stopping the queue.")
                break

            if verdict == "PASS":
                marker = DONE
            elif verdict == "FAIL":
                marker = FAILED
            else:
                # None, an unknown string, or an unexpected type. We refuse to
                # invent a result: leave the task unchecked and halt so a human
                # can investigate. This is the only non-zero exit path.
                print(f"\n[ERROR] Unexpected verdict {verdict!r} from run_fn "
                      f"for task:\n  {problem}")
                print("Expected one of: PASS, FAIL, INTERRUPTED. "
                      "Halting the queue; task left unchecked.")
                lines = read_tasks(tasks_file)
                done, failed, remaining = _counts(lines)
                print(f"\nQueue summary: {done} done, {failed} failed, "
                      f"{remaining} remaining.")
                return 2

            # The chain advances only on a pass, so a failed task's work is
            # never folded into everything after it.
            if chain and verdict == "PASS":
                base = branch
                last_branch = branch

            if _mark_and_write(tasks_file, problem, marker):
                print(f"  Marked as {'DONE' if marker == DONE else 'FAILED'}: "
                      f"{problem}")

    except KeyboardInterrupt:
        print("\n\nInterrupted — the in-flight task was left unchecked.")

    lines = read_tasks(tasks_file)
    done, failed, remaining = _counts(lines)
    print(f"\nQueue summary: {done} done, {failed} failed, "
          f"{remaining} remaining.")
    _report_chain()
    return 0


def _ensure_tasks_file(tasks_file) -> None:
    """Create tasks.md with placeholder tasks if it doesn't exist."""
    tasks_file = Path(tasks_file)
    if not tasks_file.exists():
        print(f"tasks.md not found at {tasks_file} — creating a stub with "
              "example tasks.")
        tasks_file.write_text(STUB_TASKS)


# -- rescue mode ----------------------------------------------------------------

# Paths never cherry-picked onto main by --rescue. Mirrors the exclusion list
# in eval_loop.commit_iteration() (kept as a local copy on purpose: rescue must
# work without importing eval_loop, which reads CLAUDE.md/rubric at import
# time). Purely defensive — these should never land on failed branches anyway.
RESCUE_EXCLUDE = (
    ".claude/agents/evaluator_rubric.md",
)

FAILED_BRANCH_PREFIX = "eval-loop/failed/"


def _git(args: list[str], check: bool = True, cwd=None) -> subprocess.CompletedProcess:
    """Local git wrapper (mirrors eval_loop.git(), without importing it).

    `cwd` defaults to the project root; tests pass a throwaway repo instead.
    """
    return subprocess.run(
        ["git"] + list(args),
        capture_output=True,
        text=True,
        cwd=str(cwd if cwd is not None else PROJECT_ROOT),
        check=check,
    )


def find_latest_failed_branch(cwd=None):
    """Return the most recent eval-loop/failed/* branch name, or None.

    "Most recent" means highest committer date, via git for-each-ref.
    """
    result = _git(
        ["for-each-ref", "--sort=-committerdate",
         "--format=%(refname:short)", f"refs/heads/{FAILED_BRANCH_PREFIX}"],
        check=False, cwd=cwd,
    )
    for line in result.stdout.splitlines():
        line = line.strip()
        if line:
            return line
    return None


def changed_files(branch: str, cwd=None) -> list[tuple[str, str]]:
    """Return [(status, path)] the branch changed relative to its merge base.

    Uses the three-dot diff (main...branch) so only the branch's own changes
    are picked up, even after main has moved on. Statuses are collapsed to a
    single letter; renames become a delete of the old path plus an add of the
    new path. Infrastructure paths (RESCUE_EXCLUDE) are filtered out.
    """
    result = _git(["diff", "--name-status", f"main...{branch}"], cwd=cwd)
    out = []
    for line in result.stdout.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t")
        status = parts[0]
        if status[:1] in ("R", "C") and len(parts) == 3:
            # Rename/copy: old path, new path. A rename is a delete + an add;
            # a copy only adds the new path.
            if status[:1] == "R":
                out.append(("D", parts[1]))
            out.append(("A", parts[2]))
        else:
            out.append((status[:1], parts[1]))
    return [(s, p) for s, p in out if p not in RESCUE_EXCLUDE]


def mark_last_failed_done(tasks_file) -> bool:
    """Flip the last `- [~]` (failed) line in tasks.md to `- [x]` (done).

    Re-reads the file fresh and persists atomically via write_tasks().
    Returns True if a line was flipped, False (with a warning) if no failed
    line exists — which makes a second call a clean no-op.
    """
    lines = read_tasks(tasks_file)
    last = None
    for i, line in enumerate(lines):
        if line.startswith(FAILED):
            last = i
    if last is None:
        print("  [warning] no failed (- [~]) task in tasks.md — nothing to mark.")
        return False
    mark_task(lines, last, DONE, from_marker=FAILED)
    write_tasks(tasks_file, lines)
    return True


def _run_tests(cwd) -> bool:
    """Run pytest in `cwd`, streaming output. Green iff exit code 0."""
    result = subprocess.run([sys.executable, "-m", "pytest"], cwd=str(cwd))
    return result.returncode == 0


def run_rescue(tasks_file, repo_dir=None, pytest_fn=None) -> int:
    """Cherry-pick the most recent eval-loop/failed/* branch onto main.

    Applies the branch's changed files onto main, runs pytest, and on green
    commits (locally — never pushed) and flips the last failed task in
    tasks.md to done. On red, main is rolled back and the failed branch is
    preserved for inspection. The failed branch is never deleted.

    `pytest_fn` (a zero-arg callable returning True for green) is injectable
    for tests; the default runs `python -m pytest` in the repo.

    Exit codes: 0 = rescued or idempotent no-op, 1 = no failed branch /
    dirty tree / pytest red / git error.
    """
    repo_dir = Path(repo_dir) if repo_dir is not None else PROJECT_ROOT
    if pytest_fn is None:
        pytest_fn = lambda: _run_tests(repo_dir)  # noqa: E731

    branch = find_latest_failed_branch(cwd=repo_dir)
    if branch is None:
        print(f"No {FAILED_BRANCH_PREFIX}* branches found — nothing to rescue.")
        return 1

    if _git(["status", "--porcelain"], cwd=repo_dir).stdout.strip():
        print("Working tree is dirty — commit or stash your changes before "
              "running --rescue. Nothing was modified.")
        return 1

    original_branch = _git(
        ["rev-parse", "--abbrev-ref", "HEAD"], cwd=repo_dir
    ).stdout.strip()

    def _restore_original():
        if original_branch and original_branch != "main":
            _git(["checkout", original_branch], check=False, cwd=repo_dir)

    print(f"Rescuing from branch: {branch}")

    try:
        _git(["checkout", "main"], cwd=repo_dir)
        files = changed_files(branch, cwd=repo_dir)

        added_paths = []  # paths that did not exist on main (for rollback)
        for status, path in files:
            if status == "D":
                _git(["rm", "-q", "--ignore-unmatch", "--", path],
                     check=False, cwd=repo_dir)
            else:
                if not (repo_dir / path).exists():
                    added_paths.append(path)
                _git(["checkout", branch, "--", path], cwd=repo_dir)

        if not _git(["status", "--porcelain"], cwd=repo_dir).stdout.strip():
            print("Nothing to apply — already rescued.")
            mark_last_failed_done(tasks_file)
            return 0

        print("Applied files:")
        for status, path in files:
            print(f"  {status}  {path}")

        print("Running pytest ...")
        if not pytest_fn():
            print("pytest is RED — rolling back main. The failed branch "
                  f"{branch} is preserved for inspection.")
            _git(["reset", "--hard", "HEAD"], cwd=repo_dir)
            if added_paths:
                _git(["clean", "-fd", "--"] + added_paths,
                     check=False, cwd=repo_dir)
            _restore_original()
            return 1

        print("pytest is GREEN — committing rescue to main (local only).")
        # Everything is already staged: `git checkout <branch> -- <path>`
        # updates the index as well as the working tree, and `git rm` stages
        # the deletion. No extra `git add` is needed (and `add -A -- <deleted
        # path>` would fail: the pathspec matches nothing).
        if _git(["diff", "--cached", "--quiet"],
                check=False, cwd=repo_dir).returncode != 0:
            _git(["commit", "-m", f"rescue: cherry-pick from {branch}"],
                 cwd=repo_dir)
        mark_last_failed_done(tasks_file)
        print(f"Rescued {branch} onto main. Review with `git diff main~1` — "
              "the commit is local; the failed branch was not deleted.")
        return 0

    except subprocess.CalledProcessError as e:
        print(f"[ERROR] git command failed during rescue: {e}\n"
              f"{(e.stderr or '').strip()}")
        _git(["reset", "--hard", "HEAD"], check=False, cwd=repo_dir)
        _restore_original()
        return 1


def _version() -> str:
    """The agent-loop version, read without importing eval_loop.

    eval_loop reads the project context and initialises the run log at import
    time, which is far too much work for `--version`.
    """
    text = (SCRIPTS_DIR / "eval_loop.py").read_text()
    match = re.search(r'^__version__ = "([^"]+)"', text, re.MULTILINE)
    return match.group(1) if match else "unknown"


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="Run queued tasks from tasks.md through the eval loop."
    )
    parser.add_argument(
        "--version", action="version", version=f"agent-loop {_version()}",
        help="Print the agent-loop version and exit.",
    )
    parser.add_argument(
        "--tasks",
        default=str(DEFAULT_TASKS_FILE),
        help="Path to the tasks file (default: tasks.md at the project root).",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--dry-run",
        action="store_true",
        help="List pending tasks without executing anything.",
    )
    mode.add_argument(
        "--rescue",
        action="store_true",
        help="Cherry-pick the most recent eval-loop/failed/* branch onto "
             "main, run pytest, and if green commit (locally) and mark the "
             "last failed task done. The failed branch is never deleted.",
    )
    mode.add_argument(
        "--prune",
        type=int,
        metavar="N",
        default=None,
        help="Delete runs and graph runs older than N days from the run log, "
             "print how many of each were deleted, and exit without running "
             "the queue. The run log and its schema are created if absent, so "
             "pruning a checkout that has never run reports 0 and 0.",
    )
    # Not in the mutually exclusive group: these bound a real queue run rather
    # than replacing it.
    parser.add_argument(
        "--max-seconds",
        type=float,
        default=None,
        metavar="S",
        help="Wall-clock budget for the whole queue, checked between tasks. A "
             "task already running is never interrupted, and the one that "
             "would have started next stays pending.",
    )
    parser.add_argument(
        "--no-chain",
        dest="chain",
        action="store_false",
        help="Cut every task from main instead of from the previous passing "
             "task's branch. Only right for a genuinely unrelated backlog: the "
             "loop never merges, so main stays frozen for the whole run and "
             "each task is then blind to the ones before it. Tasks touching "
             "shared code will collide at merge time. The upside is that each "
             "task lands on its own branch and can be discarded alone.",
    )
    parser.set_defaults(chain=True)
    parser.add_argument(
        "--max-iterations",
        type=int,
        default=None,
        metavar="N",
        help="Cap iterations per task for this run, overriding "
             "loop.config.json. This is the per-task ceiling: --max-seconds "
             "cannot stop a task that has already started.",
    )
    args = parser.parse_args(argv)

    # Rejected up front rather than left to prune_runs()'s own ValueError: that
    # would raise between the two prunes, leaving the run log half-processed.
    if args.prune is not None and args.prune < 0:
        parser.error("--prune N requires N >= 0")
    if args.max_seconds is not None and args.max_seconds <= 0:
        parser.error("--max-seconds S requires S > 0")
    if args.max_iterations is not None and args.max_iterations < 1:
        parser.error("--max-iterations N requires N >= 1")

    tasks_file = Path(args.tasks)

    # Handled before _ensure_tasks_file(): pruning the SQLite run log has
    # nothing to do with the queue, and a DB maintenance command that writes a
    # stub tasks.md as a side effect would be surprising. `is not None`, not a
    # truthiness test — `--prune 0` is a legal window meaning "everything".
    if args.prune is not None:
        # Lazy, like the deferred `import eval_loop` below, so --help stays cheap.
        import eval_loop_db

        # Neither prune helper creates its own tables, and _connect() makes the
        # file but not the schema — without this, pruning a checkout that has
        # never completed a run raises "no such table" instead of reporting 0.
        eval_loop_db.init_db()
        deleted_runs = eval_loop_db.prune_runs(args.prune)
        deleted_graph_runs = eval_loop_db.prune_graph_runs(args.prune)
        # Both helpers take a day *window* (cutoff = now - timedelta(days=N))
        # and delete rows started before it, which is what makes "older than N
        # day(s)" the accurate phrasing rather than a keep-last-N count.
        print(f"Pruned {deleted_runs} run(s) older than {args.prune} day(s).")
        print(f"Pruned {deleted_graph_runs} graph run(s) older than "
              f"{args.prune} day(s).")
        return 0

    _ensure_tasks_file(tasks_file)

    if args.rescue:
        return run_rescue(tasks_file)

    print(_alias_suggestion(tasks_file))

    if args.dry_run:
        lines = read_tasks(tasks_file)
        pending = pending_tasks(lines)
        if not pending:
            print("\nNo pending tasks.")
            return 0
        print(f"\n{len(pending)} pending task(s):")
        for n, problem in enumerate(pending, 1):
            print(f"  {n}. {problem}")
        return 0

    # Import here so --dry-run and --help work without a full eval_loop setup
    # (eval_loop.py reads CLAUDE.md / rubric at import time).
    import eval_loop

    # Guard once, up front. Checking inside eval_loop.run() would force "your
    # tree was dirty" to be expressed as a task verdict, marking the task [~]
    # for something unrelated to it. --rescue already guards the same way.
    eval_loop.enable_line_buffering()
    if not eval_loop.python_is_supported():
        print(eval_loop.python_version_message(), file=sys.stderr)
        return 1
    if not eval_loop.pytest_is_available():
        print(eval_loop.PYTEST_MISSING_MESSAGE.format(interpreter=sys.executable),
              file=sys.stderr)
        return 1
    if eval_loop.working_tree_is_dirty():
        print(eval_loop.DIRTY_TREE_MESSAGE, file=sys.stderr)
        return 1

    if args.max_iterations is not None:
        # MAX_ITERATIONS is module-level config read by run() and interpolated
        # into the generator prompt, so overriding it here is what the flag
        # means. Announced, because silently changing the loop's budget is the
        # kind of thing you want to see in the log of an unattended run.
        print(f"Capping iterations per task at {args.max_iterations} "
              f"(config default {eval_loop.MAX_ITERATIONS}).")
        eval_loop.MAX_ITERATIONS = args.max_iterations

    pending = pending_tasks(read_tasks(tasks_file))
    if args.max_seconds is None and len(pending) > 1:
        # State the exposure rather than let it be discovered. Measured
        # iterations on this project average ~400s.
        worst = len(pending) * eval_loop.MAX_ITERATIONS
        print(f"\nNo --max-seconds set: {len(pending)} tasks x up to "
              f"{eval_loop.MAX_ITERATIONS} iterations = {worst} iterations "
              f"worst case, unattended.")

    return run_queue(tasks_file, eval_loop.run, max_seconds=args.max_seconds,
                     chain=args.chain,
                     branch_name_fn=eval_loop.make_branch_name)


if __name__ == "__main__":
    sys.exit(main())
