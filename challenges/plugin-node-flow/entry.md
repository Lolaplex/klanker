---
name: plugin-node-flow
area: serve
needs: [plugin-web-shell-host]
accept: flow tab authors a trigger→node→output DAG on the xyflow canvas, saves it as a flows/ workspace document, and the kernel compiles its trigger into a live schedule/subscription that actually fires once (measured); flow.run invokes the saved graph from an agent turn
surface: web
status: open
evidence: D
board: klanker#303
provenance: docs/plans/klanker-work-planes.md + eureka-engine web/app NodeFlowPanel + AnythingLLM agent-flow shape (linear list → real DAG)
---

# plugin-node-flow

The eureka `NodeFlowPanel` — and the AnythingLLM-style workflow builder
the meeting suite needs. Editor is pure UI (@xyflow/react); the executor
is kernel-side, compiling declared triggers to `runner.schedule` + event
subscriptions. Flows are documents in a `flows/` workspace domain →
op-log sync for free. A real DAG, not a linear block list.

## Acceptance

Draw `trigger:cron` → `llm.turn` → `output:note`, save → the document
round-trips through sync, and the compiled trigger fires a real turn
once (trace row exists). `flow.run` executes a saved graph from an agent
turn with `{{var}}` interpolation. A graph that declares an unbound
capability fails at compile, not at 3am.

## Notes

Tier `iframe-mcp`. `file.open:application/x-flow+json` affords
`edit`/`run`. Trigger vocabulary = the declared trigger catalog (§13.7);
node kinds enumerate capabilities, so the same codec-registry resolution
applies — an unregistered node kind is a load error.
