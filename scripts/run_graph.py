#!/usr/bin/env python3
"""
run_graph.py — run a task graph through the eval loop.

A sibling of run_queue.py, not a replacement for eval_loop.py. run_queue.py is
a linear chain of independent tasks; run_graph.py is the same idea with
declared dependencies, so nodes run in an order that respects them and each
node is told what its upstream nodes actually built.

    python3 scripts/run_graph.py graph.json
    python3 scripts/run_graph.py graph.json --dry-run   # order + diagram, no tokens

eval_loop.run() is the node primitive: it takes a problem, isolates it on a
branch cut from a base, logs itself to SQLite, and returns a verdict. This
file adds ordering, upstream context, and accounting on top.

Branch topology:
    Sequential (--max-workers 1, the default) -- nodes run one at a time, each
    cut from the previous passing node's branch, so work accumulates along one
    chain and the final branch holds everything.

    Parallel (--max-workers N) -- nodes are grouped into dependency levels. A
    level's nodes are mutually independent, so they are cut from a shared base
    and run concurrently, each in its own git worktree; afterwards the passing
    siblings are merged into an integration branch that becomes the next
    level's base. A level of one node skips the merge and just advances the
    chain, so a linear graph behaves identically in both modes.

    The sequential path is kept rather than folded into the parallel one
    because it is strictly better when there is no concurrency to exploit: a
    later node builds *on* an earlier node's work instead of beside it, so two
    nodes touching the same file cooperate instead of conflicting at merge.

    Either way, a node's evaluator diff is taken against its own base, so it is
    judged on its own changes rather than on everything upstream built -- that
    is what eval_loop.get_diff(base=...) exists for.

Upstream context:
    A node is told which files its dependencies changed, read from
    `git diff --name-only <base>...<branch>`. That is a fact about the repo,
    not an agent's summary of its own work. Passing prose forward would make
    every downstream node inherit an upstream node's claims.

Budget:
    --max-seconds caps the whole graph, checked between nodes. A graph is N
    times a single run, unattended, so an unbounded one is a spend amplifier.
    Nodes are never interrupted mid-run; the cap decides whether to start the
    next one.

Never auto-merges and never pushes, consistent with the rest of the project:
a green graph leaves a branch for review.

Stdlib only. Portable across macOS and Linux.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import contextlib
import shutil
import re
import sys
import tempfile
import time
from pathlib import Path

SCRIPTS_DIR = Path(__file__).parent.resolve()
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import graph_config  # noqa: E402

PROJECT_ROOT = SCRIPTS_DIR.parent

# Node outcomes. PASS/FAIL/INTERRUPTED come straight from eval_loop.run().
# SKIPPED is this module's, for a node whose upstream did not pass. CONFLICT
# is a node that passed on its own branch but would not merge back into its
# level -- the work is real and preserved, it just does not combine.
SKIPPED = "SKIPPED"
CONFLICT = "CONFLICT"


def node_branch_name(graph_name: str, node_name: str, short_hash: str) -> str:
    """Branch for one node: eval-loop/graph/{graph}/{node}-{hash}.

    Computed here rather than by eval_loop.make_branch_name() so the runner
    knows the name up front -- the next node needs it as a base, and the
    context block needs it to read the file list back out. The `graph/`
    segment keeps these out of the way of run_queue's `eval-loop/*` branches
    and of --rescue, which only looks at `eval-loop/failed/*`.
    """
    return f"eval-loop/graph/{graph_name}/{node_name}-{short_hash}"


def changed_files(base: str, branch: str, git_fn) -> list[str]:
    """Files the branch changed relative to its base, as a plain list.

    Three-dot, so this is the branch's own work rather than everything that
    happened on base since. This is what gets handed downstream: a file list
    is checkable, an agent's description of what it did is not.
    """
    result = git_fn(["diff", "--name-only", f"{base}...{branch}"], check=False)
    return [line.strip() for line in result.stdout.splitlines() if line.strip()]


def build_context(node_name: str, graph: dict, results: dict) -> str:
    """Render the upstream block prepended to a node's task.

    Only completed dependencies contribute. Nodes whose dependency was skipped
    or failed under on_fail="continue" are told so explicitly -- silence there
    would let a node assume work exists that does not.
    """
    deps = graph["nodes"][node_name]["depends_on"]
    if not deps:
        return ""

    lines = ["UPSTREAM WORK ALREADY ON THIS BRANCH — do not redo it:"]
    for dep in sorted(deps):
        record = results.get(dep)
        if record is None or record["verdict"] == SKIPPED:
            lines.append(f"- {dep}: did not run.")
            continue
        if record["verdict"] != "PASS":
            lines.append(
                f"- {dep}: FAILED. Its partial work may be on the branch; "
                f"verify before relying on it."
            )
        files = record.get("files") or []
        if files:
            lines.append(f"- {dep} ({record['verdict']}) changed: {', '.join(files)}")
        else:
            lines.append(f"- {dep} ({record['verdict']}) changed no files.")
    return "\n".join(lines) + "\n\n"


def blocked_by(node_name: str, graph: dict, results: dict) -> str | None:
    """Name of an upstream node that stops this one, or None.

    A dependency blocks when it did not pass and its on_fail is "stop".
    Because this reads `results`, a skip propagates transitively: a node whose
    dependency was itself skipped is skipped too.
    """
    for dep in graph["nodes"][node_name]["depends_on"]:
        record = results.get(dep)
        if record is None:
            return dep
        if record["verdict"] != "PASS" and graph["nodes"][dep]["on_fail"] == "stop":
            return dep
    return None


def _db():
    """The logging module, or None when it is unavailable.

    Logging must never be what stops a graph, so every call site treats a
    missing or broken DB as a no-op — the same contract eval_loop.run() uses.
    """
    try:
        import eval_loop_db

        return eval_loop_db
    except Exception as e:  # pragma: no cover - import failure is environmental
        print(f"  [db warning] logging unavailable: {e}")
        return None


def integration_branch_name(graph_name: str, level: int, short_hash: str) -> str:
    """Branch a parallel level's siblings are merged back into."""
    return f"eval-loop/graph/{graph_name}/integration-{level}-{short_hash}"


def merge_level(pairs, integration: str, base: str, git_fn):
    """Create `integration` at `base` and merge each (node, branch) into it.

    Siblings in a parallel level are all cut from the same base, so nothing
    combines them automatically -- fan-out without fan-in leaves N branches
    that never become one result. Merging here is what makes the level's work
    usable by the next level.

    A conflict is a real outcome, not an error to paper over: the merge is
    aborted so the integration branch stays consistent, and the node is
    reported as CONFLICT. Returns (merged_nodes, conflicted_nodes).
    """
    git_fn(["checkout", "-B", integration, base], check=False)
    merged, conflicted = [], []

    for node_name, branch in pairs:
        result = git_fn(
            ["merge", "--no-ff", "-m", f"graph: merge {node_name}", branch],
            check=False,
        )
        if result.returncode == 0:
            merged.append(node_name)
        else:
            print(f"  [conflict] {node_name} does not merge cleanly into "
                  f"{integration} -- aborting its merge")
            git_fn(["merge", "--abort"], check=False)
            conflicted.append(node_name)

    return merged, conflicted


def run_graph(graph: dict, run_fn, git_fn, short_hash: str,
              max_seconds: float | None = None, db=None,
              max_workers: int = 1, worktree_factory=None) -> dict:
    """Execute the graph's nodes in dependency order.

    `run_fn(problem, base_branch, branch)` is eval_loop.run(); `git_fn` is
    eval_loop.git(). Both are injected so tests can drive this without a
    claude CLI or a real repo. `db` is the logging module, injected the same
    way; None disables logging entirely.

    With `max_workers == 1` (the default) nodes run one at a time and each is
    cut from the previous passing node's branch, so work accumulates on a
    single chain. Above 1, independent nodes run concurrently and are merged
    back per level -- see run_levels(). The sequential chain is kept as its own
    path rather than folded into the parallel one because it is strictly better
    when there is no concurrency to exploit: a later node builds *on* an
    earlier node's work instead of being cut beside it, so two nodes touching
    the same file cooperate rather than conflict at merge time.

    Returns {node_name: {"verdict", "branch", "base", "files"}}.
    """
    if max_workers > 1 and worktree_factory is not None:
        return run_levels(graph, run_fn, git_fn, short_hash, max_seconds, db,
                          max_workers, worktree_factory)

    order = graph_config.graph_order(graph)
    results: dict[str, dict] = {}
    base = "main"
    started = time.monotonic()

    graph_run_id = None
    if db is not None:
        try:
            graph_run_id = db.log_graph_start(graph["name"])
        except Exception as e:
            print(f"  [db warning] log_graph_start failed: {e}")

    def _log_node(node_name, position, base_branch, branch, verdict, files):
        if db is None or graph_run_id is None:
            return
        try:
            db.log_graph_node(graph_run_id, node_name, position, base_branch,
                              branch, verdict, files)
        except Exception as e:
            print(f"  [db warning] log_graph_node failed: {e}")

    print(f"\nGraph: {graph['name']}")
    print(f"Order: {' -> '.join(order)}\n")

    for position, node_name in enumerate(order, 1):
        blocker = blocked_by(node_name, graph, results)
        if blocker is not None:
            print(f"[{position}/{len(order)}] {node_name}: SKIPPED "
                  f"(upstream {blocker!r} did not pass)")
            results[node_name] = {"verdict": SKIPPED, "branch": None,
                                  "base": base, "files": []}
            _log_node(node_name, position, base, None, SKIPPED, [])
            continue

        if max_seconds is not None and time.monotonic() - started >= max_seconds:
            print(f"[{position}/{len(order)}] {node_name}: SKIPPED "
                  f"(graph budget of {max_seconds}s reached)")
            results[node_name] = {"verdict": SKIPPED, "branch": None,
                                  "base": base, "files": []}
            _log_node(node_name, position, base, None, SKIPPED, [])
            continue

        branch = node_branch_name(graph["name"], node_name, short_hash)
        task = build_context(node_name, graph, results) + graph["nodes"][node_name]["task"]

        print(f"\n{'#'*60}")
        print(f"# [{position}/{len(order)}] node: {node_name}")
        print(f"# base:   {base}")
        print(f"# branch: {branch}")
        print(f"{'#'*60}")

        try:
            verdict = run_fn(task, base_branch=base, branch=branch,
                             label=graph["nodes"][node_name]["task"])
        except KeyboardInterrupt:
            print(f"\nInterrupted during node {node_name!r} — stopping the graph.")
            results[node_name] = {"verdict": "INTERRUPTED", "branch": branch,
                                  "base": base, "files": []}
            _log_node(node_name, position, base, branch, "INTERRUPTED", [])
            break

        files = changed_files(base, branch, git_fn) if verdict == "PASS" else []
        results[node_name] = {"verdict": verdict, "branch": branch,
                              "base": base, "files": files}
        _log_node(node_name, position, base, branch, verdict, files)
        print(f"  node {node_name}: {verdict}"
              + (f" ({len(files)} file(s) changed)" if files else ""))

        if verdict == "INTERRUPTED":
            print("Run was interrupted — stopping the graph.")
            break

        # The chain advances only on a pass. Building the next node on top of
        # a failed node's branch would silently fold its broken work into
        # every downstream diff.
        if verdict == "PASS":
            base = branch

    if db is not None and graph_run_id is not None:
        try:
            db.finalize_graph_run(
                graph_run_id, time.monotonic() - started, len(order),
                sum(1 for r in results.values() if r["verdict"] == "PASS"),
            )
        except Exception as e:
            print(f"  [db warning] finalize_graph_run failed: {e}")

    return results


def run_levels(graph: dict, run_fn, git_fn, short_hash: str,
               max_seconds: float | None, db, max_workers: int,
               worktree_factory) -> dict:
    """Run each dependency level concurrently, merging siblings back per level.

    A level's nodes are mutually independent, so they are cut from the same
    base and run in parallel, each in its own git worktree -- two run() calls
    in one checkout would fight over HEAD. Threads, not processes: the work is
    subprocess-bound on the claude CLI, so the GIL is irrelevant.

    After a level finishes, its passing branches are merged into an
    integration branch that becomes the next level's base. A level of one node
    skips the merge and simply advances the chain, which keeps a linear graph
    behaving exactly as it does sequentially.

    The budget is checked per level rather than per node: within a level the
    nodes start together, so there is no meaningful point to check between
    them. A level already running is never interrupted.
    """
    levels = graph_config.graph_levels(graph)
    order = graph_config.graph_order(graph)
    results: dict[str, dict] = {}
    base = "main"
    started = time.monotonic()

    graph_run_id = None
    if db is not None:
        try:
            graph_run_id = db.log_graph_start(graph["name"])
        except Exception as e:
            print(f"  [db warning] log_graph_start failed: {e}")

    def _log_node(node_name, position, base_branch, branch, verdict, files):
        if db is None or graph_run_id is None:
            return
        try:
            db.log_graph_node(graph_run_id, node_name, position, base_branch,
                              branch, verdict, files)
        except Exception as e:
            print(f"  [db warning] log_graph_node failed: {e}")

    def _skip(node_name, position, reason):
        print(f"  {node_name}: SKIPPED ({reason})")
        results[node_name] = {"verdict": SKIPPED, "branch": None,
                              "base": base, "files": []}
        _log_node(node_name, position, base, None, SKIPPED, [])

    print(f"\nGraph: {graph['name']}")
    print(f"Levels: {' | '.join(', '.join(level) for level in levels)}")
    print(f"Workers: {max_workers}\n")

    interrupted = False

    for level_index, level in enumerate(levels):
        if interrupted:
            for node_name in level:
                _skip(node_name, order.index(node_name) + 1, "graph stopped")
            continue

        runnable = []
        for node_name in level:
            position = order.index(node_name) + 1
            blocker = blocked_by(node_name, graph, results)
            if blocker is not None:
                _skip(node_name, position, f"upstream {blocker!r} did not pass")
            else:
                runnable.append((node_name, position))

        if not runnable:
            continue

        if max_seconds is not None and time.monotonic() - started >= max_seconds:
            for node_name, position in runnable:
                _skip(node_name, position, f"graph budget of {max_seconds}s reached")
            continue

        print(f"\n{'#'*60}")
        print(f"# level {level_index + 1}/{len(levels)}: "
              f"{', '.join(n for n, _ in runnable)}")
        print(f"# base: {base}")
        print(f"{'#'*60}")

        def _execute(node_name, level_base=base):
            """Run one node inside its own worktree. Runs on a worker thread."""
            branch = node_branch_name(graph["name"], node_name, short_hash)
            task = (build_context(node_name, graph, results)
                    + graph["nodes"][node_name]["task"])
            with worktree_factory(level_base):
                verdict = run_fn(task, base_branch=level_base, branch=branch,
                                 label=graph["nodes"][node_name]["task"])
            return node_name, branch, verdict

        completed = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
            futures = {pool.submit(_execute, name): (name, position)
                       for name, position in runnable}
            try:
                for future in concurrent.futures.as_completed(futures):
                    node_name, position = futures[future]
                    try:
                        _, branch, verdict = future.result()
                    except KeyboardInterrupt:
                        interrupted = True
                        continue
                    except Exception as e:
                        # One node blowing up must not lose the level's other
                        # results, which are real work already paid for.
                        print(f"  [ERROR] node {node_name} crashed: {e!r}")
                        results[node_name] = {"verdict": "FAIL", "branch": None,
                                              "base": base, "files": []}
                        _log_node(node_name, position, base, None, "FAIL", [])
                        continue
                    completed.append((node_name, position, branch, verdict))
            except KeyboardInterrupt:
                print("\nInterrupted — waiting for in-flight nodes to stop.")
                interrupted = True

        for node_name, position, branch, verdict in completed:
            files = changed_files(base, branch, git_fn) if verdict == "PASS" else []
            results[node_name] = {"verdict": verdict, "branch": branch,
                                  "base": base, "files": files}
            print(f"  node {node_name}: {verdict}"
                  + (f" ({len(files)} file(s) changed)" if files else ""))
            if verdict == "INTERRUPTED":
                interrupted = True

        passing = [(n, b) for n, _, b, v in completed if v == "PASS"]

        if len(passing) == 1 and len(completed) == 1:
            # A level of one needs no merge commit: advance the chain directly,
            # so a linear graph looks identical to the sequential path.
            base = passing[0][1]
        elif passing:
            integration = integration_branch_name(
                graph["name"], level_index + 1, short_hash
            )
            merged, conflicted = merge_level(passing, integration, base, git_fn)
            for node_name in conflicted:
                results[node_name]["verdict"] = CONFLICT
            if merged:
                base = integration

        for node_name, position, branch, _ in completed:
            record = results[node_name]
            _log_node(node_name, position, record["base"], branch,
                      record["verdict"], record["files"])

    if db is not None and graph_run_id is not None:
        try:
            db.finalize_graph_run(
                graph_run_id, time.monotonic() - started, len(order),
                sum(1 for r in results.values() if r["verdict"] == "PASS"),
            )
        except Exception as e:
            print(f"  [db warning] finalize_graph_run failed: {e}")

    return results


def print_summary(graph: dict, results: dict, final_base: str) -> int:
    """Print the outcome table. Returns a process exit code."""
    order = graph_config.graph_order(graph)
    print(f"\n{'='*60}")
    print(f"GRAPH SUMMARY: {graph['name']}")
    print(f"{'='*60}")
    for node_name in order:
        record = results.get(node_name)
        verdict = record["verdict"] if record else "NOT RUN"
        print(f"  {verdict:<12} {node_name}")

    passed = sum(1 for r in results.values() if r["verdict"] == "PASS")
    print(f"\n{passed}/{len(order)} node(s) passed.")

    if final_base != "main":
        print(f"\nAll passing work is on: {final_base}")
        print(f"Review:  git diff main...{final_base}")
        print(f"Merge:   git checkout main && git merge {final_base}")
    else:
        print("\nNo node passed — nothing to review.")

    return 0 if passed == len(order) else 1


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
        description="Run a task graph through the eval loop."
    )
    parser.add_argument(
        "--version", action="version", version=f"agent-loop {_version()}",
        help="Print the agent-loop version and exit.",
    )
    parser.add_argument("graph", help="path to the graph JSON file")
    parser.add_argument(
        "--dry-run", action="store_true",
        help="print the execution order and a mermaid diagram, then exit. "
             "Spends no tokens and touches no files.",
    )
    parser.add_argument(
        "--max-seconds", type=float, default=None,
        help="wall-clock budget for the whole graph, checked between nodes. "
             "A node already running is never interrupted.",
    )
    parser.add_argument(
        "--max-workers", type=int, default=1,
        help="run independent nodes concurrently, each in its own git "
             "worktree, merging siblings back per level (default 1 = "
             "sequential chain). Concurrent claude calls hit plan rate limits, "
             "so raise this deliberately.",
    )
    args = parser.parse_args(argv)

    if args.max_workers < 1:
        print("[graph] ERROR: --max-workers must be at least 1", file=sys.stderr)
        return 2

    try:
        graph = graph_config.load_graph(args.graph)
    except ValueError as e:
        print(f"[graph] ERROR: {e}", file=sys.stderr)
        return 2

    if args.dry_run:
        order = graph_config.graph_order(graph)
        print(f"Graph: {graph['name']}")
        print(f"{len(order)} node(s), execution order:\n")
        for position, node_name in enumerate(order, 1):
            spec = graph["nodes"][node_name]
            deps = ", ".join(spec["depends_on"]) or "—"
            print(f"  {position}. {node_name}")
            print(f"       task:       {spec['task']}")
            print(f"       depends_on: {deps}")
            print(f"       on_fail:    {spec['on_fail']}")
        print(f"\n```mermaid\n{graph_config.to_mermaid(graph)}\n```")
        return 0

    # Imported here so --dry-run and --help work without a full eval_loop
    # setup (eval_loop.py reads CLAUDE.md / the rubric at import time).
    import eval_loop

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

    @contextlib.contextmanager
    def worktree_factory(base: str):
        """A throwaway worktree at `base`, bound to the calling thread.

        Created under the system temp dir, never inside the repo: a checkout
        inside PROJECT_ROOT would make pytest collect every test file twice and
        show up as untracked in `git status`. Removed unconditionally, so a
        crashed node does not leak a checkout or a stale worktree registration.
        """
        path = Path(tempfile.mkdtemp(prefix="eval-loop-worktree-"))
        eval_loop.add_worktree(path, base)
        try:
            with eval_loop.using_root(path):
                yield path
        finally:
            eval_loop.remove_worktree(path)
            shutil.rmtree(path, ignore_errors=True)

    original_branch = eval_loop.current_branch()
    results = run_graph(
        graph,
        run_fn=eval_loop.run,
        git_fn=eval_loop.git,
        short_hash=eval_loop.short_git_hash(),
        max_seconds=args.max_seconds,
        db=_db(),
        max_workers=args.max_workers,
        worktree_factory=worktree_factory,
    )

    final_base = "main"
    for node_name in graph_config.graph_order(graph):
        record = results.get(node_name)
        if record and record["verdict"] == "PASS" and record["branch"]:
            final_base = record["branch"]

    eval_loop.git(["checkout", original_branch], check=False)
    return print_summary(graph, results, final_base)


if __name__ == "__main__":
    sys.exit(main())
