# Evidence: icm-ecosystem-system-map

- `.venv/bin/python scripts/check_system_map.py`: `system-map OK (15 files, 111 anchors verified, 0 sibling anchors skipped)`
- `.venv/bin/python -m pytest -q -W default tests/test_system_map.py`: 21/21 passed in 0.74s
- `.venv/bin/python scripts/check_public_hygiene.py`: OK (1024 files scanned)
- `.github/workflows/ci.yml`: wired `python scripts/check_system_map.py` into PR CI
