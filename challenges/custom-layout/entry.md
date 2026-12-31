---
name: custom-layout
area: serve
needs: [custom-look]
accept: "cd apps/web && node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/customLayout.test.ts"
surface: web
status: open
evidence: D
provenance: klanker@898328e (user decision, 2026-12-31)
---

# custom-layout

People change where things are: the order and content of the bar, which page
opens first, what the start page shows, and views of their own at fixed places.

What exists at the pin: plugins can be put into the bar and reordered. Both are
stored per workspace in the browser (`plugins/usePlugins.ts`), so another device
does not know them. The order of the app's own entries, the first page and the
blocks of the start page are fixed in code. A self-made plugin can have a tab or
a floating window, nothing else.

A layout is data, like a look: a list of known blocks and places. The places for
own views are few and named, for example a block on the start page or beside a
chat. An own view stays in its isolated window there too.

## Acceptance

`src/customLayout.test.ts` (to be written first, it must fail at the pin):

1. order, bar, first page and start page blocks are stored for the person and
   are the same on a second device; what was in the browser before is taken over;
2. chat, settings and the way back to the standard layout can never be removed,
   whatever the stored layout says;
3. a block that no longer exists (plugin removed, older version) is left out,
   without an empty hole and without losing the rest;
4. an own view in a named place is an iframe with `sandbox="allow-scripts"` and
   nothing more.

The user arranges bar and start page on the phone and finds them on the computer.

## Notes

- Not wanted, decided by the user on 2026-12-31: code of users that changes
  Klanker itself. A layout only arranges what is there.
- Computer and phone differ in room, not in content. One layout with a rule for
  narrow screens, not two to keep up.
- Same preview, "Keep" and "Undo" as in `custom-look`.
