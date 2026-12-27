---
name: plugin-design-studio
area: serve
needs: [plugin-web-shell-host, plugin-notes]
accept: design-studio tab authors a design.json IR, runs the fail-closed checker, and compiles+hot-mounts a generated L1 plugin without Node/Vite or host restart
surface: web
status: open
evidence: D
provenance: docs/plans/klanker-plugin-architecture.md §8 + §4 step 4 (zero-build agent-generated UI); eureka-engine design/work windows as the model surface
---

# plugin-design-studio

Port of the eureka-engine design-studio window: the canvas where designs
are authored, previewed, and compiled. In klanker terms that is the
`agents-design` loop made visible — author `design.json` IR, run the 5
fail-closed checker rules, derive `html/css/js`, and hot-mount the result
as an L1 compiled-ir plugin (`irSha256` verified host-side).

## Acceptance

From the studio tab: author or edit a design, see it validated by the
same fail-closed rules the install gate runs, then install the result —
the generated surface appears on the ribbon and opens as a plugin tab,
all without Node, Vite, or a host restart. A checker failure is loud
in-surface (rule name + offending node), never a silent no-op.

## Notes

The studio is the generative-UI story's front door (§8): it is how an
agent-authored UI becomes a mounted plugin through the reviewed path
rather than ad-hoc HTML injection. Depends on plugin-notes' synced
convergence proof — the design doc itself rides the synced lane.

The commands of agents-design (`check`, `derive`, `learn`) are tools for the model as soon as the package is installed. The tab itself is open.
