"""graph_config.py — loader and validator for a task graph definition.

A graph file decomposes one piece of work into named nodes with declared
dependencies, so the loop runs them in an order that respects those
dependencies and each node is told what its upstream nodes already built.

    {
      "name": "add-metrics-endpoint",
      "nodes": {
        "schema": {"task": "add the metrics table to the DB layer"},
        "api":    {"task": "add GET /metrics returning rows from that table",
                   "depends_on": ["schema"]},
        "cli":    {"task": "add a `metrics` subcommand that prints the table",
                   "depends_on": ["schema"]},
        "docs":   {"task": "document the endpoint and CLI in README",
                   "depends_on": ["api", "cli"], "on_fail": "continue"}
      }
    }

Mirrors eval_loop_config.py: validate first, abort with a precise message
before any agent starts, never half-run a malformed graph. Malformed JSON or
an invalid value raises ValueError; the caller turns that into a non-zero exit.

Keys starting with "_" (e.g. "_comment") are permitted at the top level and
inside each node, so graph files can be self-documenting.

What `depends_on` means in Phase 1:
    Ordering and context, not branch topology. Nodes run sequentially, each
    cut from the previous node's result branch, so all work accumulates on one
    chain. `depends_on` decides the order that chain is built in and which
    upstream results are quoted into a node's prompt. Cutting sibling nodes
    from a shared parent -- and therefore merging them back -- needs real
    fan-in and a working tree per node, which is Phase 2/3 work. Declaring the
    true dependencies now still pays off: the order is correct today and the
    topology is already described when parallelism lands.

Stdlib only. Portable across macOS and Linux.
"""

from __future__ import annotations

import json
from pathlib import Path

# What a node does when it ends in a hard FAIL.
#   "stop"     — skip everything downstream of it (default; failure is real)
#   "continue" — run dependents anyway (for cosmetic nodes like docs)
ON_FAIL_CHOICES = ("stop", "continue")

NODE_DEFAULTS = {
    "depends_on": (),
    "on_fail": "stop",
}


def load_graph(path) -> dict:
    """Load and validate a graph file. Returns a normalized graph dict.

    Post-load invariants: ``name`` is a non-empty string; ``nodes`` is a
    non-empty dict; every node has a non-empty ``task`` string, a
    ``depends_on`` tuple naming only nodes that exist, and an ``on_fail`` in
    ON_FAIL_CHOICES. The graph is acyclic.
    """
    p = Path(path)
    if not p.exists():
        raise ValueError(f"graph file not found: {p}")
    try:
        raw = json.loads(p.read_text())
    except json.JSONDecodeError as e:
        raise ValueError(f"{p.name}: malformed JSON — {e}") from e

    validate(raw, source=p.name)

    nodes = {}
    for node_name, spec in raw["nodes"].items():
        if node_name.startswith("_"):
            continue
        nodes[node_name] = {
            "task": spec["task"],
            "depends_on": tuple(spec.get("depends_on", NODE_DEFAULTS["depends_on"])),
            "on_fail": spec.get("on_fail", NODE_DEFAULTS["on_fail"]),
        }
    return {"name": raw["name"], "nodes": nodes}


def validate(graph: dict, source: str = "graph") -> None:
    """Raise ValueError with a precise message on any invalid value."""
    if not isinstance(graph, dict):
        raise ValueError(f"{source}: top level must be a JSON object")

    name = graph.get("name")
    if not isinstance(name, str) or not name.strip():
        raise ValueError(f"{source}: 'name' must be a non-empty string")

    raw_nodes = graph.get("nodes")
    if not isinstance(raw_nodes, dict):
        raise ValueError(f"{source}: 'nodes' must be an object")

    nodes = {k: v for k, v in raw_nodes.items() if not k.startswith("_")}
    if not nodes:
        raise ValueError(f"{source}: 'nodes' must contain at least one node")

    for node_name, spec in nodes.items():
        where = f"{source}: node {node_name!r}"
        if not isinstance(spec, dict):
            raise ValueError(f"{where} must be an object")

        task = spec.get("task")
        if not isinstance(task, str) or not task.strip():
            raise ValueError(f"{where}: 'task' must be a non-empty string")

        depends_on = spec.get("depends_on", [])
        if not isinstance(depends_on, list):
            raise ValueError(f"{where}: 'depends_on' must be a list")
        for dep in depends_on:
            if not isinstance(dep, str):
                raise ValueError(f"{where}: 'depends_on' entries must be strings")
            if dep == node_name:
                raise ValueError(f"{where}: cannot depend on itself")
            if dep not in nodes:
                raise ValueError(
                    f"{where}: depends on unknown node {dep!r} "
                    f"(known: {sorted(nodes)})"
                )
        if len(set(depends_on)) != len(depends_on):
            raise ValueError(f"{where}: 'depends_on' contains duplicates")

        on_fail = spec.get("on_fail", NODE_DEFAULTS["on_fail"])
        if on_fail not in ON_FAIL_CHOICES:
            raise ValueError(
                f"{where}: 'on_fail' must be one of {list(ON_FAIL_CHOICES)}, "
                f"got {on_fail!r}"
            )

        unknown = {k for k in spec if k not in {"task", "depends_on", "on_fail"}
                   and not k.startswith("_")}
        if unknown:
            raise ValueError(f"{where}: unknown keys {sorted(unknown)}")

    # Cycle detection last, so a typo'd dependency reports as "unknown node"
    # rather than as a confusing cycle.
    topological_order({k: tuple(v.get("depends_on", ())) for k, v in nodes.items()},
                      source=source)


def topological_order(dependencies: dict, source: str = "graph") -> list[str]:
    """Return node names in dependency order. Raises ValueError on a cycle.

    Kahn's algorithm. Ties are broken alphabetically so the order — and
    therefore the branch chain and every log line — is deterministic for a
    given graph file rather than dependent on dict insertion order.
    """
    remaining = {name: set(deps) for name, deps in dependencies.items()}
    order: list[str] = []

    while remaining:
        ready = sorted(name for name, deps in remaining.items() if not deps)
        if not ready:
            # Everything left is part of, or downstream of, a cycle.
            raise ValueError(
                f"{source}: dependency cycle among {sorted(remaining)}"
            )
        for name in ready:
            order.append(name)
            del remaining[name]
        for deps in remaining.values():
            deps.difference_update(ready)

    return order


def graph_order(graph: dict) -> list[str]:
    """Topological order of a loaded graph's nodes."""
    return topological_order(
        {name: spec["depends_on"] for name, spec in graph["nodes"].items()}
    )


def graph_levels(graph: dict) -> list[list[str]]:
    """Nodes grouped into dependency levels.

    Every node in a level has all of its dependencies satisfied by earlier
    levels, so a level's nodes are mutually independent and may run
    concurrently. Levels preserve graph_order()'s alphabetical tie-breaking, so
    flattening them reproduces it exactly.
    """
    remaining = {name: set(spec["depends_on"]) for name, spec in graph["nodes"].items()}
    done: set[str] = set()
    levels: list[list[str]] = []

    while remaining:
        ready = sorted(name for name, deps in remaining.items() if deps <= done)
        if not ready:
            raise ValueError(f"dependency cycle among {sorted(remaining)}")
        levels.append(ready)
        done.update(ready)
        for name in ready:
            del remaining[name]

    return levels


def to_mermaid(graph: dict) -> str:
    """Render the graph as a mermaid flowchart.

    Printed by --dry-run so the control flow can be read as a diagram before
    a single token is spent.
    """
    lines = ["flowchart TD"]
    for name in graph_order(graph):
        spec = graph["nodes"][name]
        label = spec["task"]
        if len(label) > 48:
            label = label[:45] + "..."
        label = label.replace('"', "'")
        lines.append(f'    {name}["{name}: {label}"]')
    for name in graph_order(graph):
        for dep in graph["nodes"][name]["depends_on"]:
            lines.append(f"    {dep} --> {name}")
    return "\n".join(lines)
