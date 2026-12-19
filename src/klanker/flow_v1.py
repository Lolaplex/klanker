"""flow/v1 DAG validation + template interpolation (klanker#303).

A flow is a directed acyclic graph of typed nodes (trigger, media, llm,
store, output).  Validation uses Kahn's algorithm — cycles are rejected
loudly, never silently truncated.
"""
from __future__ import annotations

import re
from typing import Any

NODE_TYPES = frozenset({"trigger", "media", "llm", "store", "output"})


class FlowValidationError(ValueError):
    """Malformed flow/v1 document — loud, structured."""


class FlowCycleError(FlowValidationError):
    """The flow graph contains a directed cycle."""

    def __init__(self, cycle_nodes: list[str]) -> None:
        self.cycle_nodes = cycle_nodes
        super().__init__(f"flow/v1 cycle detected involving: {', '.join(sorted(cycle_nodes))}")


def validate_flow(flow: dict[str, Any]) -> list[str]:
    """Validate a flow/v1 document. Returns node ids in topological order.

    Shape: ``{"schema": "flow/v1", "nodes": [{"id", "type", ...}],
    "edges": [{"from", "to"}]}``.
    """
    if flow.get("schema") != "flow/v1":
        raise FlowValidationError("schema must be 'flow/v1'")
    nodes = flow.get("nodes")
    edges = flow.get("edges", [])
    if not isinstance(nodes, list) or not nodes:
        raise FlowValidationError("nodes must be a non-empty list")
    if not isinstance(edges, list):
        raise FlowValidationError("edges must be a list")

    ids: list[str] = []
    seen: set[str] = set()
    for node in nodes:
        if not isinstance(node, dict):
            raise FlowValidationError("every node must be an object")
        nid = str(node.get("id") or "").strip()
        ntype = str(node.get("type") or "").strip()
        if not nid:
            raise FlowValidationError("node missing id")
        if nid in seen:
            raise FlowValidationError(f"duplicate node id: {nid}")
        if ntype not in NODE_TYPES:
            raise FlowValidationError(
                f"node {nid}: unknown type {ntype!r} (allowed: {sorted(NODE_TYPES)})")
        seen.add(nid)
        ids.append(nid)

    adjacency: dict[str, list[str]] = {nid: [] for nid in ids}
    indegree: dict[str, int] = {nid: 0 for nid in ids}
    for edge in edges:
        if not isinstance(edge, dict):
            raise FlowValidationError("every edge must be an object")
        src = str(edge.get("from") or "").strip()
        dst = str(edge.get("to") or "").strip()
        if src not in seen:
            raise FlowValidationError(f"edge from unknown node: {src}")
        if dst not in seen:
            raise FlowValidationError(f"edge to unknown node: {dst}")
        if src == dst:
            raise FlowCycleError([src])
        adjacency[src].append(dst)
        indegree[dst] += 1

    # Kahn's algorithm — deterministic order via sorted queue.
    queue = sorted(nid for nid in ids if indegree[nid] == 0)
    order: list[str] = []
    while queue:
        nid = queue.pop(0)
        order.append(nid)
        for dst in sorted(adjacency[nid]):
            indegree[dst] -= 1
            if indegree[dst] == 0:
                queue.append(dst)
        queue.sort()
    if len(order) != len(ids):
        remaining = [nid for nid in ids if indegree[nid] > 0]
        raise FlowCycleError(remaining)
    return order


_VAR_RE = re.compile(r"\{\{\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\}\}")


def render_flow_vars(template: str, variables: dict[str, Any]) -> str:
    """Interpolate ``{{var}}`` placeholders. Unknown vars raise loudly."""
    def _sub(match: re.Match[str]) -> str:
        path = match.group(1)
        current: Any = variables
        for part in path.split("."):
            if isinstance(current, dict) and part in current:
                current = current[part]
            else:
                raise FlowValidationError(f"unknown template variable: {path}")
        return str(current)

    return _VAR_RE.sub(_sub, template)


def flow_var_names(template: str) -> list[str]:
    """Variable names referenced by a template, in order of appearance."""
    return _VAR_RE.findall(template)
