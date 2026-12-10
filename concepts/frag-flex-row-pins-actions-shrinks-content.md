---
type: concept
id: frag-flex-row-pins-actions-shrinks-content
provenance: header nav collision take two — breadcrumb squeezed to zero between two flex zones, 2026-12-10
ts: 2026-12-10
---

Belief: in a non-wrapping flex row, exactly one sibling should be allowed
to shrink. Pin every sibling that carries fixed-size controls with
`shrink-0` and give the content zone `flex-1 min-w-0` so it truncates —
two `flex-1` siblings divide space between themselves while their own
children paint over each other.

Measured in the klanker desktop header: left spacer (`flex-1`) +
breadcrumb nav + controls zone (`flex-1`) — the controls' `flex-1` let
the zone shrink *below* its ~15 icon buttons' min-content, so the buttons
overlaid the nav text at ~760px. Symmetric "shrinking zones" is not a
resolution strategy; it is two elements racing to overflow.

Same rule fixed the rails: `min-w-[208px]` sidebar + `min-w-[320px]`
workbench + `flex-1` chat — enlarge either rail and the center column,
already `min-w-0`, shrank to zero and the rail's own close button
overflowed the window edge. Viewport-relative caps
(`max-w-[min(420px,30vw)]` / `min(640px,46vw)`) keep a chat minimum that
a stored pixel width can't override.

Related: `frag-flex-order-needs-basis-to-wrap` covers the wrapping case.
Mechanical rule: one shrinker per row, everything else pinned — and caps
that scale with the viewport, not with a remembered drag.
