---
name: sync-v2-atomic-admission
area: serve
needs: [sync-v2-canonical-machines]
accept: ".venv/bin/python -m pytest -q -W default tests/test_sync_v2_machines_bootstrap.py tests/test_mgmt.py"
surface: daemon
status: landed
evidence: M
provenance: klanker@9eecfc9
---

# sync-v2-atomic-admission

Eliminate the transient post-pairing `403` / fake `sync_rejected` collision race where newly paired owner-fleet devices see red offline workspace icons until `workspace.json["sync_hosts"]` catches up on the 60s tick.

## Acceptance

1. Active owner-fleet devices belonging to a workspace's owner `uid` are admitted atomically without waiting for `workspace.json` projection catch-up.
2. `mgmt.py` distinguishes genuine workspace ID collision from bootstrapping/provisioning authorization lag and never fabricates `sync_rejected` / red offline errors during normal initial sync.
