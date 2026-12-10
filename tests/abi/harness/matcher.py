"""Deep partial-match oracle for abi/v1 operation transcripts.

The oracle is intentionally small and strict.  Every object key mentioned by a
fixture must exist and match recursively; extra keys in the actual object are
permitted.  Arrays are never treated as unordered or subset collections.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Iterable

ANY = "<any>"
ABSENT = "<absent>"


@dataclass(frozen=True)
class Mismatch:
    path: str
    expected: Any
    actual: Any
    message: str

    def render(self) -> str:
        return (
            f"{self.path}: {self.message}\n"
            f"  expected: {json.dumps(self.expected, sort_keys=True, default=str)}\n"
            f"  actual:   {json.dumps(self.actual, sort_keys=True, default=str)}"
        )


class MatchError(AssertionError):
    """A fixture expectation did not match, with all first-order diffs."""

    def __init__(self, mismatches: Iterable[Mismatch]):
        self.mismatches = list(mismatches)
        super().__init__("partial match failed:\n" + "\n".join(m.render() for m in self.mismatches))


def _path(parent: str, key: str | int) -> str:
    if isinstance(key, int):
        return f"{parent}[{key}]"
    if key.isidentifier():
        return f"{parent}.{key}"
    return f"{parent}[{key!r}]"


def _type_name(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, str):
        return "string"
    if isinstance(value, dict):
        return "object"
    if isinstance(value, list):
        return "array"
    if isinstance(value, (int, float)):
        return "number"
    return type(value).__name__


def collect_mismatches(expected: Any, actual: Any, path: str = "$") -> list[Mismatch]:
    """Collect recursive partial-match mismatches.

    Semantics pinned by the harness design:

    * ``"<any>"`` matches any present value.
    * ``"<absent>"`` is meaningful only as an object-member expectation and
      asserts key absence.
    * objects match recursively and actual objects may contain extra keys;
    * arrays match element-wise only when lengths are identical;
    * scalar comparison is exact in both JSON type and value.
    """

    if expected == ANY:
        return []

    if isinstance(expected, dict):
        if not isinstance(actual, dict):
            return [Mismatch(path, expected, actual, f"type mismatch: expected object, got {_type_name(actual)}")]
        out: list[Mismatch] = []
        for key, exp_value in expected.items():
            child_path = _path(path, key)
            if exp_value == ABSENT:
                if key in actual:
                    out.append(Mismatch(child_path, ABSENT, actual[key], "key must be absent"))
                continue
            if key not in actual:
                out.append(Mismatch(child_path, exp_value, "<missing>", "required key is missing"))
                continue
            out.extend(collect_mismatches(exp_value, actual[key], child_path))
        return out

    if isinstance(expected, list):
        if not isinstance(actual, list):
            return [Mismatch(path, expected, actual, f"type mismatch: expected array, got {_type_name(actual)}")]
        if len(expected) != len(actual):
            return [
                Mismatch(
                    path,
                    expected,
                    actual,
                    f"array length mismatch: expected {len(expected)}, got {len(actual)} (no subset matching)",
                )
            ]
        out = []
        for index, (exp_item, act_item) in enumerate(zip(expected, actual)):
            out.extend(collect_mismatches(exp_item, act_item, _path(path, index)))
        return out

    if expected == ABSENT:
        return [Mismatch(path, expected, actual, "\"<absent>\" is only valid as an object-member expectation")]

    # JSON has one numeric type even though Python represents integral and
    # floating numbers separately.  Numeric equality is exact (no tolerance),
    # while Python's bool-is-int implementation detail must not make true equal 1.
    expected_number = isinstance(expected, (int, float)) and not isinstance(expected, bool)
    actual_number = isinstance(actual, (int, float)) and not isinstance(actual, bool)
    if expected_number or actual_number:
        if expected_number and actual_number and expected == actual:
            return []
        return [Mismatch(path, expected, actual, "numeric scalar mismatch")]
    if type(expected) is not type(actual):
        return [
            Mismatch(
                path,
                expected,
                actual,
                f"type mismatch: expected {_type_name(expected)}, got {_type_name(actual)}",
            )
        ]
    if expected != actual:
        return [Mismatch(path, expected, actual, "scalar mismatch")]
    return []


def assert_match(expected: Any, actual: Any, path: str = "$") -> None:
    mismatches = collect_mismatches(expected, actual, path)
    if mismatches:
        raise MatchError(mismatches)
