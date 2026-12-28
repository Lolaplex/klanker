---
name: specialist-model
area: relay
needs: []
accept: a person picks one model for the lead and another for the helpers, and a job started by the lead runs on the second one, for built-in models and external agents
surface: any
status: open
evidence: V
provenance: src/klanker/delegation.py _execution_choice
---

# specialist-model

A job takes its model from the lead's call, else from the role, else from the lead's own turn. A person can neither see nor set it.

## Acceptance

Lead and helper on different models in one chat. Each running job shows its model.

## Notes

One place only: the model switcher, below the model of the chat. Default is automatic, so nobody has to choose. Words that need no knowledge of the system, for example "Model for helpers".
