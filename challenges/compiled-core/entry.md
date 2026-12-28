---
name: compiled-core
area: store
needs: []
accept: one part moved to a compiled language passes the same tests as the Python one and is measurably faster or smaller
surface: any
status: open
evidence: M
provenance: discussed after the sync rebuild
---

# compiled-core

Candidates in order: agents-store, agents-wire and agents-keys, later the sync and process part of agents-relay. Prompts, orchestration and plugins stay in Python, they change too often.

## Acceptance

One part, both versions side by side against one test suite, with numbers for start, memory and size.

## Notes

Not before sync between devices has been quiet for a while. The desktop shell is Rust already, but it only starts, watches and wraps the Python server.
