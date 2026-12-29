---
name: ui-hierarchy-and-findability
area: docs
needs: [ui-contrast-and-legibility]
accept: "five of six find-it tasks succeed unaided on the first click, with the tasks and results in evidence/find-it.md"
surface: web
status: open
evidence: D
provenance: klanker@6e84214 (user report, 2026-12-29)
---

# ui-hierarchy-and-findability

The user reports that the eye is not led to what matters and that things are
often not where one looks for them. Today most screens give every element the
same weight: same font, same size, same hairline box. The same function had up
to three homes (settings of a workspace, records, plugin lists), and names
changed their meaning (workbench, workshop, map). Unmeasured so far: which
searches fail and how often.

## Acceptance

1. Before any design: `evidence/find-it.md` lists six everyday tasks (for
   example lock a workspace, invite someone, change the model, find a note,
   stop a job, connect a device). The user tries each without help. First
   click, time and wrong turns are written down.
2. An inventory names every function, its one home, and the way there from the
   chat in at most two steps. A function with two homes loses one.
3. Each main screen names its one most important action and shows it as such:
   first by size and position, then by contrast, last by a box. A squint test
   (blurred screenshot) must still show it.
4. The same six tasks again after the change: at least five succeed on the
   first click.

## Notes

- Two or three complete directions as pictures first. The user picks one before
  code is written.
- Grouping, spacing and leaving out come before new decoration. Destructive
  actions never sit next to the usual one.
- Known duplicate: the list `Workspaces` of the orchestrator and the Workshop
  show the same workspaces.
- `OrchestratorWorkspacesView`, `WorkshopMap` and the workspace panel are good
  first subjects because their content is settled.
