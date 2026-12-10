"""pytest wiring for the abi/v1 conformance harness.

Environment problems are hard failures here.  In particular, a missing
``jsonschema`` package must never become a skipped matrix cell: it is a broken
test environment.
"""
from __future__ import annotations

import sys
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

ABI_DIR = Path(__file__).resolve().parent
if str(ABI_DIR) not in sys.path:
    sys.path.insert(0, str(ABI_DIR))

if sys.version_info < (3, 10):
    raise RuntimeError(f"tests/abi requires Python 3.10+, running: {sys.version}")

try:
    _jsonschema_version = version("jsonschema")
except PackageNotFoundError as exc:
    raise RuntimeError(
        "tests/abi requires dev-only package jsonschema>=4.20. "
        "Install it with the test interpreter: python -m pip install \"jsonschema>=4.20\""
    ) from exc


def _version_tuple(text: str) -> tuple[int, ...]:
    parts = []
    for piece in text.split("."):
        digits = "".join(ch for ch in piece if ch.isdigit())
        parts.append(int(digits or 0))
    return tuple(parts)


if _version_tuple(_jsonschema_version) < (4, 20):
    raise RuntimeError(f"tests/abi requires jsonschema>=4.20, found {_jsonschema_version}")

REPO_ROOT = ABI_DIR.parents[1]
SCHEMA_DIR = REPO_ROOT / "docs" / "spec" / "schemas" / "abi-v1"
if not SCHEMA_DIR.is_dir():
    raise RuntimeError(f"normative abi/v1 schema directory is missing: {SCHEMA_DIR}")
if len(list(SCHEMA_DIR.glob("*.schema.json"))) != 13:
    raise RuntimeError(
        "normative abi/v1 schema count mismatch: expected 13 .schema.json files, "
        f"found {len(list(SCHEMA_DIR.glob('*.schema.json')))} in {SCHEMA_DIR}"
    )
