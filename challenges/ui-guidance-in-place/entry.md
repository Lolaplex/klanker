---
name: ui-guidance-in-place
area: docs
needs: [ui-hierarchy-and-findability]
accept: "a person who has never seen Klanker finds a provider, sends a first task and locks a workspace without outside help, recorded in evidence/first-use.md"
surface: web
status: open
evidence: D
provenance: klanker@6e84214 (user report, 2026-12-29)
---

# ui-guidance-in-place

The user reports that the guidance on how to use Klanker is ambiguous. Help is
spread over the first start, empty states, tooltips and slash commands, partly
in English inside a German interface (for example the Workshop: `arrival mat`,
`click a plate for its actions`). Several terms are never explained: workspace,
topic, Klanker, specialist, plugin, hub.

## Acceptance

1. One sentence per term, the same words everywhere, in German and English. A
   test fails when a visible string of the shell has no German entry.
2. Every empty screen says what belongs here, why one would want it, and offers
   the one next step as a button.
3. Every switch says what happens when it is on, not what it is called inside.
   Error texts name the cause and the way out.
4. A short help page is reachable from every screen, and search finds functions
   by everyday words (`lock`, `invite`, `forget`), not only by their names.
5. The first-use trial in `accept` succeeds.

## Notes

- Not a tour with bubbles: guidance belongs where the question comes up and is
  gone once it is answered.
- Starts after the homes of the functions are settled, else it is written twice.
- Related: `onboarding-interview`, `onboarding-host-step-redesign`.
