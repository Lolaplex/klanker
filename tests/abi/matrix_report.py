"""Wave A6 declared-verb × surface conformance matrix generator.

This module is the gate megaplan §9 calls the feature-complete matrix:
every declared verb gets a cell on every measured surface, and every cell
is one of ``pass`` / ``missing`` / ``forbidden`` / ``deferred`` /
``unmeasured`` / ``fail``.  There is no unstated coverage — a verb with no
transcript, no test, and no declared non-ok availability is ``unmeasured``,
never silently green.

Axes:

- Conformance backends — ``inproc-fake`` / ``http-fake`` (reference oracle)
  and ``inproc-real`` (the shipped kernel).  Evidence = transcript receipts
  from ``harness.matrix.run_matrix`` plus non-transcript test files for
  verbs the suite exercises outside transcripts.
- Real surfaces — ``http-serve`` (the relay graft serving ``/v1/abi/*``),
  ``cli`` (the in-process ``klanker chat`` projection), ``desktop-rpc``
  (``apps/desktop`` reverse-RPC ``host.*`` providers), ``mcp`` (an inbound
  MCP projection of abi/v1).

Declared universe:

- the 32 kernel dispatcher verbs (``kernel.dispatcher.KERNEL_VERBS``);
- every verb row in ``abi_packs.PACKS`` as catalogued by a real in-proc
  kernel's ``verb_packs`` report (per-verb ok/missing/forbidden + reason);
- ``DEFERRED_DECLARATIONS`` — vocabulary the spec/megaplan declares but no
  wave has bound yet (``session.create|archive``, ``skills.reload``, the
  ``workspace.*`` pack, and the device-supplied ``host.*`` capability ids).

Run standalone to regenerate the committed doc artifact:

    py -3.11 -m tests.abi.matrix_report            # writes doc + JSON receipt
    py -3.11 -m tests.abi.matrix_report --check    # verify doc is fresh
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
TESTS_ABI_DIR = Path(__file__).resolve().parent
if str(TESTS_ABI_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_ABI_DIR))

DOC_PATH = REPO_ROOT / "docs" / "abi-conformance-matrix.md"
JSON_RECEIPT_DIR = REPO_ROOT / "tests" / "abi" / "receipts"

BACKENDS = ["inproc-fake", "http-fake", "inproc-real"]
SURFACES = ["http-serve", "cli", "desktop-rpc", "mcp"]
CELL_OUTCOMES = {"pass", "missing", "forbidden", "deferred", "unmeasured", "fail"}

# Vocabulary the spec/megaplan declares but no wave has bound to a provider.
# `wave` is the earliest plan row that could bind it — a tag, not a promise.
DEFERRED_DECLARATIONS: list[dict[str, Any]] = [
    {
        "verb": "session.create",
        "pack": "session",
        "wave": "P6",
        "reason": "spec §6 open coverage — session create/archive are listed as later-wave work",
    },
    {
        "verb": "session.archive",
        "pack": "session",
        "wave": "P6",
        "reason": "spec §6 open coverage — session create/archive are listed as later-wave work",
    },
    {
        "verb": "skills.reload",
        "pack": "skills",
        "wave": "P6",
        "reason": "spec §6 open coverage — the skills pack lists reload as later-wave work",
    },
    {
        "verb": "workspace.*",
        "pack": "workspace",
        "wave": "rev1-review",
        "reason": "declared-only pack: absorbed into the Rev 1 workspace-lifecycle review",
    },
    {
        "verb": "host.selection.read",
        "pack": "host",
        "wave": "P3",
        "reason": "device-supplied over reverse-RPC §9; provider registered by apps/desktop host_rpc.rs",
    },
    {
        "verb": "host.overlay.show",
        "pack": "host",
        "wave": "P3b",
        "reason": "device-supplied over reverse-RPC §9; provider registered by apps/desktop host_rpc.rs",
    },
    {
        "verb": "host.overlay.hide",
        "pack": "host",
        "wave": "P3b",
        "reason": "device-supplied over reverse-RPC §9; provider registered by apps/desktop host_rpc.rs",
    },
    {
        "verb": "host.overlay.toggle",
        "pack": "host",
        "wave": "P3b",
        "reason": "device-supplied over reverse-RPC §9; provider registered by apps/desktop host_rpc.rs",
    },
    {
        "verb": "host.overlay.query",
        "pack": "host",
        "wave": "P3b",
        "reason": "device-supplied over reverse-RPC §9; provider registered by apps/desktop host_rpc.rs",
    },
    {
        "verb": "host.hotkey.*",
        "pack": "host",
        "wave": "P3+",
        "reason": "spec §9 declared family (hotkey administration); no provider ships yet",
    },
    {
        "verb": "host.notification.*",
        "pack": "host",
        "wave": "P3+",
        "reason": "spec §9 declared family (notification operations); no provider ships yet",
    },
    {
        "verb": "host.media.*",
        "pack": "host",
        "wave": "P3+",
        "reason": "spec §9 declared family (local desktop media); no provider ships yet",
    },
]

# Test files that drive the real served stack (adapter.serve_http + the
# klanker mgmt graft, or a real `klanker serve` boot): their verb literals are
# `http-serve` surface evidence.  Every other tests/*.py file carrying a verb
# literal is `inproc-real` evidence.
HTTP_SERVE_TESTS = {
    "test_abi_graft.py",
    "test_abi_host_rpc_graft.py",
    "test_e2e_serve.py",
    "test_e2e_host_rpc.py",
    "test_legacy_kernel_turns.py",
}


# ---------------------------------------------------------------------------
# evidence collection


def transcript_verb_index(tdir: Path) -> dict[str, set[str]]:
    """verb -> {transcript file} for every exercised identifier.

    ``send`` envelopes contribute their verb; ``capability.invoke`` and
    ``capability.resolve`` contribute their ``params.capability_id``;
    ``subscribe`` counts as ``stream.subscribe``; ``host_rpc_register`` /
    ``host_rpc_disconnect`` count as the ``host.*`` plane marker.
    """
    index: dict[str, set[str]] = {}
    for path in sorted(tdir.glob("*.jsonl")):
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            obj = json.loads(line)
            step = obj.get("step")
            if step == "send":
                envelope = obj.get("envelope") or {}
                verb = envelope.get("verb")
                if isinstance(verb, str):
                    index.setdefault(verb, set()).add(path.name)
                params = envelope.get("params") or {}
                cid = params.get("capability_id")
                if isinstance(cid, str) and not cid.startswith("$"):
                    index.setdefault(cid, set()).add(path.name)
            elif step == "subscribe":
                index.setdefault("stream.subscribe", set()).add(path.name)
            elif step in ("host_rpc_register", "host_rpc_disconnect"):
                index.setdefault("host-rpc", set()).add(path.name)
    return index


def _scan_files_for_verbs(root: Path, pattern: str, verbs: list[str]) -> dict[str, set[str]]:
    """verb -> {relative file paths} — static literal cross-reference."""
    found: dict[str, set[str]] = {}
    for path in sorted(root.glob(pattern)):
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for verb in verbs:
            if verb.endswith(".*"):
                needle = verb[:-1]
                if needle in text:
                    found.setdefault(verb, set()).add(path.name)
            elif f'"{verb}"' in text or f"'{verb}'" in text:
                found.setdefault(verb, set()).add(path.name)
    return found


def test_file_index(repo_root: Path, verbs: list[str]) -> dict[str, set[str]]:
    """verb -> {tests/*.py file} — non-transcript exercised evidence."""
    return _scan_files_for_verbs(repo_root / "tests", "test_*.py", verbs)


def cli_bound_verbs() -> set[str]:
    """Verbs the in-process CLI projection (``klanker chat``) binds."""
    bound: set[str] = set()
    path = REPO_ROOT / "src" / "klanker" / "cli_turns.py"
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return bound
    for verb in ("turn.submit", "turn.cancel", "turn.steer"):
        if f'"{verb}"' in text:
            bound.add(verb)
    if "kernel.subscribe(" in text:
        bound.add("stream.subscribe")
    return bound


def desktop_provided_verbs() -> set[str]:
    """``host.*`` capability ids the Tauri desktop registers over reverse-RPC."""
    provided: set[str] = set()
    path = REPO_ROOT / "apps" / "desktop" / "src-tauri" / "src" / "host_rpc.rs"
    if not path.is_file():
        return provided
    text = path.read_text(encoding="utf-8", errors="replace")
    for row in DEFERRED_DECLARATIONS:
        verb = row["verb"]
        if verb.startswith("host.") and not verb.endswith(".*") and f'"{verb}"' in text:
            provided.add(verb)
    return provided


# ---------------------------------------------------------------------------
# real-kernel declaration probe


def real_kernel_declarations() -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    """Walk ``system.describe`` + ``capability.list`` on a real in-proc kernel.

    Construction mirrors the production path (``Kernel`` with verb-pack and
    core-capability registration) under a deterministic no-credential relay
    config, so env-dependent probes (``GROQ_API_KEY``, ``BOARD_URL``) pin to
    their honest missing rows rather than leaking ambient state.
    """
    from agents_workspace import Host

    from klanker.kernel.dispatcher import KERNEL_VERBS, Kernel

    tmp = tempfile.TemporaryDirectory(prefix="abi-matrix-host-")
    old_host_dir = os.environ.get("AGENTS_HOST_DIR")
    os.environ["AGENTS_HOST_DIR"] = tmp.name
    try:
        host = Host.from_env()
        host.create("ws-matrix", label="declared-matrix probe workspace")
        kernel = Kernel(host=host, relay_config=None, device_id="device-matrix-probe")
        try:
            describe = kernel.system_describe_result()
            capability_ids = sorted(kernel.capabilities.entries().keys())
        finally:
            kernel.close()
    finally:
        if old_host_dir is None:
            os.environ.pop("AGENTS_HOST_DIR", None)
        else:
            os.environ["AGENTS_HOST_DIR"] = old_host_dir
        tmp.cleanup()

    declared: dict[str, dict[str, Any]] = {}
    for verb in KERNEL_VERBS:
        declared[verb] = {"verb": verb, "pack": "kernel", "availability": "ok"}
    for pack in describe.get("verb_packs", []):
        for row in pack.get("verbs") or []:
            declared[row["verb"]] = {
                "verb": row["verb"],
                "pack": pack["name"],
                "availability": row["availability"],
                "reason": row.get("reason", ""),
                "provider_id": row.get("provider_id", ""),
            }
    for row in DEFERRED_DECLARATIONS:
        if row["verb"] not in declared:
            declared[row["verb"]] = {
                "verb": row["verb"],
                "pack": row["pack"],
                "availability": "deferred",
                "reason": row["reason"],
                "wave": row["wave"],
            }
    describe_summary = {
        "kernel_verbs": len(describe.get("kernel_verbs", [])),
        "verb_packs": len(describe.get("verb_packs", [])),
        "capabilities": describe.get("capabilities_summary", {}),
        "capability_ids": capability_ids,
    }
    return declared, describe_summary


# ---------------------------------------------------------------------------
# cell derivation


def _cell(outcome: str, reason: str | None = None, evidence: list[str] | None = None) -> dict[str, Any]:
    cell: dict[str, Any] = {"outcome": outcome}
    if reason:
        cell["reason"] = reason
    if evidence:
        cell["evidence"] = sorted(set(evidence))
    return cell


def _reference_capability_ids() -> set[str]:
    """Capability ids the reference oracle registers providers for."""
    from harness.reference.providers import CAPABILITY_PROVIDERS, PACK_CAPABILITY_PROVIDERS

    return set(CAPABILITY_PROVIDERS) | set(PACK_CAPABILITY_PROVIDERS)


def _backend_cell(
    row: dict[str, Any],
    backend: str,
    tindex: dict[str, set[str]],
    receipt_matrix: dict[str, Any],
    test_index: dict[str, set[str]],
    reference_capability_ids: set[str],
) -> dict[str, Any]:
    verb = row["verb"]
    declared = row["availability"]
    transcripts = sorted(tindex.get(verb, ()))
    outcomes: list[tuple[str, str, str]] = []
    for name in transcripts:
        cell = (receipt_matrix.get(name) or {}).get(backend) or {}
        outcomes.append((name, str(cell.get("outcome") or ""), str(cell.get("reason") or cell.get("error") or "")))
    failures = [(t, err) for t, o, err in outcomes if o == "fail"]
    if failures:
        return _cell("fail", "; ".join(f"{t}: {err}" for t, err in failures))

    evidence = [f"transcript:{t}" for t, o, _ in outcomes if o == "pass"]
    if backend == "inproc-real":
        evidence += [
            f"test:{name}"
            for name in sorted(test_index.get(verb, ()))
            if name not in HTTP_SERVE_TESTS
        ]

    if declared == "deferred":
        return _cell("deferred", f"{row.get('reason', '')} (wave {row.get('wave', '?')})")
    if declared in ("forbidden", "missing"):
        cell = _cell(declared, row.get("reason") or None)
        if evidence:
            cell["evidence"] = sorted(set(evidence))
            cell["evidence_note"] = "exercising transcripts pin the declared denial/absence"
        return cell

    # declared ok
    if any(o == "pass" for _, o, _ in outcomes):
        return _cell("pass", evidence=evidence)
    if outcomes:
        # Every exercising transcript was an explicit non-pass on this
        # backend (frontmatter-declared missing/forbidden cells).
        labels = {o for _, o, _ in outcomes if o}
        outcome = "missing" if "missing" in labels else ("forbidden" if "forbidden" in labels else sorted(labels)[0])
        reason = next((err for _, o, err in outcomes if o == outcome and err), "explicit non-pass transcript cell")
        return _cell(outcome, reason)
    if backend in ("inproc-fake", "http-fake") and row["pack"] != "kernel" and verb not in reference_capability_ids:
        return _cell(
            "missing",
            f"reference oracle registers no provider for {verb} — this "
            "verb's seam is real-kernel-bound and the oracle does not emulate it",
        )
    if evidence:
        return _cell("pass", evidence=evidence)
    return _cell("unmeasured", f"no transcript or test exercises {verb} on {backend}")


def _surface_cells(
    row: dict[str, Any],
    http_serve_index: dict[str, set[str]],
    cli_bound: set[str],
    desktop_provided: set[str],
) -> dict[str, Any]:
    verb = row["verb"]
    declared = row["availability"]
    declared_reason = row.get("reason") or ""
    if declared == "deferred":
        declared_reason = f"{declared_reason} (wave {row.get('wave', '?')})"
    cells: dict[str, Any] = {}

    serve_evidence = http_serve_index.get(verb) or set()
    if declared != "ok":
        cells["http-serve"] = _cell(declared, declared_reason)
    elif serve_evidence:
        cells["http-serve"] = _cell("pass", evidence=[f"test:{f}" for f in sorted(serve_evidence)])
    else:
        cells["http-serve"] = _cell("unmeasured", "no served-stack test exercises this verb over /v1/abi/*")

    if declared != "ok":
        cells["cli"] = _cell(declared, declared_reason)
    elif verb in cli_bound:
        cells["cli"] = _cell(
            "unmeasured",
            "cli_turns.py binds the verb in-proc; tests intercept at the "
            "run_kernel_chat_turn seam (test_shell_entry.py) — no unmocked CLI driver",
        )
    else:
        cells["cli"] = _cell("missing", "no CLI binding is declared for this verb")

    if verb in desktop_provided:
        cells["desktop-rpc"] = _cell(
            "unmeasured",
            "provider ships in apps/desktop/src-tauri/src/host_rpc.rs and the "
            "wire plane is proven by host-rpc/e2e tests; this harness "
            "measures pytest only — the Rust provider leg is `cargo test "
            "--lib` (99/0 at P6: host_rpc provider table + registration "
            "schema tests), outside the pytest receipt format",
        )
    elif declared != "ok":
        cells["desktop-rpc"] = _cell(declared, declared_reason)
    else:
        cells["desktop-rpc"] = _cell(
            "unmeasured",
            "the desktop webview renders the React workbench, which consumes "
            "/v1/abi/* — per-verb bindings ride the http-serve surface; no "
            "DOM driver exists in this env",
        )

    cells["mcp"] = _cell(
        "missing",
        "no inbound MCP projection of abi/v1 exists (megaplan §4.9 lists it "
        "as a planned binding)",
    )
    return cells


# ---------------------------------------------------------------------------
# report build + gate


def build_report(receipt: dict[str, Any] | None = None) -> dict[str, Any]:
    """Build the full declared-verb × surface matrix.

    ``receipt`` may inject a ``harness.matrix.run_matrix`` result; otherwise
    the matrix runs here (writing receipts), so the standalone CLI and the
    pytest gate measure the same run.
    """
    from harness.matrix import run_matrix, transcripts_dir

    if receipt is None:
        receipt = run_matrix(repo_root=REPO_ROOT, write_receipts=True)
    receipt_matrix = receipt.get("matrix", {})

    declared, describe_summary = real_kernel_declarations()
    verbs = sorted(declared)
    tindex = transcript_verb_index(transcripts_dir(REPO_ROOT))
    test_index = test_file_index(REPO_ROOT, verbs)
    http_serve_index = {
        verb: {f for f in files if f in HTTP_SERVE_TESTS}
        for verb, files in test_index.items()
    }
    cli_bound = cli_bound_verbs()
    desktop_provided = desktop_provided_verbs()
    reference_capability_ids = _reference_capability_ids()

    rows: dict[str, Any] = {}
    for verb in verbs:
        row = declared[verb]
        cells: dict[str, Any] = {}
        for backend in BACKENDS:
            cells[backend] = _backend_cell(row, backend, tindex, receipt_matrix, test_index, reference_capability_ids)
        cells.update(_surface_cells(row, http_serve_index, cli_bound, desktop_provided))
        rows[verb] = {
            "pack": row["pack"],
            "availability": row["availability"],
            "reason": row.get("reason", ""),
            **({"wave": row["wave"]} if row.get("wave") else {}),
            "cells": cells,
        }

    columns = BACKENDS + SURFACES
    summary: dict[str, dict[str, int]] = {col: {o: 0 for o in sorted(CELL_OUTCOMES)} for col in columns}
    for row in rows.values():
        for col in columns:
            outcome = row["cells"][col]["outcome"]
            summary[col][outcome] = summary[col].get(outcome, 0) + 1
    totals: dict[str, int] = {o: 0 for o in sorted(CELL_OUTCOMES)}
    for row in rows.values():
        for col in columns:
            totals[row["cells"][col]["outcome"]] += 1
    summary["TOTAL"] = totals

    return {
        "schema": "abi-v1-declared-verb-matrix/1",
        "verbs": rows,
        "columns": columns,
        "declared_verbs": len(rows),
        "describe": describe_summary,
        "summary": summary,
    }


def gate_failures(report: dict[str, Any]) -> list[str]:
    """The matrix is a gate, not a report.  Fail CI when:

    - a declared verb lacks any required cell, or a cell outcome is outside
      the closed vocabulary;
    - any cell outcome is ``fail``;
    - a ``pass`` cell carries no evidence pointer (untested-but-claimed);
    - a non-pass/non-unmeasured cell carries no reason.
    """
    failures: list[str] = []
    columns = report["columns"]
    for verb, row in sorted(report["verbs"].items()):
        cells = row.get("cells") or {}
        missing_cols = [col for col in columns if col not in cells]
        if missing_cols:
            failures.append(f"{verb}: declared verb has no cell for {missing_cols}")
            continue
        for col in columns:
            cell = cells[col]
            outcome = cell.get("outcome")
            if outcome not in CELL_OUTCOMES:
                failures.append(f"{verb} × {col}: outcome {outcome!r} is outside the cell vocabulary")
            elif outcome == "fail":
                failures.append(f"{verb} × {col}: fail — {cell.get('reason', '<no detail>')}")
            elif outcome == "pass" and not cell.get("evidence"):
                failures.append(f"{verb} × {col}: pass cell carries no evidence pointer")
            elif outcome in ("missing", "forbidden", "deferred", "unmeasured") and not cell.get("reason"):
                failures.append(f"{verb} × {col}: {outcome} cell carries no reason")
    return failures


# ---------------------------------------------------------------------------
# markdown rendering (deterministic — no timestamps, commits, or durations)


def _md_cell(cell: dict[str, Any]) -> str:
    outcome = cell["outcome"]
    if outcome == "pass":
        evidence = cell.get("evidence") or []
        return f"pass ({len(evidence)})"
    return outcome


def render_markdown(report: dict[str, Any]) -> str:
    verbs = report["verbs"]
    packs: dict[str, list[str]] = {}
    for verb, row in verbs.items():
        packs.setdefault(row["pack"], []).append(verb)

    lines: list[str] = [
        "# abi/v1 declared-verb conformance matrix",
        "",
        "<!-- GENERATED FILE — do not edit by hand.",
        "Regenerate: `py -3.11 -m tests.abi.matrix_report`",
        "Gate: `tests/abi/test_matrix_report.py` fails when a declared verb",
        "has no cell, a cell fails, or a pass cell has no evidence. -->",
        "",
        "Every declared verb gets a cell on every measured surface.  Cell",
        "vocabulary: `pass` (evidence-counted), `missing` (declared absent,",
        "reasoned), `forbidden` (declared denied, reasoned), `deferred`",
        "(declared for a later wave, tagged), `unmeasured` (bound but",
        "unexercised).  `pass (n)` counts the evidence pointers (transcripts",
        "and/or test files) pinned in the JSON report.",
        "",
        "Backends: `inproc-fake` / `http-fake` are the reference oracle;",
        "`inproc-real` is the shipped kernel.  Surfaces: `http-serve` is the",
        "real relay graft (`/v1/abi/*`); `cli` is the in-process `klanker`",
        "projection; `desktop-rpc` covers the Tauri reverse-RPC `host.*`",
        "providers (the desktop webview renders the React workbench, whose",
        "bindings ride `http-serve`); `mcp` is the planned inbound MCP",
        "projection.",
        "",
        "## Summary",
        "",
        "| column | " + " | ".join(sorted(CELL_OUTCOMES)) + " |",
        "|---|" + "---|" * len(CELL_OUTCOMES),
    ]
    for col in BACKENDS + SURFACES + ["TOTAL"]:
        counts = report["summary"][col]
        lines.append("| " + col + " | " + " | ".join(str(counts.get(o, 0)) for o in sorted(CELL_OUTCOMES)) + " |")
    lines += [
        "",
        f"Declared verbs: **{report['declared_verbs']}**.  Real-kernel probe:",
        f"{report['describe']['kernel_verbs']} kernel verbs,",
        f"{report['describe']['verb_packs']} verb packs,",
        f"{report['describe']['capabilities'].get('count', '?')} capability ids across",
        f"{report['describe']['capabilities'].get('providers', '?')} providers.",
        "",
        "## Backend matrix (provider × verb)",
        "",
        "| pack | verb | declared | inproc-fake | http-fake | inproc-real |",
        "|---|---|---|---|---|---|",
    ]
    for pack in sorted(packs):
        for verb in sorted(packs[pack]):
            row = verbs[verb]
            cells = row["cells"]
            declared = row["availability"] + (f" @{row['wave']}" if row.get("wave") else "")
            lines.append(
                f"| {pack} | `{verb}` | {declared} | {_md_cell(cells['inproc-fake'])}"
                f" | {_md_cell(cells['http-fake'])} | {_md_cell(cells['inproc-real'])} |"
            )
    lines += [
        "",
        "## Surface matrix (surface × verb)",
        "",
        "| pack | verb | http-serve | cli | desktop-rpc | mcp |",
        "|---|---|---|---|---|---|",
    ]
    for pack in sorted(packs):
        for verb in sorted(packs[pack]):
            row = verbs[verb]
            cells = row["cells"]
            lines.append(
                f"| {pack} | `{verb}` | {_md_cell(cells['http-serve'])}"
                f" | {_md_cell(cells['cli'])}"
                f" | {_md_cell(cells['desktop-rpc'])} | {_md_cell(cells['mcp'])} |"
            )
    lines += [
        "",
        "## Notes",
        "",
        "- `secret.get` is catalogued `forbidden`: no secret read-back verb",
        "  exists; `pack-verbs.jsonl` pins `resolve → missing` and",
        "  `invoke → missing_capability` on every backend.",
        "- `voice.duplex` is catalogued `missing` forever over abi/v1 SSE —",
        "  the transport cannot carry live browser microphone upstream.",
        "- `voice.transcribe` / `voice.synthesize` are env-measured `missing`",
        "  here: the probe kernel runs a no-credential relay config, matching",
        "  the CI truth (no `GROQ_API_KEY`).",
        "- `host.*` ids are device-supplied over reverse-RPC §9.  The plane",
        "  is proven by `host-rpc-targeting.jsonl` / `host-rpc-plugin-grants.jsonl`",
        "  and `test_e2e_host_rpc.py`; concrete provider ids live in",
        "  `apps/desktop/src-tauri/src/host_rpc.rs` whose Rust suite is not",
        "  runnable in this env (no cargo).",
        "- `unmeasured` cells are intentional and reason-bearing — this file",
        "  is a gate, not a report.",
        "",
    ]
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# CLI


def _write_outputs(report: dict[str, Any], markdown: str) -> Path:
    import datetime

    DOC_PATH.write_text(markdown, encoding="utf-8")
    JSON_RECEIPT_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
    receipt_path = JSON_RECEIPT_DIR / f"declared-matrix-{stamp}.json"
    payload = json.dumps(report, indent=2, sort_keys=True) + "\n"
    receipt_path.write_text(payload, encoding="utf-8")
    (JSON_RECEIPT_DIR / "declared-matrix-latest.json").write_text(payload, encoding="utf-8")
    return receipt_path


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    check = "--check" in argv
    report = build_report()
    failures = gate_failures(report)
    markdown = render_markdown(report)
    if check:
        existing = DOC_PATH.read_text(encoding="utf-8") if DOC_PATH.is_file() else None
        if existing != markdown:
            print("abi-conformance-matrix.md is stale — regenerate with `py -3.11 -m tests.abi.matrix_report`")
            return 2
        print("abi-conformance-matrix.md is fresh")
    else:
        receipt_path = _write_outputs(report, markdown)
        print(f"wrote {DOC_PATH}")
        print(f"wrote {receipt_path}")
    if failures:
        print("declared-verb matrix gate failures:")
        for line in failures:
            print(f"  - {line}")
        return 1
    totals = report["summary"]["TOTAL"]
    print("cell totals: " + ", ".join(f"{k}={totals[k]}" for k in sorted(totals) if totals[k]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
