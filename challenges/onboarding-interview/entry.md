---
name: onboarding-interview
area: cli
needs: []
accept: a new install asks a few questions and the first chat already uses the answers
surface: web
status: open
evidence: D
provenance: board klanker#88
---

# onboarding-interview

Setup asks for the name and for the goal, skippable, with topics to pick (`onboarding.py`, `OnboardingFrame.tsx`). The goal goes into the profile of the person and from there into every private chat (`prompt.py`), never into a shared workspace.

## Acceptance

Fresh home directory, first chat.

## Notes

Keep it skippable and under a minute.

Open: seen once with a real model in a fresh home directory. The second setup (`OnboardingWizard.tsx`), which only tests used, is gone.
