---
type: concept
id: frag-flex-order-needs-basis-to-wrap
provenance: mobile composer rework — measured rects in the live compositor, 2026-11-29
ts: 2026-11-29
---

Belief: in a wrapping flex row, `order` rearranges items within a line
but never decides where lines break. Ordered items share one line until
a basis or width forces the wrap — and a `flex-1` item on that shared
line absorbs whatever scraps remain, down to a few px, overflowing its
own children offscreen instead of wrapping.

Measured in the klanker mobile composer: attach (order 1), tuning row
(order 3), action group (order 2, flex-1) produced a 19px-wide action
group whose mic/send children painted outside the row and ahead of
attach — because attach + tuning + scrap fit the 346px line, so no wrap
ever happened. `basis-full` on the tuning item forced it onto its own
line and the geometry snapped into the intended two rows.

Mechanical rule: when a responsive layout depends on "this group drops
below on narrow viewports", the dropping item needs an explicit
`basis-full` (or equivalent width) at that breakpoint. Never verify
with class names alone — measure getBoundingClientRect of every child
in the live compositor; overflow-of-children is invisible in the DOM
audit but obvious in one rect dump.
