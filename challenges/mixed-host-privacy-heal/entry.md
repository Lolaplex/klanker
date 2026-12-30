---
name: mixed-host-privacy-heal
area: serve
needs: []
accept: python -m pytest -q tests/test_mixed_host_heal.py
surface: cli
status: waived
evidence: D
provenance: klanker@208bea9 user-plane QA follow-up 6
---

# mixed-host-privacy-heal

Waived 2026-12-30: guests in a workspace and links to join it are gone. A workspace
is shared from person to person (`src/klanker/peers.py`), and the code and tests
of this entry were removed with the guests.

`reconcile_workspace_privacy` heals legacy guest-carrying workspaces
(pre-fix invites that stayed `synced`) only where the local device
registry is authoritative — pure hubs. Mixed hub+spoke hosts are
skipped conservatively because their registry does not describe the
upstream namespace, so pre-fix guest shares on such hosts keep the
user plane open in workspaces that are shared in practice. The gap:
an operator-visible repair path — `klanker workspace privacy heal`
(or `--audit`) that lists guest-carrying-but-`synced` workspaces
with evidence (sync_hosts members absent from the local registry or
resolved as non-host upstream) and upgrades them to `shared` +
member rows on explicit confirmation.

## Acceptance

`tests/test_mixed_host_heal.py` proves: audit mode reports the exact
legacy set without touching policy; heal mode writes `shared` +
member rows only for confirmed workspaces; workspaces whose
membership cannot be resolved stay untouched and are named in output.

## Notes

Never auto-heal on mixed hosts — the wrong direction re-opens or
over-closes sharing semantics the operator chose. This is a
deliberate manual repair, not a background migration.
