"""pytest entry point for the abi/v1 transcript × backend conformance matrix."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from harness.matcher import ABSENT, MatchError, assert_match
from harness.matrix import BACKEND_FACTORIES, CELL_OUTCOMES, failure_lines, run_matrix
from harness.validator import AbiSchemaValidator, SchemaOracleError


def test_matcher_oracle_contract_is_strict():
    assert_match({"a": 1, "b": {"c": "<any>"}}, {"a": 1, "b": {"c": 2, "extra": True}, "extra": []})
    assert_match({"gone": ABSENT}, {"present": 1})
    with pytest.raises(MatchError):
        assert_match({"a": [1, 2]}, {"a": [1, 2, 3]})
    assert_match({"a": 1}, {"a": 1.0})  # JSON has one exact numeric type
    with pytest.raises(MatchError):
        assert_match({"a": 1}, {"a": True})
    with pytest.raises(MatchError):
        assert_match({"gone": ABSENT}, {"gone": None})


def test_schema_oracle_resolves_cross_file_refs_and_rejects():
    validator = AbiSchemaValidator(Path(__file__).resolve().parents[2])
    validator.validate(
        "stream.schema.json#/$defs/error_event",
        {"event": "error", "error": {"code": "cancelled", "message": "x", "retryable": False}},
    )
    with pytest.raises(SchemaOracleError):
        validator.validate(
            "stream.schema.json#/$defs/error_event",
            {"event": "error", "error": {"code": "not-a-code", "message": "x", "retryable": False}},
        )


def test_abi_matrix_has_no_failures_or_silent_skips():
    receipt = run_matrix(write_receipts=True)
    matrix = receipt["matrix"]
    cells = [cell for row in matrix.values() for cell in row.values()]

    # Matrix shape is total: every transcript runs on every backend unless an
    # explicit frontmatter/backend declaration produced a named outcome.  There
    # is no pytest skip pathway in this harness.
    assert matrix, "no transcripts were discovered"
    assert all(set(row) == set(BACKEND_FACTORIES) for row in matrix.values())
    assert len(cells) == len(matrix) * len(BACKEND_FACTORIES)
    assert {cell["outcome"] for cell in cells}.issubset(CELL_OUTCOMES)
    assert "skip" not in {cell["outcome"] for cell in cells}
    assert "skipped" not in {cell["outcome"] for cell in cells}
    for cell in cells:
        if cell["outcome"] != "pass":
            assert cell.get("reason") or cell.get("error"), f"non-pass cell lacks explicit evidence: {cell}"

    failures = failure_lines(receipt)
    assert not failures, "abi/v1 matrix failures:\n" + "\n\n".join(failures) + "\n\nsummary:\n" + json.dumps(
        receipt["summary"], indent=2, sort_keys=True
    )
