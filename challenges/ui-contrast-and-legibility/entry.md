---
name: ui-contrast-and-legibility
area: docs
needs: []
accept: "cd apps/web && node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/uiContrast.test.ts"
surface: web
status: open
evidence: M
provenance: klanker@6e84214 (user report, 2026-12-29)
---

# ui-contrast-and-legibility

The user reports that text is hard to see and that surfaces do not stand out
from each other. Measured on the dark theme at the pin, against the app
background: `ink-dim` 2.69:1 and `ink-muted` 4.43:1, both under the 4.5:1 that
WCAG AA asks for normal text. `ink-dim` is used 521 times in `.tsx` files. 694
places set text at 10 px or less, 320 more at 11 px. Panels, cards and the page
are three nearly equal blacks (0, 10 and 20 of 255) parted by a hairline of 28.

## Acceptance

`src/uiContrast.test.ts` (to be written first, it must fail at the pin) reads
the tokens of both themes from `src/index.css` and the class names from the
components. It fails when

1. a text token has less than 4.5:1 on any surface it is used on, or a border
   that carries meaning (input, button, focus) less than 3:1;
2. a component sets text under 11 px, or under 12 px for a full sentence;
3. neighbouring surface steps differ too little to be told apart. The number is
   chosen from a side-by-side trial and written down here before the change.

The user looks at before and after pictures of chat, orchestrator, settings and
workspace panel, in both themes, on a computer and at phone width.

## Notes

- Fix the tokens first, then the outliers. Renaming 521 uses by hand would hide
  the real decision: which text is secondary and which can go.
- `docs/DESIGN.md` allows no hue except for status. That stays unless the user
  decides otherwise; contrast does not need colour. Its token table does not
  match `index.css` any more and has to be corrected with this slot.
- Disabled controls are exempt from the ratio but need another sign than grey.
