"""pytest gate for the wave-A6 declared-verb × surface matrix.

The matrix is a gate, not a report: it fails when a declared verb has no
cell, any cell outcome is ``fail``, a ``pass`` cell carries no evidence, or
the committed doc artifact is stale relative to a fresh render.
"""
from __future__ import annotations

import matrix_report
from harness.matrix import run_matrix


def test_declared_verb_matrix_is_total_and_doc_is_fresh():
    receipt = run_matrix(write_receipts=True)
    report = matrix_report.build_report(receipt)

    # Totality: every declared verb has every column, and the vocabulary is
    # closed — the generator cannot emit an unstated cell.
    failures = matrix_report.gate_failures(report)
    assert not failures, "declared-verb matrix gate failures:\n" + "\n".join(failures)

    # The committed doc artifact is a checked rendering of this report —
    # deterministic (no timestamps/commits), so drift means the doc is stale.
    rendered = matrix_report.render_markdown(report)
    doc = matrix_report.DOC_PATH
    assert doc.is_file(), (
        "docs/abi-conformance-matrix.md is missing — generate it with "
        "`py -3.11 -m tests.abi.matrix_report`"
    )
    committed = doc.read_text(encoding="utf-8")
    if committed != rendered:
        import difflib

        drift = "\n".join(
            difflib.unified_diff(
                committed.splitlines(),
                rendered.splitlines(),
                fromfile="committed",
                tofile="rendered",
                lineterm="",
            )
        )
        raise AssertionError(
            "docs/abi-conformance-matrix.md is stale — regenerate it with "
            "`py -3.11 -m tests.abi.matrix_report`\n" + drift
        )
