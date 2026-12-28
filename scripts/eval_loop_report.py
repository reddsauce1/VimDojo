#!/usr/bin/env python3
"""
eval_loop_report.py — summarize the run log in logs/eval_loop.db.

The database records a model name and a duration on every *iteration* row
precisely so the loop can answer the question it exists to answer: does one
model configuration pass more often, or finish faster, than another? Nothing
read those columns back until this script. It prints the overall pass rate and
then a per-role breakdown by planner_model, generator_model and
evaluator_model.

Read-only by design. It never calls eval_loop_db.init_db(): creating the
database as a side effect of *reporting* on it would turn "you have no runs
yet" into a silently-created empty file, and a report that mutates the thing it
reports on is a trap.

Stdlib only. Portable across macOS and Linux. Safe to run twice.
"""

from __future__ import annotations

import argparse
import sqlite3
import sys
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path

SCRIPTS_DIR = Path(__file__).parent.resolve()
PROJECT_ROOT = SCRIPTS_DIR.parent

# Deliberately duplicated from eval_loop_db.DB_PATH rather than imported, so
# `--help` and the missing-database path never load the DB module. The two must
# stay in step: if DB_PATH moves, move this too.
DEFAULT_DB_PATH = PROJECT_ROOT / "logs" / "eval_loop.db"

# The only column names that may be interpolated into a GROUP BY. SQLite cannot
# bind an identifier as a parameter, so this whitelist — not quoting — is what
# keeps the f-string in model_stats() from being an injection point.
MODEL_COLUMNS = ("planner_model", "generator_model", "evaluator_model")

UNKNOWN_MODEL = "(unknown)"


@dataclass(frozen=True)
class Overall:
    """Whole-database totals. ``pass_rate`` is None when there are no runs."""

    total_runs: int
    passed_runs: int
    pass_rate: float | None


@dataclass(frozen=True)
class ModelStat:
    """One row of a per-role breakdown.

    ``mean_iteration_seconds`` is None when every duration in the group is
    NULL, which is the shape of rows written before duration_seconds existed.
    """

    model: str
    runs: int
    passed_runs: int
    pass_rate: float | None
    iterations: int
    mean_iteration_seconds: float | None


def _cutoff(days: int | None) -> str | None:
    """Lower bound on started_at for a --days window, or None for no window.

    started_at is written by log_run_start as a naive-local ISO-8601 string of
    fixed width, so a lexicographic >= on TEXT is a correct time comparison —
    the same property prune_runs relies on.
    """
    if days is None:
        return None
    if days < 0:
        raise ValueError(f"days must be >= 0, got {days}")
    return (datetime.now() - timedelta(days=days)).isoformat()


def overall_stats(conn: sqlite3.Connection, cutoff: str | None) -> Overall:
    """Total runs and pass rate, optionally restricted to a time window.

    A run with a NULL started_at counts in an unwindowed report but is excluded
    once --days is given: a row of unknown age cannot be *shown* to fall inside
    the window. That is the mirror image of prune_runs' rule (which never
    deletes a row of unknown age) and the safe direction for each — neither
    invents a timestamp it does not have.
    """
    sql = "SELECT COUNT(*), SUM(CASE WHEN verdict = 'PASS' THEN 1 ELSE 0 END) FROM runs"
    params: tuple = ()
    if cutoff is not None:
        sql += " WHERE started_at IS NOT NULL AND started_at >= ?"
        params = (cutoff,)

    total, passed = conn.execute(sql, params).fetchone()
    total = int(total or 0)
    passed = int(passed or 0)  # SUM over zero rows is NULL, not 0.
    return Overall(
        total_runs=total,
        passed_runs=passed,
        pass_rate=(passed / total) if total else None,
    )


def model_stats(
    conn: sqlite3.Connection, column: str, cutoff: str | None
) -> list[ModelStat]:
    """Pass rate and mean iteration duration grouped by one model column.

    Attribution rule worth stating plainly: **model names live on iterations,
    not on runs**, so a run whose configuration changed mid-run is counted
    under each distinct model it used. The per-group run counts can therefore
    sum to more than the overall total. That is correct — the question being
    asked is "how did runs go that used model X", and such a run genuinely used
    both.

    Rows with a NULL or empty model name collapse into a single "(unknown)"
    bucket rather than being dropped: log_iteration writes "" when no models
    are passed, and discarding those would make the run counts silently fail to
    add up.
    """
    if column not in MODEL_COLUMNS:
        raise ValueError(f"column must be one of {MODEL_COLUMNS}, got {column!r}")

    where = ""
    params: tuple = ()
    if cutoff is not None:
        where = "WHERE r.started_at IS NOT NULL AND r.started_at >= ?"
        params = (cutoff,)

    # AVG skips NULLs and yields NULL for an all-NULL group, which is exactly
    # the wanted semantics: partial data averages what exists, no data reports
    # nothing rather than a fabricated 0.0.
    sql = f"""
        SELECT COALESCE(NULLIF(i.{column}, ''), '{UNKNOWN_MODEL}') AS model,
               COUNT(DISTINCT r.id),
               COUNT(DISTINCT CASE WHEN r.verdict = 'PASS' THEN r.id END),
               COUNT(*),
               AVG(i.duration_seconds)
        FROM iterations i
        JOIN runs r ON r.id = i.run_id
        {where}
        GROUP BY model
        ORDER BY COUNT(DISTINCT r.id) DESC, model ASC
    """

    stats = []
    for model, runs, passed, iterations, mean_seconds in conn.execute(sql, params):
        runs = int(runs or 0)
        passed = int(passed or 0)
        stats.append(
            ModelStat(
                model=model,
                runs=runs,
                passed_runs=passed,
                pass_rate=(passed / runs) if runs else None,
                iterations=int(iterations or 0),
                mean_iteration_seconds=(
                    None if mean_seconds is None else float(mean_seconds)
                ),
            )
        )
    return stats


def open_database(path) -> sqlite3.Connection | None:
    """Open the run log read-only-ish, or print why there is nothing to report.

    Returns None — after printing one clear sentence naming the path — when the
    file does not exist or holds no `runs` table. Both are ordinary "no data
    yet" states, not errors.

    A file that is not a database raises sqlite3.DatabaseError out of the
    sqlite_master probe; that is left to propagate to main(), which reports it
    and exits non-zero. A corrupt database is a real problem, and reporting it
    as "no runs yet" would hide it.
    """
    path = Path(path)
    if not path.exists():
        print(f"No run log found at {path} — nothing to report yet.")
        return None

    conn = sqlite3.connect(path)
    try:
        has_runs = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'"
        ).fetchone()
    except sqlite3.DatabaseError:
        conn.close()
        raise
    if has_runs is None:
        conn.close()
        print(f"The database at {path} has no 'runs' table — nothing to report yet.")
        return None
    return conn


def _format_rate(rate: float | None) -> str:
    """Percent with one decimal, or 'n/a' — never a fabricated 0.0%."""
    return "n/a" if rate is None else f"{rate * 100:.1f}%"


def _format_seconds(seconds: float | None) -> str:
    return "n/a" if seconds is None else f"{seconds:.1f}"


def _format_section(title: str, stats: list[ModelStat]) -> list[str]:
    header = ("model", "runs", "pass rate", "iters", "mean iter (s)")
    rows = [
        (
            stat.model,
            str(stat.runs),
            _format_rate(stat.pass_rate),
            str(stat.iterations),
            _format_seconds(stat.mean_iteration_seconds),
        )
        for stat in stats
    ]
    widths = [
        max(len(cell) for cell in column) for column in zip(header, *rows or [header])
    ]

    def line(cells) -> str:
        return "  ".join(cell.ljust(width) for cell, width in zip(cells, widths)).rstrip()

    out = [f"{title}:", "  " + line(header), "  " + "  ".join("-" * w for w in widths)]
    if not rows:
        out.append("  (no iterations recorded)")
    out.extend("  " + line(row) for row in rows)
    return out


def format_report(
    db_path, overall: Overall, sections: list[tuple[str, list[ModelStat]]], days
) -> str:
    """Render already-computed stats as text.

    Kept pure and separate from the queries so tests can assert on the numbers
    without capturing stdout, and on the text without building a database.
    """
    window = f"last {days} day(s)" if days is not None else "all time"
    out = [
        f"Run log: {db_path}",
        f"Window:  {window}",
        "",
        f"total runs:  {overall.total_runs}",
        f"passed:      {overall.passed_runs}",
        f"pass rate:   {_format_rate(overall.pass_rate)}",
    ]
    for title, stats in sections:
        out.append("")
        out.extend(_format_section(title, stats))
    return "\n".join(out)


def _versions(conn, cutoff) -> list[str]:
    """Distinct agent-loop versions in the window, oldest first.

    Reads the column defensively: a log written before 0.4.1 has no such
    column, and a report that crashes on an old database is worse than one
    that cannot separate eras.
    """
    sql = "SELECT DISTINCT agent_loop_version FROM runs"
    params: tuple = ()
    if cutoff is not None:
        sql += " WHERE started_at IS NOT NULL AND started_at >= ?"
        params = (cutoff,)
    try:
        rows = conn.execute(sql, params).fetchall()
    except sqlite3.OperationalError:
        return []
    return sorted(v for (v,) in rows if v)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="Summarize the eval loop run log: pass rates and mean "
                    "iteration duration, overall and per model."
    )
    parser.add_argument(
        "--db",
        default=str(DEFAULT_DB_PATH),
        help="Path to the run log database (default: logs/eval_loop.db).",
    )
    parser.add_argument(
        "--days",
        type=int,
        default=None,
        help="Only consider runs started within the last N days "
             "(default: all runs).",
    )
    args = parser.parse_args(argv)

    if args.days is not None and args.days < 0:
        # argparse's own error path, so this exits 2 with usage rather than a
        # traceback: a negative window means "runs started after now", i.e.
        # nothing, which is never what the caller meant.
        parser.error(f"--days must be >= 0, got {args.days}")

    try:
        conn = open_database(args.db)
    except sqlite3.DatabaseError as e:
        print(f"Could not read the run log at {args.db}: {e}", file=sys.stderr)
        return 1

    if conn is None:
        return 0

    try:
        cutoff = _cutoff(args.days)

        # Say when the window straddles a change to the loop itself. A pass
        # rate averaged across 0.2.0 (which made unrequested files blocking)
        # and 0.3.1 (which tells the evaluator about truncated work) is
        # comparing rubrics as much as models, and reads as a model result.
        versions = _versions(conn, cutoff)
        if len(versions) > 1:
            print(f"NOTE: these runs span agent-loop {', '.join(versions)}. "
                  "The rubric and the evaluator's inputs changed between "
                  "versions, so rates below are not directly comparable "
                  "across them. Narrow with --days to compare like with like.")
            print()
        elif versions:
            print(f"agent-loop version: {versions[0]}")
            print()

        overall = overall_stats(conn, cutoff)
        if overall.total_runs == 0:
            if args.days is None:
                print(f"The run log at {args.db} has no runs yet — "
                      "nothing to report.")
            else:
                print(f"No runs in the last {args.days} day(s) in {args.db} — "
                      "nothing to report. Try a larger --days, or omit it.")
            return 0

        sections = [
            (f"By {column}", model_stats(conn, column, cutoff))
            for column in MODEL_COLUMNS
        ]
        print(format_report(args.db, overall, sections, args.days))
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
