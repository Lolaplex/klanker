---
type: concept
id: frag-onboarding-once-per-user
provenance: Fabian, chat, 2026-11-30
ts: 2026-11-30
---

Belief: the first-launch flow runs once per user, across devices. The done flag and the resume step are one `user:onboarding` value on the host store, mirrored into workspace stores so the sync domain can carry them. Desktop cold start always paints the static mark. A tray open starts neither that mark nor the intro. The intro plays only as step 1 of this flow.

The order is fixed: static mark on a desktop cold start, then the intro, then the questionnaire, then host setup, then the persona page. Settings may restart the flow from the first step. A launch that finds an unfinished record resumes that step.

Rejects: a browser-local "intro already played" flag as the cross-device record; playing the intro on every cold start; a splash or an intro on tray open.
