---
name: sync-v2-canonical-machines
area: serve
needs: []
accept: ".venv/bin/python -m pytest -q -W default tests/test_sync_v2_machines_bootstrap.py tests/test_owner_devices_regressions.py"
surface: daemon
status: landed
evidence: M
provenance: klanker@9eecfc9
---

# sync-v2-canonical-machines

Replace fragmented 4-namespace device naming (`host_id`, `device_id`, `hub_id`, `user_device`) with a single canonical `user_machine:<uid>/<host_id>` fleet identity model, automatic legacy migration, VPS hub self-registration, Tauri loopback IPC exclusion, and real fleet-wide rename propagation.

## Acceptance

1. Every host (hub and spoke alike) registers one canonical `user_machine:<uid>/<host_id>` record carrying `display_name`, `role`, `os`, `pubkey`, `credential_ids`, `sync_mode`, `excluded_workspaces`, and `status`.
2. Tauri desktop loopback RPC credentials (`host_id == local_host_id` or `local_ipc`) are excluded from user fleet replicas and automatically retired from legacy `user_device` rows on migration.
3. Renaming any host via `PATCH /v1/host` or `PATCH /v1/devices/<id>` updates `user_machine:display_name`, replicates via `UserSync`, and heals local `agents.json`, `hubs.json`, and `devices.json` labels across peers.
4. `connect_hub()` no longer overwrites the hub's authoritative `host_label` (e.g. `VPS`) with the bare URL hostname.
