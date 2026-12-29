---
name: permission-levels
area: turns
needs: []
accept: a routine without a person present leaves a risky step undone and names it; a foreign agent's risky step in a routine is held back the same way
surface: kernel
status: open
evidence: D
provenance: src/klanker/risk.py
---

# permission-levels

Three levels: strict, smart, allow all. Smart lets a model compare each step
with the task (`klanker.risk`) and asks the person only about the rest.

Open: agents that bring their own tools (ACP) judge with their own "smart".
When they ask and nobody is there, the relay still says yes. Browser clicks
are not judged, because a click names no more than a spot on the page.

## Acceptance

Both halves of the accept line hold in a real run, not only in tests.
