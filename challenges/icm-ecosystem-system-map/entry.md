---
name: icm-ecosystem-system-map
area: docs
needs: []
accept: ".venv/bin/python scripts/check_system_map.py && .venv/bin/python -m pytest -q -W default tests/test_system_map.py"
surface: daemon
status: landed
evidence: M
provenance: klanker@3c5c5f1
---

# icm-ecosystem-system-map

Living ICM-style Cross-Repo System Map (`docs/system-map/`) covering `klanker` and the `agents-*` package ecosystem, backed by a deterministic CI freshness validator (`scripts/check_system_map.py`) so object/process anchors never drift silently.

## Acceptance

1. `docs/system-map/INDEX.md` (≤ 80 lines) routes cleanly to `objects/*.md` and `processes/*.md` across `klanker` and the `agents-*` repos (passes the ICM Walk Test in ≤ 3 reads).
2. `scripts/check_system_map.py` verifies all relative markdown links, `INDEX.md` size cap, and `klanker:<path>:<symbol>` code anchors deterministically in CI (plus sibling `agents-*` anchors when present locally) and supports `--check-diff` impact reporting.
3. Wired into `.github/workflows/ci.yml` with unit tests in `tests/test_system_map.py`.
