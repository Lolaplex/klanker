---
name: custom-look
area: serve
needs: [ui-contrast-and-legibility]
accept: "cd apps/web && node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/customLook.test.ts"
surface: web
status: open
evidence: M
provenance: klanker@898328e (user decision, 2026-12-31)
---

# custom-look

People change how their Klanker looks: colours, font, text size, corner radius,
spacing, background. By hand in the settings, or by telling their Klanker.

What exists: colours are tokens (`--*-rgb` in `apps/web/src/index.css`, read by
`tailwind.config.js`) with a dark and a white theme. Everything else is written
into the components. Measured at the pin in `.tsx` files: 1083 text
sizes in 10 steps from 8 to 18 px, 737 corner radii in 7 kinds, 178 uses of a fixed
colour, and the font named as a class on every page and again in the style sheet.
Nothing of it can be changed in one place today.

Two steps, each useful alone:

1. **One place for everything.** Font families, a text scale of a few named
   steps, radii, spacing and the remaining fixed colours become tokens like the
   colours are. The app looks the same before and after.
2. **A look is a set of values.** `{accent, background, surfaces, text, font,
   size, radius, density, wallpaper}`, stored for the person, on all their
   devices. Never CSS: values are checked against a list of allowed keys and
   ranges, so a look can neither hide a button nor load anything.

## Acceptance

`src/customLook.test.ts` (to be written first, it must fail at the pin):

1. no component names a text size, radius, font or colour outside the tokens;
2. a look with an unknown key, a value out of range, a `url(` or a `;` is
   refused, and the look before stays;
3. a look whose text falls under 4.5:1 on any surface is not applied as it is;
   the nearest readable colour is offered instead;
4. a preview touches nothing stored. "Keep" stores it, "Undo" and a restart
   without "Keep" bring the look before back.

Pictures of chat, start page, plugins and settings before and after step 1 are
the same, pixel for pixel, in both themes, on a computer and at phone width.
Then the user tries "make it warmer and rounder" in a chat and undoes it.

## Notes

- Decided by the user on 2026-12-31: steps 1 and 2 here and `custom-layout` are
  wanted. Letting people rebuild Klanker itself with code of their own is not,
  now or later. Whoever wants that has the source code.
- A way back that always works must not depend on the look: a fixed address or
  key press that starts with the standard look.
- An agent proposes a look with a tool that only accepts the set of values. The
  person sees the preview and decides.
- Isolated plugin windows get the look through `ui.context` (`plugins/host.ts`).
  New values have to be added there, or self-made plugins fall out of the look.
- Shared looks need no trust, they are values. Sharing itself is not part of
  this slot.
