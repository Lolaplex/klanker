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

Setup asks for the name and for the goal, skippable, with topics to pick (`onboarding.py`, `OnboardingFrame.tsx`). The goal is stored and synced, but nothing reads it: it reaches neither `USER.md` nor the first chat.

## Acceptance

Fresh home directory, first chat.

## Notes

Keep it skippable and under a minute.

What is left is small: the goal goes into the profile of the person, so the first chat knows it. `OnboardingWizard.tsx` is a second setup that only a test imports; it goes.
