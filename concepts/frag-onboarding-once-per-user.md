---
type: concept
id: frag-onboarding-once-per-user
provenance: Fabian, chat, 2026-12-08
ts: 2026-12-08
---

Belief: the first-launch flow runs once per user, across devices. The done flag, the resume step, the questionnaire page, the answers, the setup page, and the setup choices are one canonical `user:onboarding` value in the user-plane store. Legacy host-store and workspace-store mirrors may be adopted once as input, but new writes never mirror back into workspace stores: a workspace can become shared or multi-member, while the questionnaire answers and identity are private to the human. User-plane op-log replication is the only cross-device carriage. Desktop cold start always paints the static mark. A tray open starts neither that mark nor the intro. The intro plays only as step 1 of this flow.

The order is fixed: static mark on a desktop cold start, then the intro, then the questionnaire, then host setup, then the persona page. The questionnaire is four pages: name, vocation, interests, and the first goal. The name is required. Submitting the name mints a did:key with the existing key tool and stores the name and the public did on that same record. The private key stays in the host key directory. The other three questionnaire pages can be skipped.

The setup step is two pages on a step rail. The model page is required. It stores the provider id and an optional model name. A provider key is never stored on this record. The host page stores local or remote, and it can be skipped. A launch inside setup resumes the last unanswered setup page. Settings may restart the flow from the first step. A launch that finds an unfinished record resumes that step, and a launch inside the questionnaire resumes the last unanswered page.

A temporary visitor is not a user. This flow does not mint a key for a visitor and does not write a visitor record.

Rejects: a browser-local "intro already played" flag as the cross-device record; playing the intro on every cold start; a splash or an intro on tray open; a second key when this record already has a did; storing a provider key on the onboarding record.
