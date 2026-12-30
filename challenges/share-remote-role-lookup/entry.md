---
name: share-remote-role-lookup
area: cli
needs: []
accept: python -m pytest -q tests/test_share_remote_role.py
surface: cli
status: waived
evidence: D
provenance: klanker@208bea9 user-plane QA follow-up 5
---

# share-remote-role-lookup

Waived 2026-12-30: guests in a workspace and links to join it are gone. A workspace
is shared from person to person (`src/klanker/peers.py`), and the code and tests
of this entry were removed with the guests.

`klanker workspace share --to <device>` now refuses targets whose
registry role is not exactly `host` — correct fail-closed direction,
but the check reads only the LOCAL paired-device registry. On a pure
spoke that registry is empty, so legitimate owner-fleet shares are
refused as "unknown": fleet sharing is effectively hub-host-only
since `klanker@208bea9`. The gap: when the local registry cannot
answer, resolve the role from the upstream hub (the device already
authenticates to it) instead of refusing — or fail with guidance
that names the hub-host requirement explicitly.

## Acceptance

`tests/test_share_remote_role.py` proves: a spoke with an empty local
registry can share to a verified host-role device when the upstream
answers, and still refuses when the upstream is unreachable or the
role comes back non-host. Oracle: test suite with a fake upstream.

## Notes

Security note: the upstream answer may authorize *workspace* sync
fan-out but must never feed owner user-plane decisions — user-plane
upload authorization stays local-operator-only
(`concepts/frag-credential-kind-is-only-knowable-at-redeem.md`).
