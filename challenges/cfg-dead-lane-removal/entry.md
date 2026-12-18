---
name: cfg-dead-lane-removal
area: serve
needs: []
accept: python -m pytest -q tests/test_cfg_lane.py + grep proves no cfg projection writer remains
surface: any
status: landed
evidence: M
provenance: inventory audit 2026-12-11 — maintainer approved removal
---

# cfg-dead-lane-removal

`cfg:*` datoms are written once by `klanker migrate --to-store` and
replicate to every peer — but NO consumer exists anywhere in
klanker/agents-relay/agents-harness (grep `cfg:key|cfg:value` across
agents-relay/src = 0 hits; klanker hits are the migrate writer and the
`store_domains.py` registry only). Runtime reads `config.json` the file,
never the datoms. Worst of both worlds: config values (non-secret but
potentially sensitive topology/preference data) broadcast to all peers
with zero function. Maintainer-ruled 2026-12-11: remove the projection.

## Acceptance

- `migrate.py` no longer projects config into `cfg:*` datoms (or the
  migration path documents why specific keys stay, if any turn out to
  have a hidden consumer — verify first, removal is the default)
- `store_domains.py` attr registrations cleaned accordingly IF nothing
  else in the suite references them (check agents-relay/harness first —
  schema registry is shared, removal must not cause `unknown_attr`
  refusals for historical ops still in flight; consider keeping the attr
  registered but writing nothing new)
- test proves a migrated workspace produces zero new `cfg:*` datoms
- decision documented: what happens to already-replicated historical
  `cfg:*` datoms in existing stores (likely: nothing — they're inert
  history; scrub is NOT required since content is non-secret config)

## Notes

Audit for hidden consumers before deleting: grep the whole suite
(`agents-relay`, `agents-harness`, `agents-memory`, apps/web) for
`cfg:` reads. Historical datoms in peer stores must never cause errors —
the attr staying registered-but-unwritten is the safe end state.
